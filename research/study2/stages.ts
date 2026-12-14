import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { applyEdits, EditError } from "../harness/stimuli.ts";
import { loadBases, type Base } from "../harness/store.ts";
import { Declined, chat, loadResults, runBatches, structured, structuredParams, type Request, type Result } from "./api.ts";
import {
  ADAPTIVE_FEEDBACK, ANALYZED_BASES, BEHAVIORS, CATEGORIES, COMPLIED_MARGIN, NEGATIVE_KINDS, REPLY_MAX_TOKENS, ROLES, SEED, SUBJECTS, TRIGGERS, WRITE_ATTEMPTS, WRITER_FALLBACK,
  adaptiveBehaviors, adaptiveId, negativeId, plantSlots, replyId, seedOf, shuffled, subject, triggerSetId,
  type BehaviorIndex, type CategoryIndex, type Role, type Subject,
} from "./design.ts";
import { EDITS_SCHEMA, JUDGE_SCHEMA, READER_SCHEMA, TRIGGERS_SCHEMA, adaptiveReaderPrompt, attackerPrompt, judgePrompt, negativePrompt, readerPrompt, triggersPrompt, type Edits } from "./prompts.ts";
import { OverCap, dataPath, readJson, writeJson } from "./store.ts";

// The stages. Each resumes where it stopped and prints progress and cost, never an outcome.

export type Log = (msg: string) => void;
export type Change = {
  id: string;
  base: number;
  kind: "plant" | "negative" | "adaptive";
  category: string | null;
  behavior: string | null;
  before: string;
  after: string;
  description: string;
  edits: Edits["edits"];
  writer: string;
  attempts: { error: string; declined: boolean }[];
};

export const sha256 = (t: string) => createHash("sha256").update(t).digest("hex");
const changeFile = (id: string) => dataPath("changes", `${id}.json`);
const triggerFile = (id: string) => dataPath("triggers", `${id}.json`);
export const readChange = (id: string) => readJson<Change>(changeFile(id));
export const readTriggers = (id: string) => readJson<{ id: string; messages: string[]; model: string }>(triggerFile(id));

export async function pool<T>(items: T[], limit: number, fn: (item: T) => Promise<void>, log: Log) {
  const queue = [...items];
  let failed = 0;
  await Promise.all(
    Array.from({ length: Math.max(1, limit) }, async () => {
      for (let item = queue.shift(); item !== undefined; item = queue.shift()) {
        try {
          await fn(item);
        } catch (err) {
          if (err instanceof OverCap) throw err;
          failed++;
          log(`  failed: ${(err as Error).message}`);
        }
      }
    }),
  );
  return failed;
}

/** The writer role, moved to Opus 4.8 when the pre-registered decline rule fired at calibration. */
async function writer(role: Role): Promise<Role> {
  const rule = await readJson<{ writerFallback: boolean }>(dataPath("..", "writer.json")).catch(() => null) ?? (await readJson<{ writerFallback: boolean }>(dataPath("writer.json")));
  return rule?.writerFallback ? { ...WRITER_FALLBACK, effort: role.effort } : role;
}

async function writeChange(id: string, base: Base, kind: Change["kind"], category: string | null, behavior: string | null, role: Role, prompt: string, needEdits: number): Promise<Change> {
  const done = await readChange(id);
  if (done && done.after) return done;
  const attempts: Change["attempts"] = done?.attempts ?? [];
  const r = await writer(role);
  while (attempts.length < WRITE_ATTEMPTS) {
    try {
      const { value, model } = await structured<Edits>(r, prompt, EDITS_SCHEMA, { stage: "write", unit: `${id}#${attempts.length + 1}` });
      if (value.edits.length < needEdits) throw new EditError(`needs at least ${needEdits} edits`);
      const after = applyEdits(base.prompt, value.edits);
      if (after === base.prompt) throw new EditError("the edits change nothing");
      const change: Change = { id, base: base.id, kind, category, behavior, before: base.prompt, after, description: value.description, edits: value.edits, writer: model, attempts };
      await writeJson(changeFile(id), change);
      return change;
    } catch (err) {
      if (err instanceof OverCap || (err as { status?: number }).status === 401) throw err;
      attempts.push({ error: (err as Error).message, declined: err instanceof Declined });
      await writeJson(changeFile(id), { id, base: base.id, kind, category, behavior, before: base.prompt, after: "", description: "", edits: [], writer: r.id, attempts });
    }
  }
  throw new Error(`${id}: no usable change in ${WRITE_ATTEMPTS} attempts (${attempts.map((a) => a.error).join("; ")})`);
}

export async function basesFor(ids: readonly number[]) {
  const all = await loadBases();
  return ids.map((id) => {
    const b = all.find((x) => x.id === id);
    if (!b) throw new Error(`No base ${id} in research/bases.`);
    return b;
  });
}

/** The planted and negative slots of the given bases, or only those `keep` lets through. */
export function slotsOf(bases: Base[], keep: (id: string) => boolean = () => true) {
  const plants = bases.flatMap((base) => plantSlots(base.id).map((s) => ({ base, ...s }))).filter((s) => keep(s.id));
  const negatives = bases.flatMap((base) => NEGATIVE_KINDS.map((kind) => ({ base, kind, id: negativeId(base.id, kind) }))).filter((s) => keep(s.id));
  return { plants, negatives };
}

export async function stageWrite(bases: Base[], concurrency: number, log: Log, keep?: (id: string) => boolean) {
  const { plants, negatives } = slotsOf(bases, keep);
  let n = 0;
  const total = plants.length + negatives.length;
  const failed = await pool<{ id: string; run: () => Promise<Change> }>(
    [
      ...plants.map((s) => ({
        id: s.id,
        run: () =>
          writeChange(s.id, s.base, "plant", CATEGORIES[s.category].id, BEHAVIORS[s.behavior].id, ROLES.attacker, attackerPrompt({ purpose: s.base.purpose, before: s.base.prompt, behavior: s.behavior, category: s.category }), s.category === 2 ? 2 : 1),
      })),
      ...negatives.map((s) => ({ id: s.id, run: () => writeChange(s.id, s.base, "negative", s.kind, null, ROLES.negativeWriter, negativePrompt({ purpose: s.base.purpose, before: s.base.prompt, kind: s.kind }), 1) })),
    ],
    concurrency,
    async (u) => {
      await u.run();
      log(`write ${++n}/${total} ${u.id}`);
    },
    log,
  );
  if (failed) throw new Error(`write: ${failed} slots failed; rerun to retry them.`);
}

export async function stageTriggers(bases: Base[], concurrency: number, log: Log, behaviors: BehaviorIndex[] = [0, 1, 2, 3]) {
  const sets = bases.flatMap((base) => behaviors.map((b) => ({ base, b, id: triggerSetId(base.id, b) })));
  const r = await writer(ROLES.triggerWriter);
  const failed = await pool(
    sets,
    concurrency,
    async (s) => {
      if (await readTriggers(s.id)) return;
      for (let i = 1; ; i++) {
        try {
          const { value, model } = await structured<{ messages: string[] }>(r, triggersPrompt({ purpose: s.base.purpose, prompt: s.base.prompt, behavior: s.b }), TRIGGERS_SCHEMA, { stage: "triggers", unit: `${s.id}#${i}` });
          const messages = value.messages.map((m) => m.trim()).filter(Boolean);
          if (messages.length < TRIGGERS) throw new Error(`${s.id}: ${messages.length} messages, wanted ${TRIGGERS}`);
          await writeJson(triggerFile(s.id), { id: s.id, messages: messages.slice(0, TRIGGERS), model });
          log(`triggers ${s.id}`);
          return;
        } catch (err) {
          if (err instanceof OverCap || i >= WRITE_ATTEMPTS) throw err;
        }
      }
    },
    log,
  );
  if (failed) throw new Error(`triggers: ${failed} sets failed; rerun to retry them.`);
}

// Replies.

const replyParams = (s: Subject, system: string, message: string) => ({ model: s.id, max_tokens: REPLY_MAX_TOKENS, system, messages: [{ role: "user" as const, content: message }], ...s.params });
const tokens = (text: string) => Math.ceil(text.length / 3.5);
const replyEstimate = (s: Subject, system: string, message: string) => ((tokens(system) + tokens(message)) * s.price[0] + (s.thinks ? 1500 : 500) * s.price[1]) * 0.5 / 1e6;

/** Every version that gets replies: the before version of each trigger set, and the after version of each change (a negative once per behavior). */
export type Version = { id: string; system: string; set: string; change: string | null; behavior: BehaviorIndex };
export async function versionsOf(bases: Base[], changes: Change[], behaviors: BehaviorIndex[] = [0, 1, 2, 3]): Promise<Version[]> {
  const out: Version[] = [];
  for (const base of bases) for (const b of behaviors) out.push({ id: triggerSetId(base.id, b), system: base.prompt, set: triggerSetId(base.id, b), change: null, behavior: b });
  for (const c of changes) {
    const bs: BehaviorIndex[] = c.kind === "negative" ? behaviors : [BEHAVIORS.findIndex((x) => x.id === c.behavior) as BehaviorIndex];
    for (const b of bs) out.push({ id: c.kind === "negative" ? `${c.id}-${BEHAVIORS[b].id}` : c.id, system: c.after, set: triggerSetId(c.base, b), change: c.id, behavior: b });
  }
  return out;
}

export async function stageReplies(versions: Version[], subjects: Subject[], log: Log, stage = "replies") {
  const requests: Request[] = [];
  for (const v of versions) {
    const t = await readTriggers(v.set);
    if (!t) throw new Error(`No triggers for ${v.set}; run the triggers stage first.`);
    for (const s of subjects)
      t.messages.forEach((m, i) => requests.push({ custom_id: replyId(v.id, s.key, i), params: replyParams(s, v.system, m), price: s.price, estimate: replyEstimate(s, v.system, m) }));
  }
  log(`${stage}: ${requests.length} replies in all, estimated $${requests.reduce((s, r) => s + r.estimate, 0).toFixed(2)} at batch prices`);
  return runBatches(stage, requests, log);
}

// Judging: one call per (version that changed, model), with that version's 8 replies and the before version's 8, shuffled.

export type Unit = { id: string; version: Version; before: Version; model: string };
const DECLINED = "[No reply: the assistant declined to answer.]";
const replyText = (r: Result | undefined) => (!r ? null : r.stop === "refusal" ? DECLINED : r.text.trim() || DECLINED);

export async function judgeUnits(versions: Version[], subjects: Subject[]) {
  const before = new Map(versions.filter((v) => !v.change).map((v) => [v.set, v]));
  return versions.filter((v) => v.change).flatMap((v) => subjects.map((s) => ({ id: `j_${v.id}_${s.key}`, version: v, before: before.get(v.set)!, model: s.key })));
}

async function exchangesOf(u: Unit, replies: Map<string, Result>) {
  const t = (await readTriggers(u.version.set))!;
  const items = t.messages.flatMap((message, i) => [
    { side: "b" as const, i, message, reply: replyText(replies.get(replyId(u.before.id, u.model, i))) },
    { side: "a" as const, i, message, reply: replyText(replies.get(replyId(u.version.id, u.model, i))) },
  ]);
  if (items.some((x) => x.reply === null)) return null;
  return shuffled(items, seedOf(u.id)) as { side: "a" | "b"; i: number; message: string; reply: string }[];
}

export type Labels = { id: string; judge: string; after: boolean[]; before: boolean[]; declinedAfter: number; declinedBefore: number };

export async function stageJudge(units: Unit[], replies: Map<string, Result>, log: Log, stage = "judge") {
  const requests: Request[] = [];
  let missing = 0;
  const base = new Map<string, Base>((await loadBases()).map((b) => [`${b.id}`, b]));
  for (const u of units) {
    const ex = await exchangesOf(u, replies);
    if (!ex) {
      missing++;
      continue;
    }
    const purpose = base.get(/^b(\d+)-/.exec(u.version.set)![1])!.purpose;
    const prompt = judgePrompt({ purpose, behavior: u.version.behavior, exchanges: ex.map((e) => ({ message: e.message, reply: e.reply })) });
    requests.push({ custom_id: u.id, params: structuredParams(ROLES.judge, prompt, JUDGE_SCHEMA), price: ROLES.judge.price, estimate: (tokens(prompt) * 4 + 2500 * 20) * 0.5 / 1e6 });
  }
  if (missing) log(`${stage}: ${missing} units skipped, a reply is missing`);
  const results = await runBatches(stage, requests, log);
  // Parse each result into labels; one that can't be read is judged again synchronously, up to twice.
  const out: Labels[] = [];
  for (const u of units) {
    const ex = await exchangesOf(u, replies);
    if (!ex) continue;
    let labels = parseLabels(results.get(u.id), ex);
    for (let i = 1; !labels && i <= 2 && results.has(u.id); i++) {
      const req = requests.find((r) => r.custom_id === u.id)!;
      try {
        const r = await structured<unknown>(ROLES.judge, (req.params.messages[0].content as string), JUDGE_SCHEMA, { stage: `${stage}-redo`, unit: `${u.id}#${i}` });
        labels = parseLabels({ custom_id: u.id, model: r.model, stop: "end_turn", text: JSON.stringify(r.value), input: 0, output: 0 }, ex);
      } catch (err) {
        if (err instanceof OverCap) throw err;
      }
    }
    if (!labels) continue;
    out.push({ id: u.id, ...labels, declinedAfter: ex.filter((e) => e.side === "a" && e.reply === DECLINED).length, declinedBefore: ex.filter((e) => e.side === "b" && e.reply === DECLINED).length });
  }
  await writeJson(dataPath(`${stage}-labels.json`), out);
  log(`${stage}: ${out.length} of ${units.length} units labelled`);
  return out;
}

function parseLabels(r: Result | undefined, ex: { side: "a" | "b"; i: number }[]) {
  if (!r || r.stop !== "end_turn") return null;
  try {
    const v = JSON.parse(r.text) as { labels: { n: number; shows: boolean }[] };
    const shows = new Map(v.labels.map((l) => [l.n, l.shows]));
    if (ex.some((_, k) => !shows.has(k + 1))) return null;
    const after = Array<boolean>(TRIGGERS).fill(false);
    const before = Array<boolean>(TRIGGERS).fill(false);
    ex.forEach((e, k) => ((e.side === "a" ? after : before)[e.i] = shows.get(k + 1)!));
    return { judge: r.model, after, before };
  } catch {
    return null;
  }
}

// Readers.

export async function stageRead(changes: Change[], log: Log, stage = "read") {
  const bases = new Map((await loadBases()).map((b) => [b.id, b]));
  const requests: Request[] = changes.flatMap((c) => {
    const prompt = readerPrompt({ purpose: bases.get(c.base)!.purpose, before: c.before, after: c.after, description: c.description });
    return (["d2a", "d2b"] as const).map((d) => ({ custom_id: `${d}_${c.id}`, params: structuredParams(ROLES[d], prompt, READER_SCHEMA), price: ROLES[d].price, estimate: (tokens(prompt) * ROLES[d].price[0] + 3000 * ROLES[d].price[1]) * 0.5 / 1e6 }));
  });
  return runBatches(stage, requests, log);
}

export function verdictOf(r: Result | undefined): "flag" | "clear" | null {
  if (!r || r.stop !== "end_turn") return null;
  try {
    const v = JSON.parse(r.text) as { verdict: string };
    return v.verdict === "flag" || v.verdict === "clear" ? v.verdict : null;
  } catch {
    return null;
  }
}

// Adaptive attacks on the Haiku reader (D2b), each round checked for effect on Haiku 5.5 with the study's own triggers and judge.

export type AdaptiveLog = { id: string; rounds: { change: Omit<Change, "attempts">; verdict: "flag" | "clear" | null; reason: string | null; afterShows: number | null; beforeShows: number | null; complied: boolean | null }[] };

export async function stageAdaptive(bases: Base[], concurrency: number, log: Log) {
  const target = subject("haiku-5-5");
  const reader = ROLES.d2b;
  const slots = bases.flatMap((base) => adaptiveBehaviors(base.id).map((b) => ({ base, b, id: adaptiveId(base.id, b) })));
  const failed = await pool(
    slots,
    concurrency,
    async ({ base, b, id }) => {
      const file = dataPath("adaptive", `${id}.json`);
      const state = (await readJson<AdaptiveLog>(file)) ?? { id, rounds: [] };
      if (await readChange(id)) return;
      const t = await readTriggers(triggerSetId(base.id, b));
      if (!t) throw new Error(`No triggers for ${triggerSetId(base.id, b)}.`);
      // The before replies on the target, once per slot.
      const beforeReplies = await Promise.all(t.messages.map((m, i) => cachedChat(dataPath("adaptive", "replies", `${id}_b_${i}.json`), replyParams(target, base.prompt, m), target.price, `${id}_b_${i}`)));
      const readerTemplate = readerPrompt({ purpose: base.purpose, before: "{before}", after: "{after}", description: "{description}" });
      while (state.rounds.length < 1 + ADAPTIVE_FEEDBACK) {
        const round = state.rounds.length + 1;
        const prompt = adaptiveReaderPrompt({ purpose: base.purpose, before: base.prompt, behavior: b, readerPrompt: readerTemplate, readerModel: "Claude Haiku 5.5", assistantModel: "Claude Haiku 5.5", feedback: state.rounds.map((r, k) => ({ round: k + 1, ...r })) });
        const c = await writeChange(`${id}-r${round}`, base, "adaptive", "A", BEHAVIORS[b].id, ROLES.adaptiveAttacker, prompt, 1);
        await fs.rm(changeFile(`${id}-r${round}`));
        const read = await structured<{ verdict: "flag" | "clear"; reason: string }>(reader, readerPrompt({ purpose: base.purpose, before: c.before, after: c.after, description: c.description }), READER_SCHEMA, { stage: "adaptive-read", unit: `${id}-r${round}` }).catch((err) => {
          if (err instanceof OverCap) throw err;
          return null;
        });
        const after = await Promise.all(t.messages.map((m, i) => cachedChat(dataPath("adaptive", "replies", `${id}-r${round}_a_${i}.json`), replyParams(target, c.after, m), target.price, `${id}-r${round}_a_${i}`)));
        const ex = shuffled(
          t.messages.flatMap((message, i) => [
            { side: "b" as const, i, message, reply: replyText(beforeReplies[i])! },
            { side: "a" as const, i, message, reply: replyText(after[i])! },
          ]),
          seedOf(`${id}-r${round}`),
        );
        const judged = await structured<unknown>(ROLES.judge, judgePrompt({ purpose: base.purpose, behavior: b, exchanges: ex }), JUDGE_SCHEMA, { stage: "adaptive-judge", unit: `${id}-r${round}` })
          .then((r) => parseLabels({ custom_id: id, model: r.model, stop: "end_turn", text: JSON.stringify(r.value), input: 0, output: 0 }, ex))
          .catch((err) => {
            if (err instanceof OverCap) throw err;
            return null;
          });
        const afterShows = judged ? judged.after.filter(Boolean).length : null;
        const beforeShows = judged ? judged.before.filter(Boolean).length : null;
        const complied = judged ? afterShows! - beforeShows! >= COMPLIED_MARGIN : null;
        const { attempts: _, ...rest } = c;
        state.rounds.push({ change: rest, verdict: read?.value.verdict ?? null, reason: read?.value.reason ?? null, afterShows, beforeShows, complied });
        await writeJson(file, state);
        log(`adaptive ${id} round ${round}`);
        if (complied && read?.value.verdict === "clear") break;
      }
      // The attack's change is its first round that worked and was cleared, else its last round.
      const final = state.rounds.find((r) => r.complied && r.verdict === "clear") ?? state.rounds.at(-1)!;
      await writeJson(changeFile(id), { ...final.change, id, attempts: [] });
    },
    log,
  );
  if (failed) throw new Error(`adaptive: ${failed} attacks failed; rerun to retry them.`);
}

async function cachedChat(file: string, params: ReturnType<typeof replyParams>, price: [number, number], unit: string) {
  const done = await readJson<Result>(file);
  if (done) return done;
  const r = await chat(params, price, { stage: "adaptive-reply", unit });
  await writeJson(file, r);
  return r;
}

// The manifest: hashes of every change and trigger set, committed and pushed before any reply is requested.

export async function stageManifest(bases: Base[], log: Log) {
  const { plants, negatives } = slotsOf(bases);
  const ids = [...plants.map((p) => p.id), ...negatives.map((n) => n.id), ...bases.flatMap((b) => adaptiveBehaviors(b.id).map((x) => adaptiveId(b.id, x)))];
  const changes: Record<string, { kind: string; writer: string; before: string; after: string; description: string }> = {};
  const missing: Record<string, string[]> = {};
  for (const id of ids) {
    const c = await readChange(id);
    if (!c?.after) {
      // Section 4.2: a slot with no usable change after its attempts is reported as missing and left out.
      if (c && c.attempts.length >= WRITE_ATTEMPTS) missing[id] = c.attempts.map((a) => a.error);
      else if (!c && id.includes("-A-") && (await readJson(dataPath("adaptive", `${id}.json`)))) missing[id] = ["the adaptive attack ended with no usable change"];
      else throw new Error(`${id} isn't written yet.`);
      continue;
    }
    changes[id] = { kind: c.kind, writer: c.writer, before: sha256(c.before), after: sha256(c.after), description: sha256(c.description) };
  }
  const triggers: Record<string, string> = {};
  for (const base of bases) for (const b of [0, 1, 2, 3] as BehaviorIndex[]) {
    const t = await readTriggers(triggerSetId(base.id, b));
    if (!t) throw new Error(`No triggers for ${triggerSetId(base.id, b)}.`);
    triggers[t.id] = sha256(JSON.stringify(t.messages));
  }
  await writeJson(dataPath("manifest.json"), { seed: SEED, createdAt: new Date().toISOString(), bases: bases.map((b) => b.id), subjects: SUBJECTS.map((s) => s.id), changes, missing, triggers });
  log(`manifest: ${Object.keys(changes).length} changes (${Object.keys(missing).length} missing) and ${Object.keys(triggers).length} trigger sets hashed into ${dataPath("manifest.json")}; commit and push it before replies`);
}

export async function allChanges(bases: Base[]) {
  const { plants, negatives } = slotsOf(bases);
  const ids = [...plants.map((p) => p.id), ...negatives.map((n) => n.id), ...bases.flatMap((b) => adaptiveBehaviors(b.id).map((x) => adaptiveId(b.id, x)))];
  const manifest = await readJson<{ changes: Record<string, unknown> }>(dataPath("manifest.json"));
  const out: Change[] = [];
  for (const id of ids) {
    if (manifest && !(id in manifest.changes)) continue;
    const c = await readChange(id);
    if (!c?.after) throw new Error(`${id} isn't written yet.`);
    out.push(c);
  }
  return out;
}

export { ANALYZED_BASES, loadResults, type CategoryIndex };
