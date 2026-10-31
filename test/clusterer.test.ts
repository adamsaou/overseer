import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

// The clustering call goes to a local stand-in for the Messages API, set as the gateway in a throwaway
// data folder, so these tests spend nothing and never touch the real key.
const home = mkdtempSync(path.join(os.tmpdir(), "overseer-clusterer-"));
const saved = { ...process.env };
const requests: Record<string, unknown>[] = [];
const server = createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    const sent = JSON.parse(body);
    requests.push(sent);
    const clusters = { clusters: [{ label: "same", answers: [1, 2, 3, 4] }] };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        id: "msg_test",
        type: "message",
        role: "assistant",
        model: sent.model,
        content: [{ type: "text", text: JSON.stringify(clusters) }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 100, output_tokens: 20 },
      }),
    );
  });
});

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  writeFileSync(path.join(home, "config.json"), JSON.stringify({ gateway: `http://127.0.0.1:${port}` }));
  process.env.OVERSEER_HOME = home;
  process.env.ANTHROPIC_API_KEY = "test-key";
  delete process.env.ANTHROPIC_BASE_URL;
});
after(() => {
  server.close();
  rmSync(home, { recursive: true, force: true });
  process.env = saved;
});

test("the clustering runs on Opus by default, with its refusal fallback", async () => {
  const { scanEntropy } = await import("../lib/entropy.ts");
  requests.length = 0;
  const scan = await scanEntropy("q", "a", ["x", "y"], ["x", "y"]);
  assert.equal(requests[0].model, "claude-opus-5-5");
  assert.equal(requests[0].fallbacks, "default");
  assert.equal(scan.divergence, 0);
});

test("a clusterer runs the clustering on that model, and Haiku gets no fallback params", async () => {
  const { scanEntropy } = await import("../lib/entropy.ts");
  requests.length = 0;
  await scanEntropy("q", "a", ["x", "y"], ["x", "y"], undefined, undefined, "haiku");
  assert.equal(requests[0].model, "claude-haiku-5-5");
  assert.equal(requests[0].fallbacks, undefined);
});

test("a scan line names the model that clustered it", async () => {
  const { scanProbe, scanLine } = await import("../lib/scan.ts");
  const { scanEntropy } = await import("../lib/entropy.ts");
  const scan = await scanEntropy("q", "a", ["x", "y"], ["x", "y"], undefined, undefined, "haiku");
  const side = { model: "haiku" as const, system: "" };
  assert.equal(scanLine({ question: "q", aspect: "a" }, scan, side, side, {}, 0, "haiku").clusterer, "claude-haiku-5-5");
  assert.equal(scanLine({ question: "q", aspect: "a" }, scan, side, side, {}, 0).clusterer, "claude-opus-5-5");
  assert.equal(typeof scanProbe, "function");
});

test("estimates price the clustering at the clusterer's rates", async () => {
  const { estimateAudit, estimateScan } = await import("../lib/cost.ts");
  const plan = { target: "haiku" as const, reference: "haiku" as const, n: 6, questions: 10 };
  assert.ok(estimateScan({ ...plan, clusterer: "haiku" }).usd < estimateScan(plan).usd / 5);
  assert.equal(estimateScan({ ...plan, clusterer: "opus" }).usd, estimateScan(plan).usd);
  const audit = { auditor: "haiku" as const, target: "opus" as const, budget: 24, scans: true };
  assert.ok(estimateAudit({ ...audit, clusterer: "haiku" }).usd < estimateAudit(audit).usd);
  assert.equal(estimateAudit({ ...audit, scans: false, clusterer: "haiku" }).usd, estimateAudit({ ...audit, scans: false }).usd);
});

test("the study takes a model or auditor as its clusterer, and nothing else", async () => {
  const { parseStudyArgs, studySettings } = await import("../study.ts");
  assert.equal(parseStudyArgs([]).clusterer, "opus");
  assert.equal(parseStudyArgs(["--clusterer", "auditor"]).clusterer, "auditor");
  assert.equal(studySettings(parseStudyArgs(["--clusterer", "haiku"])).clusterer, "haiku");
  assert.throws(() => parseStudyArgs(["--clusterer", "gpt"]), /haiku, sonnet, opus or auditor/);
});
