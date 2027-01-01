import { execFileSync } from "node:child_process";
import { basename } from "node:path";
import { stringify } from "yaml";
import type { Finding } from "./backtest.ts";
import type { Commit } from "./git.ts";
import type { Learned } from "./learn.ts";

const DAY = 86400;
const esc = (text: unknown) =>
  String(text).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const date = (time: number) =>
  new Date(time * 1000).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const plural = (n: number, word: string) => `${n.toLocaleString("en-US")} ${word}${n === 1 ? "" : "s"}`;

/** https URL of a GitHub remote, or "" when commits cannot be linked. */
function githubUrl(root: string): string {
  try {
    const remote = execFileSync("git", ["-C", root, "remote", "get-url", "origin"], { encoding: "utf8" }).trim();
    const m = /github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(remote);
    return m ? `https://github.com/${m[1]}` : "";
  } catch {
    return "";
  }
}

/** Findings that a confirmed later fix removed, and how early the rule saw them. */
function earlyCatches(item: Learned): { finding: Finding; fix: Commit; days: number }[] {
  const later = new Set(item.score?.laterFixes.map(({ sha }) => sha));
  return (item.backtest?.findings ?? [])
    .filter(({ removed }) => removed && later.has(removed.sha))
    .map((finding) => {
      const seen = Math.max(item.source.time, finding.added?.time ?? 0);
      return { finding, fix: finding.removed!, days: Math.floor((finding.removed!.time - seen) / DAY) };
    });
}

const LABEL: Record<string, string> = {
  proven: "Proven", unproven: "Not proven yet", noisy: "Too noisy", rejected: "Rejected", skipped: "Skipped",
};
const statusOf = (item: Learned) => (item.status === "accepted" ? item.score!.verdict : item.status);

function timeline(items: Learned[]): string {
  const from = Math.min(...items.map((i) => i.backtest!.from));
  const to = Math.max(...items.map((i) => i.backtest!.to));
  const [left, width, row, top] = [300, 660, 34, 30];
  const x = (time: number) => (left + ((time - from) / (to - from || 1)) * width).toFixed(1);
  const height = top + items.length * row + 6;
  const years: string[] = [];
  for (let y = new Date(from * 1000).getUTCFullYear() + 1; Date.UTC(y, 0) / 1000 <= to; y++) {
    const at = x(Date.UTC(y, 0) / 1000);
    years.push(`<line class="grid" x1="${at}" x2="${at}" y1="${top - 8}" y2="${height}"/><text class="year" x="${at}" y="14" text-anchor="middle">${y}</text>`);
  }
  const rows = items.map((item, i) => {
    const y = top + i * row + row / 2;
    const confirmed = new Set(item.score!.otherFixes.map(({ sha }) => sha));
    const line = (f: Finding, cls: string, end: number, label: string) =>
      `<line class="${cls}" x1="${x(f.added?.time ?? from)}" x2="${x(end)}" y1="${y}" y2="${y}"><title>${esc(label)}</title></line>`;
    const bars = item.backtest!.findings.flatMap((f) => {
      if (f.removed?.sha === item.source.sha) return [line(f, "own", f.removed.time, `Original bug in ${f.path}`)];
      if (f.removed && confirmed.has(f.removed.sha)) {
        return [line(f, "hit", f.removed.time, `Same kind of bug in ${f.path}`),
          `<circle class="hit" cx="${x(f.removed.time)}" cy="${y}" r="5"><title>${esc(`${date(f.removed.time)}: ${f.removed.subject}`)}</title></circle>`];
      }
      return f.outcome === "open" ? [`<circle class="open" cx="${x(f.added?.time ?? from)}" cy="${y}" r="4"><title>${esc(`Needs a look: ${f.path}:${f.line}`)}</title></circle>`] : [];
    });
    const name = item.id.length > 40 ? `${item.id.slice(0, 39)}…` : item.id;
    return `<a href="#${esc(item.source.sha)}"><text class="name" x="0" y="${y + 4}">${esc(name)}</text></a>
      <line class="track" x1="${left}" x2="${left + width}" y1="${y}" y2="${y}"/>${bars.join("")}
      <path class="learned" d="M${x(item.source.time)} ${y - 9}v18"><title>${esc(`Learned ${date(item.source.time)}: ${item.source.subject}`)}</title></path>`;
  });
  return `<div class="scroll"><svg viewBox="0 0 ${left + width + 10} ${height}" role="img" aria-label="When each rule's findings appeared and were fixed">${years.join("")}${rows.join("")}</svg></div>
  <ul class="legend"><li><i class="k own"></i>Original bug in the code</li><li><i class="k learned"></i>Day the rule was learned</li><li><i class="k hit"></i>Same kind of bug, until it was fixed</li><li><i class="k open"></i>In today's code, needs a look</li></ul>`;
}

const diffHtml = (diff: string) =>
  diff.split("\n").filter((l) => !/^(diff|index|---|\+\+\+)/.test(l))
    .map((l) => `<span class="${l[0] === "+" ? "add" : l[0] === "-" ? "del" : l[0] === "@" ? "at" : ""}">${esc(l) || " "}</span>`).join("");

function details(item: Learned, url: string): string {
  const commit = (c: Commit) =>
    url ? `<a href="${url}/commit/${c.sha}">${esc(c.subject)}</a>` : esc(c.subject);
  const status = statusOf(item);
  const s = item.score;
  const early = new Map(earlyCatches(item).map((e) => [e.fix.sha, e.days]));
  const facts = s && [
    s.livedDays === null ? "" : `The original bug was in the code for at least ${plural(s.livedDays, "day")}.`,
    `It would have stopped ${plural(s.blocked, "commit")} out of ${item.backtest!.commits.toLocaleString("en-US")}.`,
  ].filter(Boolean).join(" ");
  return `<details id="${esc(item.source.sha)}"><summary><span class="tag ${status}">${LABEL[status]}</span><span class="what"><b>${esc(item.id)}</b><span>${esc(item.pattern || item.reason.split("\n")[0])}</span></span></summary>
  <div class="body">
    <p>Learned from ${commit(item.source)}, ${date(item.source.time)}. ${facts ?? ""}</p>
    ${s?.otherFixes.length ? `<h3>Same kind of bug, fixed separately</h3><ul>${s.otherFixes.map((c) => `<li>${commit(c)}, ${date(c.time)}${early.has(c.sha) ? `. <b>${early.get(c.sha) ? `The rule would have flagged it ${plural(early.get(c.sha)!, "day")} earlier.` : "Fixed the same day the rule was learned."}</b>` : ". This was before the rule's own fix."}</li>`).join("")}</ul>` : ""}
    ${s?.open.length ? `<h3>In today's code, needs a look</h3><ul>${s.open.map((f) => `<li><code>${esc(`${f.path}:${f.line}`)}</code> <code>${esc(f.text.replace(/\s+/g, " ").slice(0, 90))}</code></li>`).join("")}</ul>` : ""}
    <div class="two"><div><h3>The fix</h3><pre>${diffHtml(item.diff)}</pre></div>${item.body ? `<div><h3>The rule</h3><pre>${esc(stringify(item.body))}</pre></div>` : ""}</div>
    <h3>What the AI tried</h3><ol>${item.attempts.map((a) => `<li>${esc(a.slice(0, 400))}</li>`).join("")}</ol>
    <p class="muted">${plural(item.usage.calls, "AI call")}, ${plural(item.usage.input + item.usage.output, "token")}</p>
  </div></details>`;
}

const CSS = `
:root{color-scheme:light dark;--page:#faf8f3;--card:#fffefb;--line:#e6e0d4;--text:#2b2722;--muted:#6f675c;--green:#2f7a55;--green-bg:#e3f0e8;--amber:#a35f14;--amber-bg:#f8ecd9;--red:#a83c32;--red-bg:#f9e6e2;--own:#b9ae9c}
@media(prefers-color-scheme:dark){:root{--page:#1f1d1a;--card:#282522;--line:#3d3933;--text:#ece7de;--muted:#aba295;--green:#7cc7a0;--green-bg:#233a2e;--amber:#e0a863;--amber-bg:#3d2f1c;--red:#eb9a8f;--red-bg:#43292a;--own:#756c5f}}
*{box-sizing:border-box}body{margin:0;background:var(--page);color:var(--text);font:16px/1.6 ui-sans-serif,system-ui,sans-serif}
main{max-width:1040px;margin:0 auto;padding:56px 24px 80px}h1,h2{font-family:ui-serif,Georgia,serif;font-weight:500;line-height:1.2;text-wrap:balance}
h1{font-size:clamp(30px,5vw,44px);margin:0 0 16px;max-width:22ch}h2{font-size:26px;margin:56px 0 8px}h3{font-size:14px;margin:22px 0 6px}
p{max-width:68ch;margin:0 0 12px}.muted{color:var(--muted)}a{color:inherit;text-underline-offset:3px}a:focus-visible,summary:focus-visible{outline:2px solid var(--green);outline-offset:3px}
.lead{font-size:18px}.story{border-left:3px solid var(--green);padding:2px 0 2px 20px;margin:28px 0}.story p{margin:0 0 4px}
dl{display:flex;flex-wrap:wrap;gap:12px 44px;margin:28px 0 0}dt{color:var(--muted);font-size:14px}dd{margin:0;font-size:20px;font-variant-numeric:tabular-nums}
.scroll{overflow-x:auto;margin-top:20px}svg{min-width:760px;width:100%;display:block}svg text{font-size:12px;fill:var(--muted)}svg .name{fill:var(--text)}svg a:hover .name{text-decoration:underline}
.grid,.track{stroke:var(--line)}line.own{stroke:var(--own);stroke-width:6}line.hit{stroke:var(--green);stroke-width:3}circle.hit{fill:var(--green)}circle.open{fill:var(--page);stroke:var(--amber);stroke-width:2}.learned{stroke:var(--text);stroke-width:2}
.legend{display:flex;flex-wrap:wrap;gap:6px 24px;list-style:none;padding:0;margin:14px 0 0;font-size:14px;color:var(--muted)}.legend li{display:flex;align-items:center;gap:8px}.k{display:inline-block}.k.own{width:20px;height:6px;background:var(--own)}.k.learned{width:2px;height:14px;background:var(--text)}.k.hit{width:10px;height:10px;border-radius:50%;background:var(--green)}.k.open{width:10px;height:10px;border-radius:50%;border:2px solid var(--amber)}
details{border-top:1px solid var(--line)}details:last-of-type{border-bottom:1px solid var(--line)}summary{display:flex;gap:16px;align-items:baseline;padding:14px 4px;cursor:pointer;list-style:none}summary::-webkit-details-marker{display:none}summary:hover b{text-decoration:underline;text-underline-offset:3px}
.what{min-width:0}.what b{display:block;font-weight:600;overflow-wrap:anywhere}.what span{color:var(--muted);font-size:15px}.tag{flex:0 0 112px;text-align:center;font-size:13px;border-radius:6px;padding:2px 6px;background:var(--line)}.tag.proven{background:var(--green-bg);color:var(--green)}.tag.noisy,.tag.rejected{background:var(--red-bg);color:var(--red)}
.body{padding:4px 4px 28px}.body ul,.body ol{margin:0;padding-left:20px}.body li{overflow-wrap:anywhere;margin-bottom:4px}.two{display:grid;gap:0 20px}.two>div{min-width:0}@media(min-width:820px){.two{grid-template-columns:1fr 1fr}.body{padding-left:132px}}
pre{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:12px;margin:0;overflow:auto;max-height:340px;font:12.5px/1.55 ui-monospace,Menlo,monospace}pre span{display:block}code{font:13px ui-monospace,Menlo,monospace}.add{background:var(--green-bg)}.del{background:var(--red-bg)}.at{color:var(--muted)}`;

export function render(root: string, all: Learned[]): string {
  const rank = ["proven", "unproven", "noisy", "rejected", "skipped"];
  const items = [...all].sort((a, b) => rank.indexOf(statusOf(a)) - rank.indexOf(statusOf(b)) || a.source.time - b.source.time);
  const tested = items.filter((i) => i.backtest);
  const proven = items.filter((i) => statusOf(i) === "proven");
  const url = githubUrl(root);
  const name = url.split("/").slice(-2).join("/") || basename(root);
  const best = proven.flatMap((item) => earlyCatches(item).map((e) => ({ item, ...e }))).sort((a, b) => b.days - a.days)[0];
  const tokens = items.reduce((n, i) => n + i.usage.input + i.usage.output, 0);
  const usd = items.reduce((n, i) => n + i.usage.usd, 0);
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Bugscar report: ${esc(name)}</title><style>${CSS}</style><main>
<h1>${plural(items.length, "fixed bug")}, ${plural(proven.length, "proven rule")}</h1>
<p class="lead">Bugscar turned past bug fixes in ${url ? `<a href="${url}">${esc(name)}</a>` : esc(name)} into code checks, then replayed the project's history to see which ones are worth keeping.</p>
${best && best.days > 0 ? `<div class="story"><p class="lead">A rule learned on ${date(best.item.source.time)} would have flagged another bug <b>${plural(best.days, "day")}</b> before it was fixed.</p><p class="muted"><a href="${url ? `${url}/commit/${best.fix.sha}` : `#${best.item.source.sha}`}">${esc(best.fix.subject)}</a>, ${date(best.fix.time)}</p></div>` : ""}
<dl><div><dt>Commits replayed</dt><dd>${(tested[0]?.backtest!.commits ?? 0).toLocaleString("en-US")}</dd></div><div><dt>Tokens to learn all rules</dt><dd>${tokens.toLocaleString("en-US")}</dd></div><div><dt>List-price cost</dt><dd>$${usd.toFixed(2)}</dd></div><div><dt>Tokens per check in CI</dt><dd>0</dd></div></dl>
${tested.length ? `<h2>What history says</h2><p class="muted">Each rule was tuned only on history before its black mark. Everything after the mark is a fair test.</p>${timeline(tested)}` : ""}
<h2>Rules</h2><p class="muted">Every accepted rule flags the original bug and stays quiet on its fix. “Proven” also needs a separate fix of the same kind of bug.</p>
${items.map((i) => details(i, url)).join("")}
<h2>How far to trust this</h2>
<p>Whether two fixes are the same kind of bug is judged by AI, so open the links and check. Findings in today's code can be false alarms. For public projects, the AI may also have seen later fixes during training, which would flatter these results.</p>
</main><script>const open=()=>{const d=document.getElementById(location.hash.slice(1));if(d)d.open=true};addEventListener("hashchange",open);open()</script></html>`;
}
