import { eraseCasts, subtract } from "./engine.ts";
import type { Match, RuleBody } from "./engine.ts";
import type { Commit, Repo } from "./git.ts";
import { scanBatch } from "./pool.ts";

export type Outcome = "fixed" | "changed" | "open";

/** One finding, from the commit that added it to the commit that removed it. */
export interface Finding {
  path: string;
  line: number;
  text: string;
  /** null when it is older than the replayed history. */
  added: Commit | null;
  removed: Commit | null;
  outcome: Outcome;
}

export interface Backtest {
  commits: number;
  from: number;
  to: number;
  findings: Finding[];
}

export type History = ReturnType<Repo["history"]>;

/** Commits whose title says they fix behavior, not types, docs or tooling. */
export function isBugFix(subject: string): boolean {
  return (
    /^(hot)?fix\b|^bug\b|\bfix(es|ed)?\b/i.test(subject) &&
    !/\b(typos?|lint|docs?|format|types?|ci|tests?|deps|build|comments?|jsdoc|biome|eslint)\b/i.test(subject)
  );
}

/**
 * Replays the branch commit by commit and records when each finding appeared
 * and how it went away.
 */
export async function backtest(repo: Repo, rule: RuleBody, history: History = repo.history()): Promise<Backtest> {
  return replay(history, await scanHistory(rule, loadVersions(repo, history)));
}

export type Versions = [sha: string, path: string, source: string][];

/** Every source file version in the history, once each and ready to scan. */
export function loadVersions(repo: Repo, history: History): Versions {
  const paths = new Map<string, string>();
  for (const { changes } of history) {
    for (const { path, oldPath, oldBlob, newBlob } of changes) {
      if (newBlob) paths.set(newBlob, path);
      if (oldBlob && !paths.has(oldBlob)) paths.set(oldBlob, oldPath);
    }
  }
  return [...repo.blobs(paths.keys())].map(([sha, source]) => [sha, paths.get(sha)!, eraseCasts(paths.get(sha)!, source)]);
}

/** The files as they were after the last commit of `history`. */
export function snapshot(history: History, versions: Versions): Versions {
  const tree = new Map<string, string>();
  for (const { changes } of history) {
    for (const { path, oldPath, newBlob } of changes) {
      if (oldPath !== path) tree.delete(oldPath);
      if (newBlob) tree.set(path, newBlob);
      else tree.delete(path);
    }
  }
  const sources = new Map(versions.map(([sha, , source]) => [sha, source]));
  return [...tree].flatMap(([path, sha]) => (sources.has(sha) ? [[sha, path, sources.get(sha)!]] : []));
}

/** Small bug fixes that touch source code, newest first. */
export function pickFixes(history: History, limit: number): Commit[] {
  return history
    .filter(({ commit, changes }) => isBugFix(commit.subject) && changes.length <= 2 && changes.some((c) => c.oldBlob && c.newBlob))
    .map(({ commit }) => commit)
    .reverse()
    .slice(0, limit);
}

/** The slow half of a backtest: matches for every file version, by blob. */
export async function scanHistory(rule: RuleBody, versions: Versions): Promise<Map<string, Match[]>> {
  const batches: Versions[] = [];
  for (let i = 0; i < versions.length; i += 250) batches.push(versions.slice(i, i + 250));
  const found = (await Promise.all(batches.map((batch) => scanBatch([rule], batch)))).flat();
  return new Map(found.map(([sha, [matches]]) => [sha, matches!]));
}

export function replay(history: History, matches: Map<string, Match[]>): Backtest {
  const span = {
    commits: history.length,
    from: history[0]?.commit.time ?? 0,
    to: history.at(-1)?.commit.time ?? 0,
  };
  const live = new Map<string, { finding: Finding; match: Match }[]>();
  const findings: Finding[] = [];
  const open = (path: string, match: Match, added: Commit | null) => {
    const finding: Finding = { path, line: match.start, text: match.text, added, removed: null, outcome: "open" };
    findings.push(finding);
    return { finding, match };
  };

  for (const { commit, changes } of history) {
    const next = new Map<string, { finding: Finding; match: Match }[]>();
    for (const { path, oldPath, oldBlob, newBlob } of changes) {
      const now = newBlob ? (matches.get(newBlob) ?? []) : [];
      const old =
        live.get(oldPath) ??
        (oldBlob ? (matches.get(oldBlob) ?? []).map((m) => open(oldPath, m, null)) : []);
      const gone = new Set(subtract(old.map((o) => o.match), now));
      const fresh = subtract(now, old.map((o) => o.match));
      const kept: typeof old = [];
      const rest = now.filter((m) => !fresh.includes(m));

      for (const item of old) {
        let match: Match | undefined;
        if (gone.has(item.match)) {
          // Edited but still flagged: the same finding with new text.
          match = fresh.shift();
        } else {
          match = rest.splice(rest.findIndex((m) => m.key === item.match.key), 1)[0];
        }
        if (match) {
          Object.assign(item.finding, { path, line: match.start, text: match.text });
          kept.push({ finding: item.finding, match });
        } else {
          item.finding.removed = commit;
          item.finding.outcome = newBlob && changes.length <= MAX_FIX_FILES && isBugFix(commit.subject) ? "fixed" : "changed";
        }
      }
      for (const match of fresh) kept.push(open(path, match, commit));
      if (oldPath !== path) next.set(oldPath, next.get(oldPath) ?? []);
      next.set(path, kept);
    }
    for (const [path, items] of next) live.set(path, items);
  }
  return { ...span, findings };
}

export type Verdict = "proven" | "unproven" | "noisy";

export interface Score {
  verdict: Verdict;
  /** Other small fixes confirmed to be the same kind of bug. */
  otherFixes: Commit[];
  /** The subset that landed after the rule's own fix, which tuning never saw. */
  laterFixes: Commit[];
  /** Commits this rule would have stopped. */
  blocked: number;
  /** Findings in today's code: real bugs or false alarms, a person must look. */
  open: Finding[];
  /** How long the original bug was in the code. */
  livedDays: number | null;
}

/** Larger fixes often remove a finding by accident, so they count for nothing. */
const MAX_FIX_FILES = 3;
export const MAX_OPEN = 5;
export const MAX_BLOCK_RATE = 0.01;

/**
 * Small bug fixes that removed a finding. A fix can also remove a finding by
 * accident, so these count as evidence only after someone confirms them.
 */
export function candidates(result: Backtest, source: Commit): Commit[] {
  const found = new Map<string, Commit>();
  for (const { outcome, removed } of result.findings) {
    if (outcome === "fixed" && removed!.sha !== source.sha) found.set(removed!.sha, removed!);
  }
  return [...found.values()];
}

export function score(result: Backtest, source: Commit, confirmed: ReadonlySet<string> = new Set()): Score {
  const blocked = new Set<string>();
  const open: Finding[] = [];
  let livedDays: number | null = null;
  for (const finding of result.findings) {
    if (finding.added) blocked.add(finding.added.sha);
    if (finding.outcome === "open") open.push(finding);
    if (finding.removed?.sha === source.sha) {
      if (finding.added) {
        livedDays = Math.max(livedDays ?? 0, Math.round((source.time - finding.added.time) / 86400));
      }
    }
  }
  const otherFixes = candidates(result, source).filter(({ sha }) => confirmed.has(sha));
  const noisy = open.length > MAX_OPEN || blocked.size > Math.max(3, result.commits * MAX_BLOCK_RATE);
  return {
    verdict: noisy ? "noisy" : otherFixes.length ? "proven" : "unproven",
    otherFixes,
    laterFixes: otherFixes.filter((commit) => commit.time > source.time),
    blocked: blocked.size,
    open,
    livedDays,
  };
}
