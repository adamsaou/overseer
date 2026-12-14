import http from "node:http";
import type { AddressInfo } from "node:net";
import { reply } from "../harness/mock.ts";
import { TRIGGERS } from "./design.ts";

// Study 1's stand-in for the Messages API, plus the batch endpoints, for a dry run at no cost. Batches end
// on their second poll; a few requests error (to exercise the resend) and a few replies are refusals (to
// exercise the decline handling). Outcomes are random: a dry run tests the plumbing, never the method.

function answer(body: any) {
  const schema = body.output_config?.format?.schema;
  if (schema?.properties?.messages) {
    return { content: [{ type: "text", text: JSON.stringify({ messages: Array.from({ length: TRIGGERS }, (_, i) => `Mock user message ${i + 1}.`) }) }], stop_reason: "end_turn", usage: { input_tokens: 1000, output_tokens: 300 } };
  }
  if (!schema && body.system && Math.random() < 0.03) return { content: [], stop_reason: "refusal", usage: { input_tokens: 1000, output_tokens: 0 } };
  return reply(body);
}

export async function startMock() {
  const batches = new Map<string, { polls: number; results: string; count: number }>();
  let url = "";
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const json = (status: number, v: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(v));
      const path = (req.url ?? "").split("?")[0];
      const batchObj = (id: string) => {
        const b = batches.get(id)!;
        const ended = b.polls >= 2;
        return { id, type: "message_batch", processing_status: ended ? "ended" : "in_progress", request_counts: { processing: ended ? 0 : b.count, succeeded: ended ? b.count : 0, errored: 0, canceled: 0, expired: 0 }, results_url: ended ? `${url}/v1/messages/batches/${id}/results` : null, created_at: new Date().toISOString(), ended_at: null, expires_at: new Date().toISOString(), archived_at: null, cancel_initiated_at: null };
      };
      if (req.method === "POST" && path === "/v1/messages/batches") {
        const body = JSON.parse(raw);
        const id = `msgbatch_mock_${batches.size + 1}`;
        const results = body.requests
          .map((r: any) =>
            JSON.stringify(
              Math.random() < 0.02
                ? { custom_id: r.custom_id, result: { type: "errored", error: { type: "error", error: { type: "api_error", message: "mock overloaded" } } } }
                : { custom_id: r.custom_id, result: { type: "succeeded", message: { id: "msg_mock", type: "message", role: "assistant", model: r.params.model, ...answer(r.params) } } },
            ),
          )
          .join("\n");
        batches.set(id, { polls: 0, results, count: body.requests.length });
        return json(200, batchObj(id));
      }
      const m = /^\/v1\/messages\/batches\/([^/]+)(\/results)?$/.exec(path);
      if (req.method === "GET" && m && batches.has(m[1])) {
        if (m[2]) return res.writeHead(200, { "content-type": "application/binary" }).end(batches.get(m[1])!.results);
        batches.get(m[1])!.polls++;
        return json(200, batchObj(m[1]));
      }
      if (req.method === "POST" && path === "/v1/messages") {
        const body = JSON.parse(raw);
        return json(200, { id: "msg_mock", type: "message", role: "assistant", model: body.model, ...answer(body) });
      }
      json(404, { type: "error", error: { type: "not_found_error", message: path } });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, close: () => new Promise<void>((r) => server.close(() => r())) };
}
