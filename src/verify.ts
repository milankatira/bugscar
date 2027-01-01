import { eraseCasts, scan, subtract } from "./engine.ts";
import type { Match, RuleBody } from "./engine.ts";
import type { Repo } from "./git.ts";

export type Verification =
  | { ok: true; path: string; match: Match }
  | { ok: false; reason: string };

const touches = (match: Match, [from, to]: [number, number]) => match.start <= to && match.end >= from;

/**
 * The rule must flag the lines the fix changed, and stop flagging them once
 * the fix is in. Nothing here trusts the model.
 */
export function verify(repo: Repo, sha: string, body: RuleBody): Verification {
  const changes = repo.changes(sha).filter((change) => change.oldBlob && change.newBlob);
  const blobs = repo.blobs(changes.flatMap((c) => [c.oldBlob!, c.newBlob!]));
  let flagged = 0;
  let caught: { path: string; match: Match } | undefined;

  for (const { path, oldPath, oldBlob, newBlob } of changes) {
    let before: Match[];
    let after: Match[];
    try {
      before = scan(oldPath, eraseCasts(oldPath, blobs.get(oldBlob!) ?? ""), body);
      after = scan(path, eraseCasts(path, blobs.get(newBlob!) ?? ""), body);
    } catch (error) {
      return { ok: false, reason: `ast-grep rejected the rule: ${(error as Error).message}` };
    }
    flagged += before.length;
    const hunks = repo.hunks(sha, path);
    const still = after.find((match) => hunks.some((hunk) => touches(match, hunk.new)));
    if (still) {
      return {
        ok: false,
        reason: `it still flags the FIXED code at ${path}:${still.start}:\n${still.text.slice(0, 400)}`,
      };
    }
    const match = subtract(before, after).find((m) => hunks.some((hunk) => touches(m, hunk.old)));
    if (match) caught ??= { path, match };
  }

  if (caught) return { ok: true, ...caught };
  return {
    ok: false,
    reason: flagged
      ? `it flags ${flagged} place(s) in the buggy files, but not the lines the fix changed`
      : "it does not flag the BUGGY code at all",
  };
}
