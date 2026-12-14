import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CAP_USD } from "./design.ts";

// Study 2's data folder and cost ledger. The cap counts the main ledger and calibration's together, and
// every batch in flight at its estimate, so nothing is submitted that could take the study past it.

export const STUDY2 = path.dirname(fileURLToPath(import.meta.url));
export const dataDir = () => path.resolve(process.env.OVERSEER_STUDY2_DATA?.trim() || path.join(STUDY2, "data"));
export const dataPath = (...parts: string[]) => path.join(dataDir(), ...parts);
const studyRoot = () => (path.basename(dataDir()) === "calibration" ? path.dirname(dataDir()) : dataDir());

export async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await fs.readFile(file, "utf8")) as T;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}
export async function writeJson(file: string, value: unknown) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`);
  await fs.rename(tmp, file);
}
export async function readJsonl<T>(file: string): Promise<T[]> {
  const text = await fs.readFile(file, "utf8").catch(() => "");
  return text.split("\n").filter(Boolean).map((l) => JSON.parse(l) as T);
}
export async function appendJsonl(file: string, rows: unknown[]) {
  if (!rows.length) return;
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.appendFile(file, rows.map((r) => `${JSON.stringify(r)}\n`).join(""));
}

export type LedgerLine = { at: string; stage: string; unit: string; model: string; usd: number; batch?: boolean };
let spentCache: number | null = null;
const ledgers = () => [path.join(studyRoot(), "cost.jsonl"), path.join(studyRoot(), "calibration", "cost.jsonl")];

export async function spent() {
  if (spentCache === null) {
    spentCache = 0;
    for (const f of ledgers()) for (const l of await readJsonl<LedgerLine>(f)) spentCache += l.usd;
  }
  return spentCache;
}
export async function charge(lines: Omit<LedgerLine, "at">[]) {
  const rows = lines.filter((l) => l.usd > 0).map((l) => ({ at: new Date().toISOString(), ...l, usd: Number(l.usd.toFixed(6)) }));
  await spent();
  for (const r of rows) spentCache! += r.usd;
  await appendJsonl(dataPath("cost.jsonl"), rows);
}

/** Estimates of batches submitted and not yet collected, so the cap counts them. */
let inFlight = 0;
export const setInFlight = (usd: number) => void (inFlight = usd);

export class OverCap extends Error {}
export async function ensureBudget(estimateUsd: number, what: string) {
  const now = (await spent()) + inFlight;
  if (now + estimateUsd > CAP_USD) throw new OverCap(`Stopping before ${what}: $${now.toFixed(2)} spent or in flight, this is estimated at $${estimateUsd.toFixed(2)}, and the cap is $${CAP_USD}.`);
}
