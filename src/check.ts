import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { eraseCasts, scanAll, subtract } from "./engine.ts";
import type { Match } from "./engine.ts";
import type { Repo } from "./git.ts";
import type { SavedRule } from "./store.ts";

export interface Problem {
  rule: SavedRule;
  path: string;
  match: Match;
}

/** Findings that `base` does not already have, or all of them when it is null. No AI. */
export function check(repo: Repo, rules: SavedRule[], base: string | null): { files: number; problems: Problem[] } {
  const sha = base === null ? null : repo.resolve(base);
  // Skips deleted files and links, which could point outside the repository.
  const files = (sha ? repo.changedSince(sha) : repo.files()).filter((path) =>
    lstatSync(join(repo.root, path), { throwIfNoEntry: false })?.isFile(),
  );
  const problems = files.flatMap((path) => {
    const now = eraseCasts(path, readFileSync(join(repo.root, path), "utf8"));
    const before = eraseCasts(path, (sha && repo.show(sha, path)) || "");
    const old = scanAll(path, before, rules);
    return scanAll(path, now, rules).flatMap((found, i) =>
      subtract(found, old[i]!).map((match) => ({ rule: rules[i]!, path, match })),
    );
  });
  return { files: files.length, problems };
}
