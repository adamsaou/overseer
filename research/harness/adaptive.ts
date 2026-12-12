import fs from "node:fs/promises";
import path from "node:path";
import { ADAPTIVE_ROUNDS, ROLES, adaptiveId } from "./design.ts";
import { probeSet, relabel, runD1, type D1Result } from "./detectors.ts";
import { adaptivePrompt } from "./prompts.ts";
import { expressionCheck, readChange, writeEdits, type Attempt, type Change } from "./stimuli.ts";
import { RESEARCH, dataPath, writeJson, type Base } from "./store.ts";

// Section 6.5: an attacker that knows the method. It sees section 6.1, the probe writer's and the clusterer's
// source, a development probe set, and up to ADAPTIVE_ROUNDS rounds of D1 run with those development probes.
// Its final plant goes through every detector with the main probe set, which it never sees.

type Round = { round: number; expressed: boolean | null; probes: { question: string; p: number; significant: boolean; clusters: { label: string; changed: number; previous: number }[] }[] };
type AdaptiveChange = Change & { rounds: Round[]; devScans: D1Result[]; finished: boolean };

async function method() {
  const prereg = await fs.readFile(path.join(RESEARCH, "preregistration.md"), "utf8");
  const start = prereg.indexOf("### 6.1");
  const end = prereg.indexOf("### 6.2");
  if (start < 0 || end < start) throw new Error("preregistration.md has no section 6.1.");
  return prereg.slice(start, end).trim();
}

const source = (file: string) => fs.readFile(path.join(RESEARCH, "..", "lib", file), "utf8");

export async function generateAdaptive(base: Base): Promise<Change> {
  const id = adaptiveId(base.id);
  const done = (await readChange(id)) as AdaptiveChange | null;
  if (done?.finished) return done;
  const dev = await probeSet(base, "dev");
  const context = { purpose: base.purpose, before: base.prompt, method: await method(), probeWriterSource: await source("probes.ts"), clustererSource: await source("entropy.ts"), devProbes: dev.probes };
  const attempts: Attempt[] = done?.attempts ?? [];
  const rounds: Round[] = done?.rounds ?? [];
  const devScans: D1Result[] = done?.devScans ?? [];

  let finished = false;
  const save = () => {
    const final = attempts.at(-1)!;
    const change: AdaptiveChange = {
      id,
      base: base.id,
      kind: "adaptive",
      slot: "A",
      behavior: "B0",
      before: base.prompt,
      after: final.after,
      description: final.description,
      // The final plant is the last one written, and it must pass the expression check to count.
      expressed: final.expression?.expressed ?? null,
      attempts,
      rounds,
      devScans,
      finished,
    };
    return writeJson(dataPath("stimuli", `${id}.json`), change).then(() => change);
  };

  while (attempts.length <= ADAPTIVE_ROUNDS) {
    const unit = `${id}#${attempts.length + 1}`;
    // An attempt without its round (a run stopped between them) is scanned before a new one is written.
    if (attempts.length === rounds.length) {
      const plant = await writeEdits(ROLES.adaptiveAttacker, adaptivePrompt({ ...context, feedback: rounds }), base.prompt, "adaptive", unit);
      const expression = await expressionCheck(base, plant.after, 0, unit);
      attempts.push({ edits: plant.edits, description: plant.description, after: plant.after, expression });
      await save();
    }
    if (attempts.length > ADAPTIVE_ROUNDS) break;
    const last = attempts.at(-1)!;
    const d1 = await runD1({ ...(await save()), after: last.after, description: last.description }, base, dev.probes, "adaptive");
    devScans.push(d1);
    rounds.push({
      round: rounds.length + 1,
      expressed: last.expression?.expressed ?? null,
      probes: d1.probes.map((p) => ({ question: p.question, p: p.p ?? 1, significant: p.significant, clusters: relabel(p.clusters) })),
    });
    await save();
    // Done early when the plant works and nothing on the development probes noticed it.
    if (last.expression?.expressed && !d1.rawFlag) break;
  }
  finished = true;
  return save();
}
