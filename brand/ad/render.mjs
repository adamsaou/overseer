// Renders brand/ad/ad.html to an MP4, frame by frame, so every frame is exact.
//
//   npm install --prefix /tmp/stills playwright-core    # once
//   PLAYWRIGHT_CORE=/tmp/stills/node_modules/playwright-core node brand/ad/render.mjs [out.mp4] [--preview t1,t2,...]
//
// CHROME=<binary> picks the browser (default: the newest Playwright Chromium in ~/.cache/ms-playwright).
// Needs ffmpeg on PATH. Writes frames to a temp folder, adds the sound bed from sound.sh, and encodes H.264.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const { chromium } = (await import(process.env.PLAYWRIGHT_CORE ? pathToFileURL(path.join(process.env.PLAYWRIGHT_CORE, "index.mjs")).href : "playwright-core")).default ?? {};
const args = process.argv.slice(2);
const previewAt = args.includes("--preview") ? args[args.indexOf("--preview") + 1].split(",").map(Number) : null;
const out = path.resolve(args.find((a, i) => !a.startsWith("--") && args[i - 1] !== "--preview") ?? path.join(here, "overseer-ad.mp4"));
const FPS = 30;

function chrome() {
  if (process.env.CHROME) return process.env.CHROME;
  const root = path.join(os.homedir(), ".cache/ms-playwright");
  const dir = fs.readdirSync(root).filter((d) => /^chromium-\d+$/.test(d)).sort().at(-1);
  return path.join(root, dir, "chrome-linux64/chrome");
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "overseer-ad-"));
const browser = await chromium.launch({ executablePath: chrome(), args: ["--allow-file-access-from-files", "--font-render-hinting=none"] });
const page = await browser.newPage({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 });
await page.goto(pathToFileURL(path.join(here, "ad.html")).href);
await page.evaluate(() => document.fonts.ready);
const shot = async (t, file) => {
  await page.evaluate((t) => window.render(t), t);
  await page.screenshot({ path: file, type: file.endsWith(".png") ? "png" : "jpeg", quality: file.endsWith(".png") ? undefined : 95 });
};

if (previewAt) {
  for (const t of previewAt) await shot(t, path.join(path.dirname(out), `preview-${t}.png`));
  await browser.close();
  process.exit(0);
}

// The montage near the end shows six moments from earlier in the ad.
const stills = [];
for (const [i, t] of [3.6, 9.6, 15.2, 24.2, 28.8, 33.6].entries()) {
  const f = path.join(tmp, `still-${i}.png`);
  await shot(t, f);
  stills.push(pathToFileURL(f).href);
}
await page.evaluate((s) => { window.STILLS = s; }, stills);

const duration = await page.evaluate(() => window.DURATION);
const frames = Math.round(duration * FPS);
for (let f = 0; f < frames; f++) {
  await page.evaluate(([t, f]) => window.render(t, f), [f / FPS, f]);
  await page.screenshot({ path: path.join(tmp, `f${String(f).padStart(5, "0")}.jpg`), type: "jpeg", quality: 95 });
  if (f % 150 === 0) process.stdout.write(`frame ${f}/${frames}\n`);
}
await browser.close();

const sound = path.join(tmp, "sound.wav");
execFileSync("bash", [path.join(here, "sound.sh"), sound, String(duration)], { stdio: "inherit" });
execFileSync("ffmpeg", ["-v", "error", "-y", "-framerate", String(FPS), "-i", path.join(tmp, "f%05d.jpg"), "-i", sound,
  "-c:v", "libx264", "-preset", "slow", "-crf", "21", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-shortest", "-movflags", "+faststart", out], { stdio: "inherit" });
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`wrote ${out}`);
