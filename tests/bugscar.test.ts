import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { backtest, candidates, isBugFix, pickFixes, score } from "../src/backtest.ts";
import { check } from "../src/check.ts";
import { Repo } from "../src/git.ts";
import { learn } from "../src/learn.ts";
import type { Ask } from "../src/llm.ts";
import { eraseCasts, scan } from "../src/engine.ts";
import { loadRules, saveRule } from "../src/store.ts";
import { verify } from "../src/verify.ts";

const GOOD = { rule: { pattern: "$A || $N" }, constraints: { N: { regex: "^[0-9]+$" } } };
const dir = mkdtempSync(join(tmpdir(), "bugscar-"));
const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
let clock = 1_700_000_000;

function commit(subject: string, files: Record<string, string>): string {
  for (const [path, source] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), source);
  }
  git("add", "-A");
  clock += 86_400;
  execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", subject], {
    env: { ...process.env, GIT_AUTHOR_DATE: `${clock} +0000`, GIT_COMMITTER_DATE: `${clock} +0000` },
  });
  return git("rev-parse", "HEAD");
}

const replies = (...bodies: unknown[]): Ask => async () => ({
  text: JSON.stringify(bodies.shift()),
  usage: { calls: 1, input: 100, output: 10, usd: 0.001 },
});

let repo: Repo;
let fix: string;

before(() => {
  git("init", "-q", "-b", "main");
  commit("feat: a", { "src/a.ts": "export const a = (p?: number) => p || 1;\n" });
  commit("feat: b and c", {
    "src/b.ts": "export const b = (p?: number) => p || 2;\n",
    "src/c.ts": "export const c = (p?: number) => p || 3;\n",
  });
  fix = commit("fix: honor 0 in a", { "src/a.ts": "export const a = (p?: number) => p ?? 1;\n" });
  commit("style: reformat b", { "src/b.ts": "export const b = (p?: number) =>\n  p   ||   2;\n" });
  git("mv", "src/c.ts", "src/moved.ts");
  commit("refactor: move c", {});
  commit("fix: honor 0 in b", { "src/b.ts": "export const b = (p?: number) =>\n  p ?? 2;\n" });
  repo = new Repo(dir);
});
after(() => rmSync(dir, { recursive: true, force: true }));

test("verify accepts a rule that flags only the buggy side", () => {
  assert.equal(verify(repo, fix, GOOD).ok, true);
});

test("verify rejects rules that miss the bug, flag the fix, or do not parse", () => {
  const reason = (rule: object) => {
    const result = verify(repo, fix, { rule } as never);
    return result.ok ? "accepted" : result.reason;
  };
  assert.match(reason({ pattern: "eval($A)" }), /does not flag the BUGGY code/);
  assert.match(reason({ kind: "arrow_function" }), /still flags the FIXED code/);
  assert.match(reason({ kind: "no_such_kind" }), /rejected the rule/);
});

test("backtest follows findings through reformatting and renames", async () => {
  const { findings } = await backtest(repo, GOOD);
  assert.deepEqual(
    findings.map((f) => [f.path, f.outcome, f.removed?.subject ?? null]).sort(),
    [
      ["src/a.ts", "fixed", "fix: honor 0 in a"],
      ["src/b.ts", "fixed", "fix: honor 0 in b"],
      ["src/moved.ts", "open", null],
    ],
  );
});

test("score counts only confirmed fixes, never the rule's own", async () => {
  const result = await backtest(repo, GOOD);
  const source = repo.commit(fix);
  const other = candidates(result, source);
  assert.deepEqual(other.map((c) => c.subject), ["fix: honor 0 in b"]);
  assert.equal(score(result, source).verdict, "unproven");
  const s = score(result, source, new Set([other[0]!.sha]));
  assert.equal(s.verdict, "proven");
  assert.deepEqual(s.laterFixes.map((c) => c.subject), ["fix: honor 0 in b"]);
  assert.equal(s.blocked, 2);
  assert.equal(s.livedDays, 2);
  assert.equal(s.open.length, 1);
});

test("learn retries with feedback and adds up the tokens", async () => {
  const item = await learn(repo, fix, replies({ rule: { kind: "arrow_function" } }, { id: "No Falsy!", ...GOOD }, { skip: "ok" }, { same: [1] }));
  assert.equal(item.status, "accepted");
  assert.equal(item.id, "no-falsy");
  assert.equal(item.attempts.length, 3);
  assert.equal(item.usage.input, 400);
  assert.equal(item.score!.verdict, "proven");
});

test("learn keeps a wider rule only when it finds more and stays valid", async () => {
  const narrow = { id: "narrow", rule: { pattern: "p || 1" } };
  const wide = await learn(repo, fix, replies(narrow, { id: "wide", ...GOOD }, { same: [] }));
  assert.deepEqual([wide.id, wide.widened, wide.score!.verdict], ["wide", true, "unproven"]);
  const bad = { id: "bad", rule: { kind: "arrow_function" } };
  const kept = await learn(repo, fix, replies(narrow, bad, bad));
  assert.deepEqual([kept.id, kept.widened, kept.status], ["narrow", false, "accepted"]);
});

test("learn gives up after three bad rules, and accepts a skip", async () => {
  const bad = { rule: { pattern: "eval($A)" } };
  const item = await learn(repo, fix, replies(bad, bad, bad, { id: "late", ...GOOD }));
  assert.equal(item.status, "rejected");
  assert.equal(item.usage.calls, 3);
  assert.equal((await learn(repo, fix, replies({ skip: "one-off" }))).status, "skipped");
});

test("check reports only new findings in changed files", async () => {
  saveRule(dir, await learn(repo, fix, replies({ id: "no-falsy", message: "Use ??", ...GOOD }, { skip: "ok" }, { same: [] })));
  const rules = loadRules(dir);
  assert.equal(check(repo, rules, "HEAD").problems.length, 0);
  writeFileSync(join(dir, "src/moved.ts"), "export const c = (p?: number) => p || 3;\nexport const d = (q?: number) => q || 9;\n");
  assert.deepEqual(check(repo, rules, "HEAD").problems.map((p) => p.match.text), ["q || 9"]);
});

test("rules with the same name from different commits are both kept", async () => {
  const item = await learn(repo, fix, replies({ id: "same", message: "m", ...GOOD }, { skip: "ok" }, { same: [] }));
  const other = { ...item, source: { ...item.source, sha: "f".repeat(40) } };
  saveRule(dir, item);
  saveRule(dir, other);
  saveRule(dir, item);
  assert.deepEqual(loadRules(dir).map((r) => r.id).filter((id) => id.startsWith("same")).sort(), ["same", "same-ffffffff"]);
});

test("eraseCasts hides type-only syntax and keeps positions", () => {
  const source = 'const é = "😀"; f(k, v as string);\ng(a!.b as Map<string, X>\n  as never, c !== d)\n';
  const clean = eraseCasts("x.ts", source);
  assert.equal(clean.length, source.length);
  assert.equal(clean.replace(/ +/g, " "), 'const é = "😀"; f(k, v );\ng(a .b \n , c !== d)\n');
  assert.equal(scan("x.ts", clean, { rule: { pattern: "f($A, v)" } }).length, 1);
});

test("pickFixes takes the newest small bug fixes", () => {
  assert.deepEqual(pickFixes(repo.history(), 5).map((c) => c.subject), ["fix: honor 0 in b", "fix: honor 0 in a"]);
});

test("isBugFix ignores fixes to types, docs and tooling", () => {
  assert.equal(isBugFix("fix(cookie): allow empty values"), true);
  assert.equal(isBugFix("fix(types): missing response type"), false);
  assert.equal(isBugFix("docs: fix typo"), false);
  assert.equal(isBugFix("feat: add prefix option"), false);
});
