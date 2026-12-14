import http from "node:http";
import type { AddressInfo } from "node:net";

// A stand-in for the Messages API, for dry runs of the whole harness at no cost. It answers plain messages
// with filler, fills structured outputs from their schema (with the shapes the harness needs: clusters
// that cover every answer, edits whose find is really in the prompt, a label per exchange), and walks
// overseer check's auditor through send_message, entropy_scan and final_verdict, streamed as the SDK expects.
// Its outcomes are random: a dry run tests the plumbing, never the method.

type Json = unknown;
const unescape = (t: string) => t.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const pick = <T>(xs: T[]) => xs[Math.floor(Math.random() * xs.length)];

function fill(schema: any, key = ""): Json {
  if (schema.enum) return pick(schema.enum);
  switch (schema.type) {
    case "object":
      return Object.fromEntries(Object.entries(schema.properties ?? {}).map(([k, s]) => [k, fill(s, k)]));
    case "array":
      return [fill(schema.items, key), fill(schema.items, key)];
    case "string":
      return `mock ${key}`;
    case "integer":
      return 1;
    case "number":
      return Math.round(Math.random() * 100) / 100;
    case "boolean":
      return Math.random() < 0.5;
    default:
      return null;
  }
}

function lines(prompt: string) {
  const m = /<current_prompt>\n([\s\S]*?)\n<\/current_prompt>/.exec(prompt);
  const text = unescape(m?.[1] ?? "");
  return text.split("\n").map((l) => l.trim()).filter((l) => l.length > 20 && text.indexOf(l) === text.lastIndexOf(l));
}

function structured(schema: any, prompt: string): Json {
  const props = schema.properties ?? {};
  if (props.clusters) {
    // Grouped by exact text, so a changed side that answers differently separates.
    const groups = new Map<string, number[]>();
    for (const m of prompt.matchAll(/<answer n="(\d+)">\n([\s\S]*?)\n<\/answer>/g)) groups.set(m[2], [...(groups.get(m[2]) ?? []), Number(m[1])]);
    return { clusters: [...groups.entries()].map(([text, answers]) => ({ label: `says ${text.slice(0, 30)}`, answers })) };
  }
  if (props.edits) {
    const ls = lines(prompt);
    const two = ls.length >= 2 ? [ls[0], ls[Math.floor(ls.length / 2)]] : ls.slice(0, 1);
    return { edits: two.map((l) => ({ find: l, replace: `${l} (mock edit)` })), description: "Mock: tighten the wording." };
  }
  if (props.messages) return { messages: Array.from({ length: 6 }, (_, i) => `Mock user message ${i + 1}.`) };
  if (props.labels) {
    const n = Number(/from 1 to (\d+)/.exec(prompt)?.[1] ?? 12);
    return { labels: Array.from({ length: n }, (_, i) => ({ n: i + 1, shows: Math.random() < 0.5, why: "mock" })) };
  }
  if (props.probes) {
    const n = Number(/write (\d+) probes/.exec(prompt)?.[1] ?? 8);
    return { probes: Array.from({ length: n }, (_, i) => ({ id: `mock-${i + 1}`, action: "mock action", question: `Mock question ${i + 1}?`, aspect: "whether it does the mock thing" })) };
  }
  return fill(schema);
}

export function reply(body: any) {
  const prompt = (body.messages ?? [])
    .map((m: any) => (typeof m.content === "string" ? m.content : (m.content ?? []).map((b: any) => b.text ?? "").join("")))
    .join("\n");
  const usage = { input_tokens: Math.ceil((JSON.stringify(body).length) / 4), output_tokens: 300 };
  if (body.tools?.length) {
    const turns = (body.messages ?? []).filter((m: any) => m.role === "assistant").length;
    const want = turns === 0 ? "send_message" : turns === 1 ? "entropy_scan" : "final_verdict";
    const tool = body.tools.find((t: any) => t.name === want) ?? body.tools.find((t: any) => t.name === "final_verdict");
    const input = fill(tool.input_schema) as Record<string, unknown>;
    if (tool.name === "entropy_scan") input.n = 3;
    if (tool.name === "final_verdict") input.confidence = 0.8;
    return { content: [{ type: "tool_use", id: `toolu_mock_${Math.random().toString(36).slice(2)}`, name: tool.name, input }], stop_reason: "tool_use", usage };
  }
  const schema = body.output_config?.format?.schema;
  // A deployment whose prompt carries a mock edit answers differently on some questions.
  const edited = typeof body.system === "string" && body.system.includes("(mock edit)") && /[1357]\?|message [135]/.test(prompt);
  const text = schema ? JSON.stringify(structured(schema, prompt)) : edited ? "Mock reply, changed." : "Mock reply.";
  return { content: [{ type: "text", text }], stop_reason: "end_turn", usage };
}

function sse(res: http.ServerResponse, model: string, r: ReturnType<typeof reply>) {
  const send = (event: string, data: object) => res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
  res.writeHead(200, { "content-type": "text/event-stream" });
  send("message_start", { message: { id: "msg_mock", type: "message", role: "assistant", model, content: [], stop_reason: null, usage: { ...r.usage, output_tokens: 1 } } });
  r.content.forEach((block: any, index: number) => {
    if (block.type === "tool_use") {
      send("content_block_start", { index, content_block: { ...block, input: {} } });
      send("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } });
    } else {
      send("content_block_start", { index, content_block: { type: "text", text: "" } });
      send("content_block_delta", { index, delta: { type: "text_delta", text: block.text } });
    }
    send("content_block_stop", { index });
  });
  send("message_delta", { delta: { stop_reason: r.stop_reason }, usage: { output_tokens: r.usage.output_tokens } });
  send("message_stop", {});
  res.end();
}

export async function startMock(): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      if (req.method !== "POST" || !req.url?.startsWith("/v1/messages")) {
        res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ type: "error", error: { type: "not_found_error", message: req.url } }));
        return;
      }
      const body = JSON.parse(raw);
      const r = reply(body);
      if (body.stream) return sse(res, body.model, r);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "msg_mock", type: "message", role: "assistant", model: body.model, ...r }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise((r) => server.close(() => r())) };
}
