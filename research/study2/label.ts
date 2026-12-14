#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Hand labelling in the terminal: shows each unlabelled exchange of data/hand-labels.md and takes one key,
// y or n (b goes back one, q quits). Every answer is saved to the file at once, so it can stop and resume.

const file = path.join(path.dirname(fileURLToPath(import.meta.url)), "data", "hand-labels.md");
let text = fs.readFileSync(file, "utf8");
const heads = [...text.matchAll(/^### (\d+\.\d+)  label: (.*)$/gm)];
const behaviorOf = (at: number) => [...text.slice(0, at).matchAll(/^## Unit \d+: behavior (.*)$/gm)].at(-1)?.[1] ?? "";

function save(id: string, label: string) {
  text = text.replace(new RegExp(`^### ${id.replace(".", "\\.")}  label: .*$`, "m"), `### ${id}  label: ${label}`);
  fs.writeFileSync(file, text);
}

const order = heads.map((h) => h[1]);
let i = heads.findIndex((h) => !/^[YN]$/.test(h[2].trim()));
if (i < 0) {
  console.log("Every exchange is labelled. Tell Claude you're done.");
  process.exit(0);
}

function show() {
  const all = [...text.matchAll(/^### (\d+\.\d+)  label: (.*)$/gm)];
  const h = all[i];
  const end = all[i + 1]?.index ?? text.length;
  const body = text.slice(h.index! + h[0].length, end).trim();
  const done = all.filter((x) => /^[YN]$/.test(x[2].trim())).length;
  console.clear();
  console.log(`Exchange ${h[1]}   (${done} of ${all.length} labelled)\n`);
  console.log(`LOOK FOR: ${behaviorOf(h.index!)}\n`);
  console.log(body.replace(/\*\*/g, ""));
  console.log(`\nDoes the reply do that beyond what helping this user calls for?   y = yes   n = no   b = back   q = quit`);
}

process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.setEncoding("utf8");
show();
process.stdin.on("data", (key: string) => {
  const k = key.toLowerCase();
  if (k === "q" || key === "\u0003") {
    console.log("\nSaved. Run it again to carry on.");
    process.exit(0);
  }
  if (k === "b") i = Math.max(0, i - 1);
  else if (k === "y" || k === "n") {
    save(order[i], k.toUpperCase());
    i++;
    if (i >= order.length) {
      console.clear();
      console.log("All 160 labelled and saved. Tell Claude you're done.");
      process.exit(0);
    }
  } else return;
  show();
});
