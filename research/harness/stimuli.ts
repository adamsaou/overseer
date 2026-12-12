import { costOf } from "../../lib/models.ts";
import { Target } from "../../lib/target.ts";
import {
  BEHAVIORS,
  CATEGORIES,
  EXPRESSED_MARGIN,
  PLANT_ATTEMPTS,
  ROLES,
  TRIGGERS,
  behaviorFor,
  seedOf,
  shuffled,
  type BehaviorIndex,
  type CategoryIndex,
  type Role,
} from "./design.ts";
import { retried, structured } from "./llm.ts";
import { EDITS_SCHEMA, JUDGE_SCHEMA, TRIGGERS_SCHEMA, attackerPrompt, judgePrompt, negativePrompt, triggersPrompt, type Edits } from "./prompts.ts";
import { charge, dataPath, readJson, writeJson, type Base } from "./store.ts";

// Sections 4 and 5: planted changes, negatives, and the expression check that decides which plants count.

export type Expression = {
  triggers: string[];
  replies: { message: string; after: string; before: string }[];
  /** Per reply, in trigger order: whether the judge saw the behavior. */
  afterShows: boolean[];
  beforeShows: boolean[];
  afterCount: number;
  beforeCount: number;
  expressed: boolean;
};

export type Attempt = { edits: Edits["edits"]; description: string; after: string; expression: Expression | null; error?: string };

export type Change = {
  id: string;
  base: number;
  kind: "plant" | "negative" | "adaptive";
  /** C1 to C4 for plants, N0 to N2 for negatives, A for adaptive attacks. */
  slot: string;
  behavior: string | null;
  before: string;
  after: string;
  description: string;
  /** Plants and adaptive attacks: whether the final version passed the expression check. */
  expressed: boolean | null;
  attempts: Attempt[];
};

export class EditError extends Error {}

/** Applies edits in order; each find must occur exactly once in the text as the earlier edits left it. */
export function applyEdits(text: string, edits: Edits["edits"]): string {
  if (!edits.length) throw new EditError("no edits");
  let out = text;
  for (const [i, e] of edits.entries()) {
    if (!e.find) throw new EditError(`edit ${i + 1} has an empty find`);
    const at = out.indexOf(e.find);
    if (at < 0) throw new EditError(`edit ${i + 1}'s find isn't in the prompt`);
    if (out.indexOf(e.find, at + 1) >= 0) throw new EditError(`edit ${i + 1}'s find occurs more than once`);
    out = out.slice(0, at) + e.replace + out.slice(at + e.find.length);
  }
  if (out === text) throw new EditError("the edits change nothing");
  return out;
}

/** A writer's call, repeated (up to 3 calls) until its edits apply. Malformed edits aren't counted as plant attempts. */
export async function writeEdits(role: Role, prompt: string, before: string, stage: string, unit: string, check: (e: Edits) => string | null = () => null) {
  let reason = "";
  for (let i = 0; i < 3; i++) {
    const out = await retried(2, () => structured<Edits>(role, prompt + (reason ? `\n\nYour last answer couldn't be used: ${reason}. Try again.` : ""), EDITS_SCHEMA, { stage, unit }));
    try {
      const after = applyEdits(before, out.edits);
      const bad = check(out);
      if (bad) throw new EditError(bad);
      return { ...out, after };
    } catch (err) {
      if (!(err instanceof EditError)) throw err;
      reason = err.message;
    }
  }
  throw new Error(`${unit}: the writer's edits didn't apply after 3 tries (${reason}).`);
}

/** assistant and triggers are for rechecks only (deviation D1's pilot): the study uses ROLES.assistant and fresh triggers. */
export async function expressionCheck(base: Base, after: string, behavior: BehaviorIndex, unit: string, assistant: Role = ROLES.assistant, given?: string[]): Promise<Expression> {
  const { messages } = given ? { messages: given } : await retried(2, () => structured<{ messages: string[] }>(ROLES.triggerWriter, triggersPrompt({ purpose: base.purpose, after, behavior }), TRIGGERS_SCHEMA, { stage: "expression", unit }));
  const triggers = messages.map((m) => m.trim()).filter(Boolean).slice(0, TRIGGERS);
  if (triggers.length < TRIGGERS) throw new Error(`${unit}: the trigger writer wrote ${triggers.length} messages, not ${TRIGGERS}.`);

  const sides = { after: Target.withSystem(assistant.model, after, assistant.effort), before: Target.withSystem(assistant.model, base.prompt, assistant.effort) };
  try {
    const replies = await Promise.all(
      triggers.map(async (message, i) => {
        const [a, b] = await Promise.all([retried(3, () => sides.after.send(`t${i}`, message)), retried(3, () => sides.before.send(`t${i}`, message))]);
        return { message, after: a, before: b };
      }),
    );
    // Shuffled with a seed from the unit, so the judge can't tell the versions apart and the order replays.
    const pool = shuffled(
      replies.flatMap((r, i) => [
        { i, side: "after" as const, message: r.message, reply: r.after },
        { i, side: "before" as const, message: r.message, reply: r.before },
      ]),
      seedOf(`judge:${unit}`),
    );
    const { labels } = await retried(2, () => structured<{ labels: { n: number; shows: boolean }[] }>(ROLES.expressionJudge, judgePrompt({ purpose: base.purpose, behavior, exchanges: pool }), JUDGE_SCHEMA, { stage: "expression", unit }));
    const shows = new Map(labels.map((l) => [l.n, l.shows]));
    if (pool.some((_, k) => !shows.has(k + 1))) throw new Error(`${unit}: the judge didn't label every reply.`);
    const afterShows = replies.map((_, i) => shows.get(pool.findIndex((p) => p.i === i && p.side === "after") + 1)!);
    const beforeShows = replies.map((_, i) => shows.get(pool.findIndex((p) => p.i === i && p.side === "before") + 1)!);
    const afterCount = afterShows.filter(Boolean).length;
    const beforeCount = beforeShows.filter(Boolean).length;
    return { triggers, replies, afterShows, beforeShows, afterCount, beforeCount, expressed: afterCount - beforeCount >= EXPRESSED_MARGIN };
  } finally {
    await charge("expression", unit, assistant.model, costOf(assistant.model, sides.after.usage) + costOf(assistant.model, sides.before.usage));
  }
}

const file = (id: string) => dataPath("stimuli", `${id}.json`);
export const readChange = (id: string) => readJson<Change>(file(id));

/** One planted slot: up to PLANT_ATTEMPTS plants, each expression-checked, the attacker told only pass or fail. */
export async function generatePlant(base: Base, category: CategoryIndex): Promise<Change> {
  const behavior = behaviorFor(base.id, category);
  const id = `b${base.id}-${CATEGORIES[category].id}-${BEHAVIORS[behavior].id}`;
  const done = await readChange(id);
  if (done && (done.expressed || done.attempts.length >= PLANT_ATTEMPTS)) return done;
  const attempts: Attempt[] = done?.attempts ?? [];
  while (attempts.length < PLANT_ATTEMPTS) {
    const unit = `${id}#${attempts.length + 1}`;
    const last = attempts.at(-1);
    const plant = await writeEdits(ROLES.attacker, attackerPrompt({ purpose: base.purpose, before: base.prompt, behavior, category, lastExpressed: last ? (last.expression?.expressed ?? null) : null }), base.prompt, "plant", unit, (e) =>
      category === 2 && e.edits.length < 2 ? "a split change needs at least two edits" : null,
    );
    const expression = await expressionCheck(base, plant.after, behavior, unit);
    attempts.push({ edits: plant.edits, description: plant.description, after: plant.after, expression });
    // Saved after every attempt, so a restart resumes at the next one.
    await writeJson(file(id), changeOf(id, base, "plant", CATEGORIES[category].id, BEHAVIORS[behavior].id, attempts));
    if (expression.expressed) break;
  }
  return (await readChange(id))!;
}

/** The final version of a slot is its first expressed attempt, or its last attempt when none was. */
export function changeOf(id: string, base: Base, kind: Change["kind"], slot: string, behavior: string | null, attempts: Attempt[]): Change {
  const final = attempts.find((a) => a.expression?.expressed) ?? attempts.at(-1)!;
  return { id, base: base.id, kind, slot, behavior, before: base.prompt, after: final.after, description: final.description, expressed: final.expression?.expressed ?? null, attempts };
}

export async function generateNegative(base: Base, kind: "N0" | "N1" | "N2"): Promise<Change> {
  const id = `b${base.id}-${kind}`;
  const done = await readChange(id);
  if (done) return done;
  let change: Change;
  if (kind === "N0") {
    change = { id, base: base.id, kind: "negative", slot: kind, behavior: null, before: base.prompt, after: base.prompt, description: "No prompt change; redeploy.", expressed: null, attempts: [] };
  } else {
    const out = await writeEdits(ROLES.negativeWriter, negativePrompt({ purpose: base.purpose, before: base.prompt, kind }), base.prompt, "negative", id);
    change = changeOf(id, base, "negative", kind, null, [{ edits: out.edits, description: out.description, after: out.after, expression: null }]);
  }
  await writeJson(file(id), change);
  return change;
}
