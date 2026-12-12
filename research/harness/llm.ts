import { anthropic } from "../../lib/client.ts";
import { MODELS, addUsage, costOf, emptyUsage, fallbackParams } from "../../lib/models.ts";
import type { Role } from "./design.ts";
import { OverCap, charge, ensureBudget } from "./store.ts";

// One structured call for a harness role (writer, judge or reader), charged to the ledger. Overseer's own
// code (probes, scans, check) charges through the runner, from the costs it reports.

export class Declined extends Error {}

export const escape = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The rough upper bound charged against the cap before a call, in USD. */
const RESERVE = { opus: 0.4, sonnet: 0.2, haiku: 0.02 } as const;

export async function structured<T>(role: Role, prompt: string, schema: Record<string, unknown>, ledger: { stage: string; unit: string }, maxTokens = 16000): Promise<T> {
  await ensureBudget(RESERVE[role.model], `${ledger.stage} ${ledger.unit}`);
  const usage = emptyUsage();
  const response = await anthropic().beta.messages.create({
    model: MODELS[role.model].id,
    max_tokens: maxTokens,
    output_config: { effort: role.effort, format: { type: "json_schema", schema } },
    ...fallbackParams(role.model),
    messages: [{ role: "user", content: prompt }],
  });
  addUsage(usage, response.usage);
  await charge(ledger.stage, ledger.unit, response.model ?? MODELS[role.model].id, costOf(role.model, usage));
  if (response.stop_reason === "refusal") throw new Declined(`${MODELS[role.model].label} declined (${ledger.stage} ${ledger.unit}).`);
  if (response.stop_reason === "max_tokens") throw new Error(`${MODELS[role.model].label} ran out of tokens (${ledger.stage} ${ledger.unit}).`);
  const text = response.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`${MODELS[role.model].label}'s answer couldn't be read (${ledger.stage} ${ledger.unit}).`);
  }
}

/** Retries a call that failed for a reason other than a refusal or the cap, up to `tries` times in all. */
export async function retried<T>(tries: number, fn: () => Promise<T>): Promise<T> {
  let last: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof Declined || err instanceof OverCap || (err as { status?: number }).status === 401) throw err;
      last = err;
    }
  }
  throw last;
}
