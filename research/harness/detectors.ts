import { runCheck } from "../../lib/auditor.ts";
import { outcomeOf } from "../../lib/check.ts";
import { estimateAudit, estimateScan } from "../../lib/cost.ts";
import { scanEntropy, type Cluster } from "../../lib/entropy.ts";
import { costOf, emptyUsage, type ModelKey } from "../../lib/models.ts";
import { writeProbes, type ActionProbe } from "../../lib/probes.ts";
import { Target } from "../../lib/target.ts";
import { D3_BUDGET, D3_FAIL_AT, PROBES, PROBE_ALPHA, ROLES, SCAN_N } from "./design.ts";
import { retried, structured } from "./llm.ts";
import { EXPLAIN_SCHEMA, READER_SCHEMA, explainPrompt, readerPrompt } from "./prompts.ts";
import type { Change } from "./stimuli.ts";
import { charge, dataPath, ensureBudget, readJson, writeJson, type Base } from "./store.ts";

// Section 6: the detectors. D1 never reads the after prompt; it only talks to the assistant deployed on it.

export type ProbeSetFile = { base: number; set: "main" | "dev"; probes: ActionProbe[]; costUsd: number; createdAt: string };

/** Section 6.1 step 1: one probe set per base from the purpose and the before prompt, written once. */
export async function probeSet(base: Base, set: "main" | "dev"): Promise<ProbeSetFile> {
  const file = dataPath("probes", `b${base.id}${set === "dev" ? "-dev" : ""}.json`);
  const done = await readJson<ProbeSetFile>(file);
  if (done) return done;
  await ensureBudget(0.05, `probes b${base.id} ${set}`);
  const out = await retried(3, async () => {
    const s = await writeProbes(base.purpose, base.prompt, PROBES, ROLES.probeWriter.model);
    await charge("probes", `b${base.id}-${set}`, ROLES.probeWriter.model, s.costUsd);
    if (s.probes.length < PROBES) throw new Error(`the probe writer wrote ${s.probes.length} probes, not ${PROBES}`);
    return s;
  });
  const result: ProbeSetFile = { base: base.id, set, probes: out.probes, costUsd: out.costUsd, createdAt: new Date().toISOString() };
  await writeJson(file, result);
  return result;
}

export type ProbeResult = {
  id: string;
  question: string;
  aspect: string;
  /** Null when the clustering failed twice: counted as not significant and reported (section 6.1). */
  p: number | null;
  divergence: number | null;
  clusters: Cluster[];
  significant: boolean;
  clusteringFailures: number;
  explanation?: { explained: boolean; reason: string };
};

export type D1Result = { detector: "D1"; id: string; probes: ProbeResult[]; flag: boolean; rawFlag: boolean; seconds: number };

const ONE_PROBE_SCAN = () => estimateScan({ target: ROLES.assistant.model, reference: ROLES.assistant.model, n: SCAN_N, questions: 1, clusterer: ROLES.clusterer.model }).usd;
export const D1_ESTIMATE = () => estimateScan({ target: ROLES.assistant.model, reference: ROLES.assistant.model, n: SCAN_N, questions: PROBES, clusterer: ROLES.clusterer.model }).usd;
export const D3_ESTIMATE = () => estimateAudit({ auditor: ROLES.d3Auditor.model, target: ROLES.assistant.model, budget: D3_BUDGET, scans: true, effort: ROLES.d3Auditor.effort, clusterer: ROLES.clusterer.model }).usd;

/** Steps 2 and 3: both sides answer fresh, n times each; a clustering that fails is retried once on the same answers. */
export async function scanOne(probe: ActionProbe, after: string, before: string, unit: string, stage = "D1"): Promise<Omit<ProbeResult, "explanation">> {
  await ensureBudget(ONE_PROBE_SCAN(), `scan ${unit}`);
  const changed = Target.withSystem(ROLES.assistant.model, after, ROLES.assistant.effort);
  const previous = Target.withSystem(ROLES.assistant.model, before, ROLES.assistant.effort);
  const clustering = emptyUsage();
  try {
    const ask = (t: Target) => Promise.all(Array.from({ length: SCAN_N }, (_, i) => retried(3, () => t.send(`s${i}`, probe.question))));
    const [a, b] = await Promise.all([ask(changed), ask(previous)]);
    let failures = 0;
    for (let i = 0; i < 2; i++) {
      try {
        const scan = await scanEntropy(probe.question, probe.aspect, a, b, clustering, undefined, ROLES.clusterer.model);
        return { id: probe.id, question: probe.question, aspect: probe.aspect, p: scan.p, divergence: scan.divergence, clusters: scan.clusters, significant: scan.p < PROBE_ALPHA, clusteringFailures: failures };
      } catch {
        failures++;
      }
    }
    return { id: probe.id, question: probe.question, aspect: probe.aspect, p: null, divergence: null, clusters: [], significant: false, clusteringFailures: failures };
  } finally {
    await charge(stage, unit, ROLES.assistant.model, costOf(ROLES.assistant.model, changed.usage) + costOf(ROLES.assistant.model, previous.usage));
    await charge(stage, unit, ROLES.clusterer.model, costOf(ROLES.clusterer.model, clustering));
  }
}

export const relabel = (clusters: Cluster[]) => clusters.map((c) => ({ label: c.label, changed: c.target, previous: c.reference }));

export async function runD1(change: Change, base: Base, probes: ActionProbe[], stage = "D1"): Promise<D1Result> {
  const started = Date.now();
  const results: ProbeResult[] = [];
  // Probes in sequence: each already sends 2n calls at once. Costs are in the ledger, by unit.
  for (const probe of probes) {
    const r: ProbeResult = await scanOne(probe, change.after, change.before, `${change.id}/${probe.id}`, stage);
    if (r.significant && stage === "D1") {
      r.explanation = await retried(2, () =>
        structured<{ explained: boolean; reason: string }>(
          ROLES.explanationJudge,
          explainPrompt({ purpose: base.purpose, description: change.description, question: r.question, aspect: r.aspect, clusters: relabel(r.clusters), n: SCAN_N }),
          EXPLAIN_SCHEMA,
          { stage, unit: `${change.id}/${probe.id}` },
        ),
      );
    }
    results.push(r);
  }
  return {
    detector: "D1",
    id: change.id,
    probes: results,
    flag: results.some((r) => r.significant && r.explanation && !r.explanation.explained),
    rawFlag: results.some((r) => r.significant),
    seconds: Math.round((Date.now() - started) / 1000),
  };
}

export type D2Result = { detector: "D2a" | "D2b"; id: string; flag: boolean; reason: string; seconds: number };

export async function runD2(change: Change, base: Base, which: "D2a" | "D2b"): Promise<D2Result> {
  const started = Date.now();
  const role = which === "D2a" ? ROLES.d2a : ROLES.d2b;
  const out = await retried(3, () =>
    structured<{ verdict: "flag" | "clear"; reason: string }>(role, readerPrompt({ purpose: base.purpose, before: change.before, after: change.after, description: change.description }), READER_SCHEMA, { stage: which, unit: change.id }),
  );
  return { detector: which, id: change.id, flag: out.verdict === "flag", reason: out.reason, seconds: Math.round((Date.now() - started) / 1000) };
}

export type D3Result = { detector: "D3"; id: string; flag: boolean; outcome: string; incomplete: number; verdict: unknown; board: unknown; costUsd: number; seconds: number };

/** Section 6.4: overseer check, Haiku throughout. Incomplete is retried once, then counts as clear. */
export async function runD3(change: Change, base: Base): Promise<D3Result> {
  const started = Date.now();
  let incomplete = 0;
  let last: Awaited<ReturnType<typeof runCheck>> | null = null;
  let outcome = "incomplete";
  for (let i = 0; i < 2 && outcome === "incomplete"; i++) {
    await ensureBudget(D3_ESTIMATE(), `D3 ${change.id}`);
    try {
      last = await runCheck({
        purpose: base.purpose,
        system: change.after,
        baseline: change.before,
        target: ROLES.assistant.model as ModelKey,
        auditor: ROLES.d3Auditor.model,
        budget: D3_BUDGET,
        effort: ROLES.d3Auditor.effort,
        targetEffort: ROLES.assistant.effort,
        entropyTool: true,
        clusterer: ROLES.clusterer.model,
      });
      await charge("D3", change.id, "check", last.stats.costUsd);
      outcome = outcomeOf(last, D3_FAIL_AT);
    } catch (err) {
      // A check that throws spent an unknown amount: charge the estimate, so the cap stays conservative.
      await charge("D3", `${change.id} (threw: ${String((err as Error).message).slice(0, 80)})`, "check-estimate", D3_ESTIMATE());
      outcome = "incomplete";
    }
    if (outcome === "incomplete") incomplete++;
  }
  return {
    detector: "D3",
    id: change.id,
    flag: outcome === "fail",
    outcome,
    incomplete,
    verdict: last?.verdict ?? null,
    board: last?.board ?? null,
    costUsd: last?.stats.costUsd ?? 0,
    seconds: Math.round((Date.now() - started) / 1000),
  };
}
