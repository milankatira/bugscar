import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { eraseCasts, subtract } from "./engine.ts";
import type { Match } from "./engine.ts";
import type { Repo } from "./git.ts";
import { scanBatch } from "./pool.ts";
import type { SavedRule } from "./store.ts";

export interface Problem {
  rule: SavedRule;
  path: string;
  match: Match;
}

const BATCH = 20;

/** Findings that `base` does not already have, or all of them when it is null. No AI. */
export async function check(
  repo: Repo,
  rules: SavedRule[],
  base: string | null,
): Promise<{ files: number; problems: Problem[] }> {
  const sha = base === null ? null : repo.resolve(base);
  // Skips deleted files and links, which could point outside the repository.
  const files = (sha ? repo.changedSince(sha) : repo.files()).filter((path) =>
    lstatSync(join(repo.root, path), { throwIfNoEntry: false })?.isFile(),
  );
  const bodies = rules.map(({ rule, constraints }) => ({ rule, constraints }));
  const scanFiles = async (read: (path: string) => string) => {
    const batches = Array.from({ length: Math.ceil(files.length / BATCH) }, (_, i) => files.slice(i * BATCH, (i + 1) * BATCH));
    const scanned = await Promise.all(
      batches.map((batch) => scanBatch(bodies, batch.map((path) => [path, path, eraseCasts(path, read(path))]))),
    );
    return new Map(scanned.flat());
  };
  const now = await scanFiles((path) => readFileSync(join(repo.root, path), "utf8"));
  const before = sha ? await scanFiles((path) => repo.show(sha, path) ?? "") : null;
  const problems = files.flatMap((path) =>
    now.get(path)!.flatMap((found, i) =>
      subtract(found, before?.get(path)?.[i] ?? []).map((match) => ({ rule: rules[i]!, path, match })),
    ),
  );
  return { files: files.length, problems };
}
