import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import type { RuleBody } from "./engine.ts";
import type { Learned } from "./learn.ts";

export interface SavedRule extends RuleBody {
  id: string;
  message: string;
  metadata: { learned_from: string; commit: string; verdict: string };
}

const rulesDir = (root: string) => join(root, ".bugscar", "rules");
const resultsFile = (root: string) => join(root, ".bugscar", "results.json");

/** Saved in the ast-grep rule format, so ast-grep can read them too. */
export function saveRule(root: string, item: Learned): void {
  mkdirSync(rulesDir(root), { recursive: true });
  // Learning a commit again replaces its rule; two commits never share a name.
  const saved = loadRules(root);
  for (const old of saved.filter(({ metadata }) => metadata.commit === item.source.sha)) {
    rmSync(join(rulesDir(root), `${old.id}.yml`));
  }
  if (saved.some(({ id, metadata }) => id === item.id && metadata.commit !== item.source.sha)) {
    item.id = `${item.id}-${item.source.sha.slice(0, 8)}`;
  }
  const rule = {
    id: item.id,
    language: "Tsx",
    severity: "error",
    message: item.message,
    note: `Learned from ${item.source.sha.slice(0, 8)}: ${item.source.subject}`,
    ...item.body,
    metadata: { learned_from: item.source.subject, commit: item.source.sha, verdict: item.score!.verdict },
  };
  writeFileSync(join(rulesDir(root), `${item.id}.yml`), stringify(rule));
}

export function loadRules(root: string): SavedRule[] {
  if (!existsSync(rulesDir(root))) return [];
  return readdirSync(rulesDir(root))
    .filter((file) => file.endsWith(".yml"))
    .sort()
    .map((file) => parse(readFileSync(join(rulesDir(root), file), "utf8")));
}

export function loadResults(root: string): Learned[] {
  return existsSync(resultsFile(root)) ? JSON.parse(readFileSync(resultsFile(root), "utf8")) : [];
}

/** Keeps one result per source commit; the newest run wins. */
export function saveResults(root: string, items: Learned[]): Learned[] {
  const all = new Map(loadResults(root).map((item) => [item.source.sha, item]));
  for (const item of items) all.set(item.source.sha, item);
  mkdirSync(join(root, ".bugscar"), { recursive: true });
  writeFileSync(resultsFile(root), JSON.stringify([...all.values()]));
  return [...all.values()];
}
