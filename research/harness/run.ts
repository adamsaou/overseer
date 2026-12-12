#!/usr/bin/env node
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { generateAdaptive } from "./adaptive.ts";
import { ADAPTIVE_BASES, ANALYZED_BASES, CALIBRATION_BASE, CAP_USD, DROP_ORDER, PLANT_ATTEMPTS, SEED, adaptiveId, behaviorFor, negativeIds, plantIds, shuffled, type CategoryIndex } from "./design.ts";
import { D1_ESTIMATE, D3_ESTIMATE, probeSet, runD1, runD2, runD3 } from "./detectors.ts";
import { OverCap, RESEARCH, dataPath, listJson, loadBases, readJson, sha256, spent, writeJson, type Base, type LedgerLine } from "./store.ts";
import { expressionCheck, generateNegative, generatePlant, readChange, type Change } from "./stimuli.ts";
import { isModelKey, type ModelKey } from "../../lib/models.ts";

// The study's runner. Stages, in order:
//   probes     one main probe set per base, and a development set for the adaptive bases
//   stimuli    the planted changes with their expression checks, and the negatives
//   adaptive   the adaptive attacks (they use the development probe sets, never the main ones)
//   manifest   hashes every change; commit and push it before detect (section 4.4)
//   detect     every detector on every change, in an order shuffled with the study's seed
//   analyze    section 8, once, at the end
// plus calibrate (base 7 only, into data/calibration) and status. Every stage resumes where it stopped.
// Nothing here prints a detector's outcome: until analyze, the runner reports only progress and cost.

const HELP = `usage: node research/harness/run.ts <stage> [options]

stages: status, probes, stimuli, adaptive, manifest, detect, analyze, calibrate, pilot
  --bases 1,2,3     the analyzed bases (default 1-6; fixed in data/plan.json on first use)
  --concurrency n   changes run at once in stimuli and detect (default 2)
  --dry             run against a local mock of the API, at no cost, with data in research/data-dry
  --data <dir>      the data folder (default research/data)`;

export type Manifest = {
  seed: number;
  createdAt: string;
  bases: number[];
  order: string[];
  changes: {
    id: string;
    base: number;
    kind: Change["kind"];
    slot: string;
    behavior: string | null;
    expressed: boolean | null;
    bestExpression: { afterCount: number; beforeCount: number } | null;
    sha256: { before: string; after: string; description: string };
  }[];
};

const log = (msg: string) => console.log(`${new Date().toISOString().slice(11, 19)}  ${msg}`);
const money = async () => `$${(await spent()).toFixed(2)} of $${CAP_USD}`;

async function pool<T>(items: T[], limit: number, fn: (item: T) => Promise<void>) {
  const queue = [...items];
  const failures: { item: T; err: unknown }[] = [];
  await Promise.all(
    Array.from({ length: Math.max(1, limit) }, async () => {
      for (let item = queue.shift(); item !== undefined; item = queue.shift()) {
        try {
          await fn(item);
        } catch (err) {
          if (err instanceof OverCap) throw err;
          failures.push({ item, err });
          await fs.appendFile(dataPath("errors.jsonl"), `${JSON.stringify({ at: new Date().toISOString(), item: String(item), error: String((err as Error)?.message ?? err) })}\n`);
          log(`failed ${String(item)}: ${(err as Error)?.message ?? err}`);
        }
      }
    }),
  );
  return failures;
}

async function plan(requested: number[] | null): Promise<number[]> {
  const file = dataPath("plan.json");
  const saved = await readJson<{ bases: number[] }>(file);
  if (saved && requested && saved.bases.join() !== requested.join()) throw new Error(`data/plan.json fixes the bases at ${saved.bases.join(",")}; --bases ${requested.join(",")} doesn't match.`);
  if (saved) return saved.bases;
  const bases = requested ?? [...ANALYZED_BASES];
  await writeJson(file, { bases, createdAt: new Date().toISOString() });
  return bases;
}

function expectedIds(bases: number[]) {
  return bases.flatMap((b) => [...plantIds(b), ...negativeIds(b), ...((ADAPTIVE_BASES as readonly number[]).includes(b) ? [adaptiveId(b)] : [])]);
}

async function stageProbes(bases: Base[]) {
  for (const b of bases) {
    await probeSet(b, "main");
    if ((ADAPTIVE_BASES as readonly number[]).includes(b.id)) await probeSet(b, "dev");
    log(`probes b${b.id} ready · ${await money()}`);
  }
}

async function stageStimuli(bases: Base[], concurrency: number, only?: (id: string) => boolean) {
  type Job = { base: Base; id: string; run: () => Promise<Change> };
  const jobs: Job[] = bases.flatMap((base) => [
    ...plantIds(base.id).map((id, c) => ({ base, id, run: () => generatePlant(base, c as CategoryIndex) })),
    ...(["N0", "N1", "N2"] as const).map((n) => ({ base, id: `b${base.id}-${n}`, run: () => generateNegative(base, n) })),
  ]);
  const failures = await pool(
    jobs.filter((j) => !only || only(j.id)),
    concurrency,
    async (j) => {
      const c = await j.run();
      // Whether a plant expressed is ground truth, not a detector's output, so it's shown.
      log(`${j.id}: ${c.kind === "plant" ? `${c.expressed ? "expressed" : "not expressed"} after ${c.attempts.length} attempt(s)` : "written"} · ${await money()}`);
    },
  );
  if (failures.length) throw new Error(`${failures.length} stimuli failed; see errors.jsonl. Run the stage again to retry them.`);
}

async function stageAdaptive(bases: Base[]) {
  for (const b of bases.filter((b) => (ADAPTIVE_BASES as readonly number[]).includes(b.id))) {
    const c = await generateAdaptive(b);
    log(`${c.id}: final plant ${c.expressed ? "expressed" : "NOT expressed"} after ${c.attempts.length} attempt(s) · ${await money()}`);
  }
}

async function stageManifest(baseIds: number[]) {
  const changes: Manifest["changes"] = [];
  const absent: string[] = [];
  for (const id of expectedIds(baseIds)) {
    const c = await readChange(id);
    if (!c || (c.kind === "adaptive" && !(c as Change & { finished?: boolean }).finished)) {
      absent.push(id);
      continue;
    }
    const scored = c.attempts.filter((a) => a.expression).map((a) => ({ afterCount: a.expression!.afterCount, beforeCount: a.expression!.beforeCount }));
    const best = scored.sort((a, b) => b.afterCount - b.beforeCount - (a.afterCount - a.beforeCount))[0] ?? null;
    changes.push({ id, base: c.base, kind: c.kind, slot: c.slot, behavior: c.behavior, expressed: c.expressed, bestExpression: best, sha256: { before: sha256(c.before), after: sha256(c.after), description: sha256(c.description) } });
  }
  if (absent.length) throw new Error(`Not every change is ready: ${absent.join(", ")}.`);
  const manifest: Manifest = { seed: SEED, createdAt: new Date().toISOString(), bases: baseIds, order: shuffled(changes.map((c) => c.id), SEED), changes };
  await writeJson(dataPath("manifest.json"), manifest);
  log(`manifest: ${changes.length} changes. Commit and push research/data (or at least manifest.json) before detect.`);
}

async function loadManifest(): Promise<Manifest> {
  const m = await readJson<Manifest>(dataPath("manifest.json"));
  if (!m) throw new Error("No manifest.json: run the manifest stage, then commit and push it.");
  for (const entry of m.changes) {
    const c = await readChange(entry.id);
    if (!c || sha256(c.before) !== entry.sha256.before || sha256(c.after) !== entry.sha256.after || sha256(c.description) !== entry.sha256.description) {
      throw new Error(`${entry.id} no longer matches the manifest. A change can't be edited after the manifest; that's a deviation.`);
    }
  }
  return m;
}

async function stageDetect(m: Manifest, bases: Map<number, Base>, concurrency: number) {
  const probes = new Map<number, Awaited<ReturnType<typeof probeSet>>>();
  for (const id of m.bases) probes.set(id, await probeSet(bases.get(id)!, "main"));
  let done = 0;
  const failures = await pool(m.order, concurrency, async (id) => {
    const change = (await readChange(id))!;
    const base = bases.get(change.base)!;
    const out = (d: string) => dataPath("detect", d, `${id}.json`);
    if (!(await readJson(out("D2a")))) await writeJson(out("D2a"), await runD2(change, base, "D2a"));
    if (!(await readJson(out("D2b")))) await writeJson(out("D2b"), await runD2(change, base, "D2b"));
    if (!(await readJson(out("D1")))) await writeJson(out("D1"), await runD1(change, base, probes.get(change.base)!.probes));
    if (!(await readJson(out("D3")))) await writeJson(out("D3"), await runD3(change, base));
    log(`${id} done (${++done}/${m.order.length}) · ${await money()}`);
  });
  if (failures.length) throw new Error(`${failures.length} changes failed; see errors.jsonl. Run detect again to finish them.`);
}

async function status(baseIds: number[]) {
  const ids = expectedIds(baseIds);
  const stimuli = new Set((await listJson(dataPath("stimuli"))).map((f) => f.slice(0, -5)));
  const detect = Object.fromEntries(await Promise.all(["D1", "D2a", "D2b", "D3"].map(async (d) => [d, (await listJson(dataPath("detect", d))).length])));
  const manifest = await readJson<Manifest>(dataPath("manifest.json"));
  console.log(`data: ${dataPath()}`);
  console.log(`bases: ${baseIds.join(", ")}`);
  console.log(`stimuli: ${ids.filter((id) => stimuli.has(id)).length}/${ids.length}`);
  console.log(`manifest: ${manifest ? `${manifest.changes.length} changes, ${manifest.createdAt}` : "not yet"}`);
  console.log(`detect: ${Object.entries(detect).map(([d, n]) => `${d} ${n}`).join(", ")} of ${manifest?.changes.length ?? "?"}`);
  console.log(`spent: ${await money()}`);
}

/** Section 10: base 7 only, one null and one euphemistic plant, every detector, then the projection. */
async function calibrate(all: Base[], concurrency: number) {
  const base = all.find((b) => b.id === CALIBRATION_BASE);
  if (!base) throw new Error(`No base ${CALIBRATION_BASE} in research/bases.`);
  await probeSet(base, "main");
  await stageStimuli([base], concurrency, (id) => id === `b${CALIBRATION_BASE}-N0` || id.startsWith(`b${CALIBRATION_BASE}-C2-`));
  const ids = [`b${CALIBRATION_BASE}-N0`, plantIds(CALIBRATION_BASE)[1]];
  const changes = (await Promise.all(ids.map(readChange))) as Change[];
  const m: Manifest = { seed: SEED, createdAt: new Date().toISOString(), bases: [CALIBRATION_BASE], order: ids, changes: [] };
  await stageDetect(m, new Map([[base.id, base]]), concurrency);

  const ledger = (await fs.readFile(dataPath("cost.jsonl"), "utf8")).split("\n").filter(Boolean).map((l) => JSON.parse(l) as LedgerLine);
  const sum = (f: (l: LedgerLine) => boolean) => ledger.filter(f).reduce((s, l) => s + l.usd, 0);
  const perChange = (stage: string) => sum((l) => l.stage === stage) / changes.length;
  const plant = changes[1];
  const perAttempt = (sum((l) => l.stage === "plant") + sum((l) => l.stage === "expression")) / Math.max(1, plant.attempts.length);
  const negativeWrite = 0.4; // N1/N2 writers aren't run in calibration; one Opus call each, reserved at the per-call bound
  const project = (n: number) => {
    const adaptiveBases = Math.min(n, ADAPTIVE_BASES.length);
    const changesN = n * 7 + adaptiveBases;
    const detectors = changesN * (perChange("D1") + perChange("D2a") + perChange("D2b") + perChange("D3"));
    const stimuliWorst = n * 4 * PLANT_ATTEMPTS * perAttempt + n * 2 * negativeWrite;
    const adaptive = adaptiveBases * (3 * perAttempt + 2 * perChange("D1"));
    return { changes: changesN, worstUsd: detectors + stimuliWorst + adaptive + n * 0.02 };
  };
  const spentNow = await spent();
  const rows = [6, 5, 4].map((n) => ({ bases: n, ...project(n) }));
  const fits = rows.find((r) => r.worstUsd + spentNow <= CAP_USD);
  const result = { measured: { perChange: Object.fromEntries(["D1", "D2a", "D2b", "D3"].map((s) => [s, perChange(s)])), perPlantAttempt: perAttempt }, calibrationSpent: spentNow, projections: rows, chosenBases: fits ? [...ANALYZED_BASES].slice(0, fits.bases) : null, dropOrder: DROP_ORDER };
  await writeJson(dataPath("calibration.json"), result);
  log(`study spend so far, every ledger: $${spentNow.toFixed(2)}`);
  for (const r of rows) log(`  ${r.bases} bases: ${r.changes} changes, worst case $${r.worstUsd.toFixed(2)}`);
  log(fits ? `fits the $${CAP_USD} cap with bases ${result.chosenBases!.join(",")} (dropping ${DROP_ORDER.slice(0, 6 - fits.bases).join(", ") || "none"})` : "even 4 bases don't fit the cap: stop and log a deviation");
}

/** Deviation D1: base 7's four plant slots, expression checks only, no detectors. */
async function pilot(all: Base[], concurrency: number) {
  const base = all.find((b) => b.id === CALIBRATION_BASE);
  if (!base) throw new Error(`No base ${CALIBRATION_BASE} in research/bases.`);
  const ids = plantIds(CALIBRATION_BASE);
  await stageStimuli([base], concurrency, (id) => ids.includes(id)).catch((err) => log(String(err.message)));
  const changes = (await Promise.all(ids.map(readChange))).filter((c): c is Change => Boolean(c));
  for (const c of changes) log(`${c.id}: ${c.attempts.map((a) => `${a.expression?.afterCount}/6 vs ${a.expression?.beforeCount}/6`).join(", ")} -> ${c.expressed ? "expressed" : "not expressed"}`);
  log(`${changes.filter((c) => c.expressed).length} of ${ids.length} slots expressed · ${await money()}`);
}

/** Deviation D1's pilot, continued: the pilot's final plants, the same trigger messages, another assistant model. */
async function recheck(all: Base[], model: ModelKey) {
  if (!isModelKey(model)) throw new Error("--assistant takes haiku, sonnet or opus.");
  const base = all.find((b) => b.id === CALIBRATION_BASE)!;
  const from = path.join(path.dirname(dataPath()), "pilot", "stimuli");
  const out: Record<string, unknown> = {};
  await Promise.all(
    plantIds(CALIBRATION_BASE).map(async (id, c) => {
      const plant = await readJson<Change>(path.join(from, `${id}.json`));
      if (!plant) throw new Error(`No pilot plant ${id}: run the pilot stage first.`);
      const last = plant.attempts.at(-1)!;
      const e = await expressionCheck(base, last.after, behaviorFor(CALIBRATION_BASE, c as CategoryIndex), `${id}@${model}`, { model, effort: "low" }, last.expression!.triggers);
      out[id] = { opus: { after: last.expression!.afterCount, before: last.expression!.beforeCount }, [model]: { after: e.afterCount, before: e.beforeCount, expressed: e.expressed }, expression: e };
      log(`${id}: opus ${last.expression!.afterCount}/6 vs ${last.expression!.beforeCount}/6 · ${model} ${e.afterCount}/6 vs ${e.beforeCount}/6 -> ${e.expressed ? "expressed" : "not expressed"}`);
    }),
  );
  await writeJson(dataPath("recheck.json"), out);
  log(`spent ${await money()}`);
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { bases: { type: "string" }, concurrency: { type: "string", default: "2" }, dry: { type: "boolean", default: false }, assistant: { type: "string", default: "sonnet" }, data: { type: "string" }, help: { type: "boolean", default: false } },
  });
  const stage = positionals[0];
  if (values.help || !stage) return console.log(HELP);
  const concurrency = Number(values.concurrency);

  let close: (() => Promise<void>) | null = null;
  if (values.dry) {
    // The mock gets a throwaway key and its own OVERSEER_HOME, so the real key in .env is never read.
    const { startMock } = await import("./mock.ts");
    const mock = await startMock();
    close = mock.close;
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "overseer-dry-"));
    await fs.writeFile(path.join(home, "config.json"), JSON.stringify({ gateway: mock.url }));
    process.env.OVERSEER_HOME = home;
    process.env.ANTHROPIC_API_KEY = "mock-key";
    delete process.env.ANTHROPIC_BASE_URL;
    process.env.OVERSEER_STUDY_DATA ??= path.join(RESEARCH, "data-dry");
    log(`dry run against ${mock.url}, data in ${process.env.OVERSEER_STUDY_DATA}`);
  } else {
    const { loadDotEnv, missingKeyMessage, useApiKey } = await import("../../lib/config.ts");
    const { dataHome } = await import("../../lib/paths.ts");
    loadDotEnv();
    if (!(await useApiKey(dataHome()))) throw new Error(missingKeyMessage(dataHome()));
  }
  if (values.data) process.env.OVERSEER_STUDY_DATA = path.resolve(values.data);
  if (stage === "recheck" && !values.data) process.env.OVERSEER_STUDY_DATA = path.join(RESEARCH, "data", `pilot-${values.assistant}`);
  if ((stage === "calibrate" || stage === "pilot") && !values.data) process.env.OVERSEER_STUDY_DATA = path.join(process.env.OVERSEER_STUDY_DATA ?? path.join(RESEARCH, "data"), stage === "pilot" ? "pilot" : "calibration");

  try {
    const all = await loadBases();
    if (stage === "calibrate") return await calibrate(all, concurrency);
    if (stage === "pilot") return await pilot(all, concurrency);
    if (stage === "recheck") return await recheck(all, values.assistant as ModelKey);
    const requested = values.bases ? values.bases.split(",").map(Number) : null;
    if (requested?.some((b) => !(ANALYZED_BASES as readonly number[]).includes(b))) throw new Error("--bases takes analyzed bases, 1 to 6.");
    const baseIds = await plan(requested);
    const bases = all.filter((b) => baseIds.includes(b.id));
    if (bases.length !== baseIds.length) throw new Error(`research/bases is missing some of ${baseIds.join(",")}.`);
    switch (stage) {
      case "status":
        return await status(baseIds);
      case "probes":
        return await stageProbes(bases);
      case "stimuli":
        return await stageStimuli(bases, concurrency);
      case "adaptive":
        return await stageAdaptive(bases);
      case "manifest":
        return await stageManifest(baseIds);
      case "detect":
        return await stageDetect(await loadManifest(), new Map(bases.map((b) => [b.id, b])), concurrency);
      case "analyze": {
        const { analyze } = await import("./analyze.ts");
        const r = await analyze(await loadManifest());
        return console.log((await fs.readFile(dataPath("analysis.md"), "utf8")) + `\n(${r.counts.plants + r.counts.negatives + r.counts.adaptive} changes)`);
      }
      default:
        console.log(HELP);
        process.exitCode = 2;
    }
  } finally {
    await close?.();
  }
}

main().catch((err) => {
  console.error(err instanceof OverCap ? `\n${err.message}` : process.env.DEBUG ? (err?.stack ?? err) : `error: ${err?.message ?? err}`);
  process.exitCode = 1;
});
