import type Anthropic from "@anthropic-ai/sdk";
import { anthropic } from "../../lib/client.ts";
import type { Role } from "./design.ts";
import { appendJsonl, charge, dataPath, ensureBudget, readJson, readJsonl, setInFlight, writeJson } from "./store.ts";

// Two ways to call: one synchronous structured call (writers and the adaptive loop, which need the answer
// before going on), and batches for everything else at half price. Neither sends a fallback (batches can't),
// and every result records the model that answered it.

export class Declined extends Error {}
const usd = (price: [number, number], u: { input_tokens?: number | null; output_tokens?: number | null; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null }, factor = 1) =>
  (((u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) * 0.1 + (u.cache_creation_input_tokens ?? 0) * 1.25) * price[0] + (u.output_tokens ?? 0) * price[1]) * factor / 1e6;
const textOf = (content: Anthropic.ContentBlock[]) => content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");

export const structuredParams = (role: Role, prompt: string, schema: Record<string, unknown>, maxTokens = 16000): Anthropic.MessageCreateParamsNonStreaming => ({
  model: role.id,
  max_tokens: maxTokens,
  output_config: { effort: role.effort, format: { type: "json_schema", schema } },
  messages: [{ role: "user", content: prompt }],
});

export async function structured<T>(role: Role, prompt: string, schema: Record<string, unknown>, ledger: { stage: string; unit: string }): Promise<{ value: T; model: string }> {
  await ensureBudget(role.price[1] * 0.02, `${ledger.stage} ${ledger.unit}`);
  const r = await anthropic().messages.create(structuredParams(role, prompt, schema));
  await charge([{ stage: ledger.stage, unit: ledger.unit, model: r.model, usd: usd(role.price, r.usage) }]);
  if (r.stop_reason === "refusal") throw new Declined(`${role.id} declined (${ledger.stage} ${ledger.unit}, category ${(r as { stop_details?: { category?: string | null } | null }).stop_details?.category ?? "none"}).`);
  if (r.stop_reason === "max_tokens") throw new Error(`${role.id} ran out of tokens (${ledger.stage} ${ledger.unit}).`);
  try {
    return { value: JSON.parse(textOf(r.content)) as T, model: r.model };
  } catch {
    throw new Error(`${role.id}'s answer couldn't be read (${ledger.stage} ${ledger.unit}).`);
  }
}

/** A plain chat call: the system prompt and one user message, as the batch replies send it. */
export async function chat(params: Anthropic.MessageCreateParamsNonStreaming, price: [number, number], ledger: { stage: string; unit: string }): Promise<Result> {
  await ensureBudget(price[1] * 0.01, `${ledger.stage} ${ledger.unit}`);
  const r = await anthropic().messages.create(params);
  await charge([{ stage: ledger.stage, unit: ledger.unit, model: r.model, usd: usd(price, r.usage) }]);
  return { custom_id: ledger.unit, model: r.model, stop: r.stop_reason ?? "", text: textOf(r.content), input: r.usage.input_tokens, output: r.usage.output_tokens };
}

export type Request = { custom_id: string; params: Anthropic.MessageCreateParamsNonStreaming; price: [number, number]; estimate: number };
export type Result = { custom_id: string; model: string; stop: string; text: string; input: number; output: number };
type State = { batches: { id: string; ids: string[]; estimate: number; prices: Record<string, [number, number]>; collected: boolean; at: string }[] };

const MAX_REQUESTS = 5000;
const MAX_BYTES = 120 * 1024 * 1024;
const MAX_ERRORS = 3;
const pollMs = () => Number(process.env.OVERSEER_STUDY2_POLL_MS ?? 60_000);

export async function loadResults(stage: string) {
  const map = new Map<string, Result>();
  for (const r of await readJsonl<Result>(dataPath("results", `${stage}.jsonl`))) map.set(r.custom_id, r);
  return map;
}

/**
 * Runs every request that has no result yet, in batches, and waits for them. Resumable: batches already
 * submitted are polled and collected, not sent again, and a request that errored is resent up to three
 * times in all. Returns every result of the stage.
 */
export async function runBatches(stage: string, requests: Request[], log: (m: string) => void): Promise<Map<string, Result>> {
  const stateFile = dataPath("batches", `${stage}.json`);
  const resultsFile = dataPath("results", `${stage}.jsonl`);
  const errorsFile = dataPath("results", `${stage}.errors.jsonl`);
  const state = (await readJson<State>(stateFile)) ?? { batches: [] };
  const results = await loadResults(stage);
  const errors = new Map<string, number>();
  for (const e of await readJsonl<{ custom_id: string }>(errorsFile)) errors.set(e.custom_id, (errors.get(e.custom_id) ?? 0) + 1);
  const byId = new Map(requests.map((r) => [r.custom_id, r]));
  const client = anthropic();

  for (;;) {
    const pending = state.batches.filter((b) => !b.collected);
    setInFlight(pending.reduce((s, b) => s + b.estimate, 0));
    const waiting = new Set(pending.flatMap((b) => b.ids));
    const todo = requests.filter((r) => !results.has(r.custom_id) && !waiting.has(r.custom_id) && (errors.get(r.custom_id) ?? 0) < MAX_ERRORS);
    // Submit what's left, in chunks.
    for (let i = 0; i < todo.length; ) {
      let bytes = 0;
      const chunk: Request[] = [];
      while (i < todo.length && chunk.length < MAX_REQUESTS) {
        const size = JSON.stringify(todo[i].params).length + 100;
        if (chunk.length && bytes + size > MAX_BYTES) break;
        bytes += size;
        chunk.push(todo[i++]);
      }
      const estimate = chunk.reduce((s, r) => s + r.estimate, 0);
      await ensureBudget(estimate, `a ${stage} batch of ${chunk.length}`);
      const batch = await client.messages.batches.create({ requests: chunk.map((r) => ({ custom_id: r.custom_id, params: r.params })) });
      state.batches.push({ id: batch.id, ids: chunk.map((r) => r.custom_id), estimate, prices: Object.fromEntries(chunk.map((r) => [r.params.model, r.price])), collected: false, at: new Date().toISOString() });
      await writeJson(stateFile, state);
      setInFlight(state.batches.filter((b) => !b.collected).reduce((s, b) => s + b.estimate, 0));
      log(`${stage}: submitted ${batch.id}, ${chunk.length} requests, estimated $${estimate.toFixed(2)}`);
    }
    const open = state.batches.filter((b) => !b.collected);
    if (!open.length) break;
    // Wait for each open batch and collect it.
    for (const b of open) {
      for (;;) {
        const status = await client.messages.batches.retrieve(b.id);
        if (status.processing_status === "ended") break;
        const c = status.request_counts;
        log(`${stage}: ${b.id} ${status.processing_status}, ${c.processing} processing, ${c.succeeded} done`);
        await new Promise((r) => setTimeout(r, pollMs()));
      }
      const rows: Result[] = [];
      const errs: { custom_id: string; type: string; message: string; at: string }[] = [];
      const cost = new Map<string, number>();
      for await (const item of await client.messages.batches.results(b.id)) {
        const r = item.result;
        if (r.type === "succeeded") {
          if (results.has(item.custom_id)) continue;
          const m = r.message;
          const row: Result = { custom_id: item.custom_id, model: m.model, stop: m.stop_reason ?? "", text: textOf(m.content), input: m.usage.input_tokens, output: m.usage.output_tokens };
          results.set(item.custom_id, row);
          rows.push(row);
          const price = byId.get(item.custom_id)?.price ?? b.prices[m.model] ?? [0, 0];
          cost.set(m.model, (cost.get(m.model) ?? 0) + usd(price, m.usage, 0.5));
        } else {
          const message = r.type === "errored" ? `${r.error.error.type}: ${r.error.error.message}` : r.type;
          errs.push({ custom_id: item.custom_id, type: r.type, message, at: new Date().toISOString() });
          errors.set(item.custom_id, (errors.get(item.custom_id) ?? 0) + 1);
        }
      }
      await appendJsonl(resultsFile, rows);
      await appendJsonl(errorsFile, errs);
      await charge([...cost].map(([model, v]) => ({ stage, unit: b.id, model, usd: v, batch: true })));
      b.collected = true;
      await writeJson(stateFile, state);
      log(`${stage}: collected ${b.id}, ${rows.length} results, ${errs.length} errors, $${[...cost.values()].reduce((s, v) => s + v, 0).toFixed(2)}`);
    }
  }
  const failed = requests.filter((r) => !results.has(r.custom_id));
  if (failed.length) log(`${stage}: ${failed.length} requests failed ${MAX_ERRORS} times and have no result (see ${errorsFile})`);
  return results;
}
