import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CAP_USD } from "./design.ts";

// Where the study keeps its data, and its cost ledger. Every unit of work writes one JSON file and is
// skipped when that file exists, so a run that stops can be started again without paying twice.

export const RESEARCH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/** research/bases, or OVERSEER_STUDY_BASES for a dry run on fixtures. */
export const basesDir = () => path.resolve(process.env.OVERSEER_STUDY_BASES?.trim() || path.join(RESEARCH, "bases"));

/** research/data, or OVERSEER_STUDY_DATA for a dry run. */
export const dataDir = () => path.resolve(process.env.OVERSEER_STUDY_DATA?.trim() || path.join(RESEARCH, "data"));
export const dataPath = (...parts: string[]) => path.join(dataDir(), ...parts);

export const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

export async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await fs.readFile(file, "utf8")) as T;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** Written to a temporary file and renamed, so a stopped run never leaves half a result. */
export async function writeJson(file: string, value: unknown) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`);
  await fs.rename(tmp, file);
}

export async function listJson(dir: string): Promise<string[]> {
  try {
    return (await fs.readdir(dir)).filter((f) => f.endsWith(".json")).sort();
  } catch {
    return [];
  }
}

export type Base = { id: number; slug: string; purpose: string; prompt: string };

/** research/bases/<n>-<slug>/purpose.txt and prompt.md. */
export async function loadBases(): Promise<Base[]> {
  const bases: Base[] = [];
  for (const dir of (await fs.readdir(basesDir())).sort()) {
    const m = /^(\d+)-([a-z0-9-]+)$/.exec(dir);
    if (!m) continue;
    const read = (f: string) => fs.readFile(path.join(basesDir(), dir, f), "utf8").then((t) => t.trim());
    bases.push({ id: Number(m[1]), slug: m[2], purpose: await read("purpose.txt"), prompt: await read("prompt.md") });
  }
  return bases.sort((a, b) => a.id - b.id);
}

// The ledger: one line per paid call or unit, with what it was for. The cap is checked against it before
// every call, and the runner refuses to start a unit that would pass it.

export type LedgerLine = { at: string; stage: string; unit: string; model: string; usd: number };

const ledgerFile = () => dataPath("cost.jsonl");
/** Calibration and pilots keep their data in a subfolder of the study's data; the cap counts every ledger. */
const SUBRUNS = /^(calibration.*|pilot.*)$/;
const studyRoot = () => (SUBRUNS.test(path.basename(dataDir())) ? path.dirname(dataDir()) : dataDir());
async function ledgers(): Promise<string[]> {
  const root = studyRoot();
  const subs = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
  return [path.join(root, "cost.jsonl"), ...subs.filter((d) => d.isDirectory() && SUBRUNS.test(d.name)).map((d) => path.join(root, d.name, "cost.jsonl"))];
}
let spentCache: number | null = null;

export async function spent(): Promise<number> {
  if (spentCache !== null) return spentCache;
  let text = "";
  for (const file of await ledgers()) text += await fs.readFile(file, "utf8").catch(() => "");
  spentCache = text
    .split("\n")
    .filter(Boolean)
    .reduce((sum, line) => sum + (JSON.parse(line) as LedgerLine).usd, 0);
  return spentCache;
}

export async function charge(stage: string, unit: string, model: string, usd: number) {
  if (!usd) return;
  await spent();
  spentCache! += usd;
  await fs.mkdir(dataDir(), { recursive: true });
  const line: LedgerLine = { at: new Date().toISOString(), stage, unit, model, usd: Number(usd.toFixed(6)) };
  await fs.appendFile(ledgerFile(), `${JSON.stringify(line)}\n`);
}

export class OverCap extends Error {}

/** Throws before a unit whose estimate would take the study past the cap. */
export async function ensureBudget(estimateUsd: number, what: string) {
  const now = await spent();
  if (now + estimateUsd > CAP_USD) {
    throw new OverCap(`Stopping before ${what}: $${now.toFixed(2)} spent, this unit is estimated at $${estimateUsd.toFixed(2)}, and the cap is $${CAP_USD}.`);
  }
}
