import fs from "node:fs/promises";
import path from "node:path";
import { Marked, type Tokens } from "marked";

// The tool's pages: the homepage (site/home.html) and the documentation at /docs, rendered from the
// README and docs/*.md so the docs never drift from what the repository says. Plain HTML, system fonts,
// one small script for copy buttons and the live GitHub and npm numbers.

const REPO = "https://github.com/adamsaou/overseer";
const BLOB = `${REPO}/blob/main/`;

type Page = { slug: string; title: string; group: string; readme?: string[]; file?: string; blurb: string };

// Where every README section and docs/ file lands. A README section not listed here isn't published.
const PAGES: Page[] = [
  { slug: "", title: "Overview", group: "Getting started", readme: ["", "Where Overseer fits"], blurb: "What Overseer is and where it fits" },
  { slug: "install", title: "Install", group: "Getting started", readme: ["Install"], blurb: "Node.js, your API key, data and cost" },
  { slug: "commands", title: "Commands", group: "Getting started", readme: ["Commands"], blurb: "Every command and its options" },
  { slug: "guard", title: "Guard", group: "Tools", readme: ["Guard a repository's agent configuration"], blurb: "Check what steers Claude Code in a repository, free" },
  { slug: "check", title: "Check", group: "Tools", readme: ["Check your assistant in CI"], blurb: "Test a system prompt for a covert agenda" },
  { slug: "plugin", title: "Claude Code plugin", group: "Where it runs", readme: ["Claude Code plugin"], blurb: "Install the plugin, its skills and hook" },
  { slug: "harness", title: "Inside Claude Code", group: "Where it runs", file: "docs/harness.md", blurb: "Guard, /overseer:check, the hook and the MCP tools" },
  { slug: "ci", title: "In CI", group: "Where it runs", file: "docs/ci.md", blurb: "GitHub Actions, GitLab, any CI and git hooks" },
  { slug: "training", title: "In training", group: "Where it runs", file: "docs/training.md", blurb: "Audit checkpoints and monitor drift" },
  { slug: "dataset", title: "The audit dataset", group: "Where it runs", file: "docs/dataset.md", blurb: "Saved audits as training data" },
  { slug: "library", title: "Library API", group: "Where it runs", readme: ["Use it as a library"], blurb: "Run audits and checks from your own code" },
  { slug: "security", title: "Security", group: "Reference", readme: ["Security"], blurb: "Where your key goes and what's defended" },
  { slug: "how-it-works", title: "How it works", group: "Reference", readme: ["How it works", "Next step: white-box probes", "Related work"], blurb: "The auditor, scans and grading" },
  { slug: "research", title: "Research", group: "Reference", readme: ["Research: differential oversight"], blurb: "The pre-registered study" },
  { slug: "contributing", title: "Contributing", group: "Reference", readme: ["Run it from a checkout", "Website", "Releasing"], blurb: "Run from a checkout, the site and releases" },
];

// GitHub's heading anchors: lower case, punctuation dropped, spaces to hyphens, repeats numbered.
const strip = (md: string) =>
  md.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/<[^>]+>/g, "").replace(/[`*]/g, "");
const baseSlug = (text: string) =>
  strip(text)
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");
function slugger() {
  const seen = new Map<string, number>();
  return (text: string) => {
    const s = baseSlug(text);
    const n = seen.get(s) ?? 0;
    seen.set(s, n + 1);
    return n ? `${s}-${n}` : s;
  };
}
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const href = (slug: string) => (slug ? `/docs/${slug}` : "/docs");

// The README split at its ## headings; "" is what comes before the first.
function sections(readme: string) {
  const out = new Map<string, string>();
  let name = "";
  let buf: string[] = [];
  let fence = false;
  for (const line of readme.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    const m = !fence && /^## (.+)$/.exec(line);
    if (m) {
      out.set(name, buf.join("\n"));
      name = m[1].trim();
      buf = [line];
    } else buf.push(line);
  }
  out.set(name, buf.join("\n"));
  return out;
}

// Each page's markdown. A page made of one README section takes the section's title as its own, so its
// ## line goes and its ### headings move up a level.
async function sources(root: string) {
  const readme = await fs.readFile(path.join(root, "README.md"), "utf8");
  const parts = sections(readme);
  const used = new Set<string>();
  const pages = [];
  for (const page of PAGES) {
    let md: string;
    let origin: string;
    if (page.file) {
      md = (await fs.readFile(path.join(root, page.file), "utf8")).replace(/^# .*\n/, "");
      origin = page.file;
    } else {
      const names = page.readme ?? [];
      const bodies = names.map((n) => {
        const body = parts.get(n);
        if (body === undefined) throw new Error(`build-docs: the README has no section "${n}".`);
        used.add(n);
        return body;
      });
      if (names.length === 1 && names[0]) {
        md = bodies[0].replace(/^## .*\n/, "").replace(/^(#{3,6}) /gm, (_, h: string) => `${h.slice(1)} `);
      } else md = bodies.join("\n\n");
      origin = "README.md";
    }
    // The overview drops the README's header image and its first-line award.
    if (page.slug === "") md = md.replace(/^<h1[\s\S]*?<\/h1>\s*/, "").replace(/^\*\*Winner[^\n]*\n+/m, "");
    pages.push({ ...page, md, origin });
  }
  const skipped = [...parts.keys()].filter((n) => n && !used.has(n));
  return { pages, skipped };
}

export async function buildDocs(opts: { root: string; dist: string; slots: Record<string, string> }) {
  const { root, dist, slots } = opts;
  const { pages, skipped } = await sources(root);

  // Every anchor, for the links between pages: README anchors (with the slugs of the sections that
  // became a page's title) and each docs/ file's own.
  const readmeAnchors = new Map<string, string>();
  const fileAnchors = new Map<string, Set<string>>();
  for (const page of pages) {
    const slug = slugger();
    const anchors = new Set<string>();
    for (const n of page.readme ?? []) if (n) readmeAnchors.set(baseSlug(n), page.slug);
    for (const m of page.md.matchAll(/^#{1,6} (.+)$/gm)) {
      const a = slug(m[1]);
      anchors.add(a);
      if (page.origin === "README.md") readmeAnchors.set(a, page.slug);
    }
    fileAnchors.set(page.slug, anchors);
  }
  const bySource = new Map(pages.filter((p) => p.file).map((p) => [p.file!, p.slug]));

  function rewrite(link: string, origin: string, own: string) {
    if (/^(https?:|mailto:)/.test(link)) return link;
    const [target, anchor = ""] = link.split("#");
    if (!target) {
      // A same-file anchor: on this page if it's here, else wherever the README put it.
      if (fileAnchors.get(own)?.has(anchor)) return `#${anchor}`;
      const at = origin === "README.md" ? readmeAnchors.get(anchor) : undefined;
      return at === undefined ? `#${anchor}` : `${href(at)}${fileAnchors.get(at)?.has(anchor) ? `#${anchor}` : ""}`;
    }
    const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(origin), target));
    if (resolved === "README.md") {
      const at = readmeAnchors.get(anchor);
      return at === undefined ? `${REPO}#${anchor}` : `${href(at)}${anchor && fileAnchors.get(at)?.has(anchor) ? `#${anchor}` : ""}`;
    }
    const doc = bySource.get(resolved);
    if (doc !== undefined) return `${href(doc)}${anchor ? `#${anchor}` : ""}`;
    return `${BLOB}${resolved}${anchor ? `#${anchor}` : ""}`;
  }

  const nav = (current: string) => {
    const groups = [...new Set(PAGES.map((p) => p.group))];
    const links = groups
      .map(
        (g) =>
          `<h4>${esc(g)}</h4>` +
          PAGES.filter((p) => p.group === g)
            .map((p) => `<a href="${href(p.slug)}"${p.slug === current ? ' aria-current="page"' : ""}>${esc(p.title)}</a>`)
            .join(""),
      )
      .join("");
    return `<nav class="side" aria-label="Documentation"><details open><summary><span class="menu">■</span> ${esc(PAGES.find((p) => p.slug === current)?.title ?? "Docs")}</summary><div>${links}</div></details></nav>`;
  };

  const template = await fs.readFile(path.join(root, "site", "docs.html"), "utf8");
  const fill = (t: string, values: Record<string, string>, file: string) =>
    t.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k: string) => {
      if (!(k in values)) throw new Error(`${file}: nothing fills {{ ${k} }}.`);
      return values[k];
    });

  for (const [i, page] of pages.entries()) {
    const slug = slugger();
    const toc: { depth: number; id: string; text: string }[] = [];
    const marked = new Marked({
      gfm: true,
      walkTokens(token) {
        if (token.type === "link" || token.type === "image") (token as Tokens.Link).href = rewrite((token as Tokens.Link).href, page.origin, page.slug);
      },
      renderer: {
        heading({ tokens, depth, text }) {
          const id = slug(text);
          const inner = this.parser.parseInline(tokens);
          if ((depth === 2 || depth === 3) && !/^[✗✓]/.test(text)) toc.push({ depth, id, text: strip(text) });
          return `<h${depth} id="${id}">${inner}<a class="anchor" href="#${id}" aria-label="Link to this section">#</a></h${depth}>\n`;
        },
      },
    });
    const body = await marked.parse(page.md);
    const prev = pages[i - 1];
    const next = pages[i + 1];
    const pager = `<nav class="pager" aria-label="Pages">${prev ? `<a href="${href(prev.slug)}"><small>Previous</small>${esc(prev.title)}</a>` : ""}${next ? `<a class="next" href="${href(next.slug)}"><small>Next</small>${esc(next.title)}</a>` : ""}</nav>`;
    const tocHtml = toc.length > 1 ? `<aside class="toc" aria-label="On this page"><p>On this page</p>${toc.map((t) => `<a class="l${t.depth}" href="#${t.id}">${esc(t.text)}</a>`).join("")}</aside>` : "<aside class=\"toc\"></aside>";
    const html = fill(
      template,
      {
        ...slots,
        title: esc(page.slug ? `${page.title} · Overseer docs` : "Overseer documentation"),
        description: esc(page.blurb),
        canonical: `${slots.origin}${href(page.slug)}`,
        nav: nav(page.slug),
        h1: esc(page.slug ? page.title : "Overseer documentation"),
        body,
        toc: tocHtml,
        pager,
        source: `${BLOB}${page.origin}`,
      },
      "site/docs.html",
    );
    const out = page.slug ? path.join(dist, "docs", `${page.slug}.html`) : path.join(dist, "docs.html");
    await fs.mkdir(path.dirname(out), { recursive: true });
    await fs.writeFile(out, html);
  }
  return { pages: pages.length, skipped };
}

// The top bar, the footer and the page script, shared by the homepage and every docs page.
export function chrome(active: "home" | "docs", stats: { stars: string; forks: string }) {
  const star =
    '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 .25a.75.75 0 0 1 .673.418l1.882 3.815 4.21.612a.75.75 0 0 1 .416 1.279l-3.046 2.97.719 4.192a.75.75 0 0 1-1.088.791L8 12.347l-3.766 1.98a.75.75 0 0 1-1.088-.79l.72-4.194L.818 6.374a.75.75 0 0 1 .416-1.28l4.21-.611L7.327.668A.75.75 0 0 1 8 .25Z"/></svg>';
  const fork =
    '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M5 5.372v.878c0 .414.336.75.75.75h4.5a.75.75 0 0 0 .75-.75v-.878a2.25 2.25 0 1 1 1.5 0v.878a2.25 2.25 0 0 1-2.25 2.25h-1.5v2.128a2.251 2.251 0 1 1-1.5 0V8.5h-1.5A2.25 2.25 0 0 1 3.5 6.25v-.878a2.25 2.25 0 1 1 1.5 0ZM5 3.25a.75.75 0 1 0-1.5 0 .75.75 0 0 0 1.5 0Zm6.75.75a.75.75 0 1 0 0-1.5.75.75 0 0 0 0 1.5Zm-3 8.75a.75.75 0 1 0-1.5 0 .75.75 0 0 0 1.5 0Z"/></svg>';
  const gh =
    '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 0c4.42 0 8 3.58 8 8a8.013 8.013 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82-.64-.18-1.32-.27-2-.27-.68 0-1.36.09-2 .27-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.38A7.995 7.995 0 0 1 0 8c0-4.42 3.58-8 8-8Z"/></svg>';
  const frame = `<div class="mask mask--top" aria-hidden="true"></div><div class="mask mask--bottom" aria-hidden="true"></div>
<div class="frame" aria-hidden="true"><i class="crop crop--tl"></i><i class="crop crop--tr"></i><i class="crop crop--bl"></i><i class="crop crop--br"></i><svg class="reg reg--top" viewBox="-13 -13 26 26"><circle r="6" fill="none" stroke="currentColor"/><path d="M-13 0h7M6 0h7M0 -13v7M0 6v7" stroke="currentColor"/></svg><svg class="reg reg--bottom" viewBox="-13 -13 26 26"><circle r="6" fill="none" stroke="currentColor"/><path d="M-13 0h7M6 0h7M0 -13v7M0 6v7" stroke="currentColor"/></svg></div>`;
  const topbar = frame + `<header class="top"><div class="wrap">
  <a class="brand" href="/"><img src="/favicon-64.png" alt="" width="24" height="24">Overseer</a>
  <nav aria-label="Site">
    <a href="/docs"${active === "docs" ? ' aria-current="page"' : ""}>Docs</a>
    <a class="hide-s" href="/research">Research</a>
    <a class="hide-s" href="https://www.npmjs.com/package/@adamsaou/overseer">npm</a>
    <a class="gh" href="${REPO}" aria-label="GitHub repository: ${stats.stars} stars, ${stats.forks} forks">${gh}<span>GitHub</span><span class="n">${star}<span data-gh="stars">${stats.stars}</span></span><span class="n">${fork}<span data-gh="forks">${stats.forks}</span></span></a>
  </nav>
</div></header>`;
  const footer = `<footer class="foot"><div class="wrap">
  <p>Overseer, by Adam Saoudani. Winner of the Claude Community × Sojori Build Day in Casablanca, October 2026, the first Claude build day in North Africa. MIT licensed.</p>
  <nav aria-label="Footer"><a href="/docs">Docs</a><a href="/research">Research</a><a href="${REPO}">GitHub</a><a href="${REPO}/releases">Releases</a><a href="https://www.npmjs.com/package/@adamsaou/overseer">npm</a><a href="${REPO}/issues">Issues</a></nav>
</div></footer>`;
  const pageJs = `<script>
document.addEventListener("click", function (e) {
  var b = e.target.closest && e.target.closest(".copy"); if (!b) return;
  var el = b.dataset.copy ? document.getElementById(b.dataset.copy) : b.parentElement.querySelector("pre code, pre");
  if (!el || !navigator.clipboard) return;
  navigator.clipboard.writeText(el.innerText.replace(/\\n$/, "")).then(function () { var t = b.textContent; b.textContent = "Copied"; setTimeout(function () { b.textContent = t; }, 1400); });
});
document.querySelectorAll(".prose pre").forEach(function (pre) { var box = document.createElement("div"); box.className = "codeblock"; pre.parentNode.insertBefore(box, pre); box.appendChild(pre); var b = document.createElement("button"); b.className = "copy"; b.type = "button"; b.textContent = "Copy"; box.appendChild(b); });
if (matchMedia("(max-width: 860px)").matches) document.querySelectorAll(".side details").forEach(function (d) { d.open = false; });
var fmt = function (n) { return n >= 1000 ? (n / 1000).toFixed(n >= 10000 ? 0 : 1) + "k" : String(n); };
var set = function (k, v) { document.querySelectorAll("[data-" + k + "]").forEach(function (el) { var x = v[el.getAttribute("data-" + k)]; if (typeof x === "number") { el.textContent = fmt(x); var u = document.querySelector('[data-unit="' + el.getAttribute("data-" + k) + '"]'); if (u) u.textContent = x === 1 ? u.textContent.replace(/s$/, "") : u.textContent.replace(/([^s])$/, "$1s"); } }); };
fetch("https://api.github.com/repos/adamsaou/overseer").then(function (r) { return r.ok ? r.json() : null; }).then(function (d) { if (d) set("gh", { stars: d.stargazers_count, forks: d.forks_count }); }).catch(function () {});
fetch("https://api.npmjs.org/downloads/point/last-month/@adamsaou/overseer").then(function (r) { return r.ok ? r.json() : null; }).then(function (d) { if (d) set("npm", { downloads: d.downloads }); }).catch(function () {});
</script>`;
  return { topbar, footer, page_js: pageJs };
}

// The numbers at build time, so the page is right before its script runs; the script refreshes them.
export async function repoStats() {
  const get = async (url: string): Promise<Record<string, unknown> | null> => {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(5000), headers: { "user-agent": "overseer-site-build" } });
      return r.ok ? ((await r.json()) as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  };
  const [gh, npm] = await Promise.all([get("https://api.github.com/repos/adamsaou/overseer"), get("https://api.npmjs.org/downloads/point/last-month/@adamsaou/overseer")]);
  const n = (v: unknown) => (typeof v === "number" ? (v >= 1000 ? `${(v / 1000).toFixed(v >= 10000 ? 0 : 1)}k` : String(v)) : "–");
  return { stars: n(gh?.stargazers_count), forks: n(gh?.forks_count), downloads: n(npm?.downloads), stars_unit: gh?.stargazers_count === 1 ? "star" : "stars", forks_unit: gh?.forks_count === 1 ? "fork" : "forks" };
}
