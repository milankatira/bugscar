import { readFileSync } from "node:fs";
import { join } from "node:path";
import { eraseCasts, scan, subtract } from "./engine.ts";
import type { Match } from "./engine.ts";
import type { Repo } from "./git.ts";
import type { SavedRule } from "./store.ts";

export interface Problem {
  rule: SavedRule;
  path: string;
  match: Match;
}

/** Findings in the working tree that `base` does not already have. No AI. */
export function check(repo: Repo, rules: SavedRule[], base: string): { files: number; problems: Problem[] } {
  const sha = repo.resolve(base);
  const files = repo.changedSince(sha);
  const problems = files.flatMap((path) => {
    const now = eraseCasts(path, readFileSync(join(repo.root, path), "utf8"));
    const before = eraseCasts(path, repo.show(sha, path) ?? "");
    return rules.flatMap((rule) =>
      subtract(scan(path, now, rule), scan(path, before, rule)).map((match) => ({ rule, path, match })),
    );
  });
  return { files: files.length, problems };
}
