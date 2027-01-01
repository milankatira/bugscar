import { execFileSync } from "node:child_process";

export interface Commit {
  sha: string;
  time: number;
  subject: string;
}

export interface FileChange {
  oldPath: string;
  path: string;
  /** null when the file did not exist on that side. */
  oldBlob: string | null;
  newBlob: string | null;
}

/** Lines touched by a diff, 1-based and inclusive. */
export interface Hunk {
  old: [number, number];
  new: [number, number];
}

// Source files only: a rule learned from product code says little about tests.
const SOURCE = [
  ...["ts", "tsx", "js", "jsx"].map((ext) => `:(glob)**/*.${ext}`),
  ...["*.d.ts", "*.test.*", "*.spec.*", "*.min.js", "*.config.*"].map((name) => `:(exclude,glob)**/${name}`),
  ...[
    "test", "tests", "__tests__", "test-utils", "runtime-tests", "runtime_tests", "e2e", "examples", "example",
    "benchmarks", "docs", "scripts", "dist", "build", "deno_dist", "node_modules", "vendor",
  ].map((dir) => `:(exclude,glob)**/${dir}/**`),
];

export class Repo {
  readonly root: string;

  constructor(dir: string) {
    this.root = execFileSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
    }).trim();
  }

  private git(args: string[], input?: string): Buffer {
    return execFileSync("git", ["-C", this.root, "-c", "core.quotepath=off", ...args], {
      input,
      maxBuffer: 2 ** 31 - 1,
      stdio: ["pipe", "pipe", "pipe"],
    });
  }

  resolve(ref: string): string {
    return this.git(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`])
      .toString()
      .trim();
  }

  commit(sha: string): Commit {
    return parseCommit(this.git(["log", "-1", `--format=${FORMAT}`, sha]).toString().slice(1));
  }

  diff(sha: string, context: number): string {
    return this.git(["show", "--first-parent", "-m", "--format=", `-U${context}`, sha, "--", ...SOURCE]).toString();
  }

  changes(sha: string): FileChange[] {
    return parseChanges(
      this.git(["show", "--first-parent", "-m", "-M", "--raw", "--no-abbrev", "--format=", sha, "--", ...SOURCE]).toString(),
    );
  }

  /** Files that differ between a ref and the working tree, plus new files. */
  changedSince(ref: string): string[] {
    const changed = this.git(["diff", "--name-only", "--diff-filter=d", ref, "--", ...SOURCE]);
    const added = this.git(["ls-files", "--others", "--exclude-standard", "--", ...SOURCE]);
    return [...new Set(`${changed}\n${added}`.split("\n").filter(Boolean))];
  }

  /** Every source file in the working tree that git does not ignore. */
  files(): string[] {
    const list = this.git(["ls-files", "--cached", "--others", "--exclude-standard", "--", ...SOURCE]).toString();
    return [...new Set(list.split("\n").filter(Boolean))];
  }

  show(ref: string, path: string): string | null {
    try {
      return this.git(["show", `${ref}:${path}`]).toString();
    } catch {
      return null;
    }
  }

  hunks(sha: string, path: string): Hunk[] {
    const diff = this.git(["show", "--first-parent", "-m", "-M", "--format=", "-U0", sha, "--", path]).toString();
    return [...diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)].map((m) => ({
      old: range(m[1]!, m[2]),
      new: range(m[3]!, m[4]),
    }));
  }

  /** Mainline history, oldest first: what each merge or commit did to the branch. */
  history(until = "HEAD"): { commit: Commit; changes: FileChange[] }[] {
    const log = this.git([
      "log", "--reverse", "--first-parent", "-m", "-M", "--raw", "--no-abbrev",
      `--format=${FORMAT}`, until, "--", ...SOURCE,
    ]).toString();
    return log.split("\0").slice(1).map((entry) => {
      const end = entry.indexOf("\x01");
      return { commit: parseCommit(entry), changes: parseChanges(entry.slice(end + 1)) };
    });
  }

  blobs(shas: Iterable<string>): Map<string, string> {
    const wanted = [...new Set(shas)];
    const out = new Map<string, string>();
    if (!wanted.length) return out;
    const data = this.git(["cat-file", "--batch"], `${wanted.join("\n")}\n`);
    let at = 0;
    for (const sha of wanted) {
      const eol = data.indexOf(10, at);
      const size = Number(data.toString("latin1", at, eol).split(" ")[2]);
      if (Number.isNaN(size)) {
        at = eol + 1; // "<sha> missing", for example in a partial clone
        continue;
      }
      out.set(sha, data.toString("utf8", eol + 1, eol + 1 + size));
      at = eol + 1 + size + 1;
    }
    return out;
  }
}

const FORMAT = "%x00%H%x09%ct%x09%P%x09%s%x09%b%x01";

function parseCommit(entry: string): Commit {
  const [sha = "", time = "0", parents = "", subject = "", body = ""] = entry
    .slice(0, entry.indexOf("\x01"))
    .split("\t");
  // "Merge pull request #12" hides the real title in the first body line.
  const title = parents.includes(" ") && body.trim() ? body.trim().split("\n")[0]! : subject;
  return { sha, time: Number(time), subject: title };
}

function parseChanges(raw: string): FileChange[] {
  const blob = (sha: string) => (/^0+$/.test(sha) ? null : sha);
  return raw.split("\n").flatMap((line) => {
    const m = /^:\d+ (\d+) (\w+) (\w+) \w+\t([^\t]+)(?:\t(.+))?$/.exec(line);
    if (!m || m[1] === "120000" || m[1] === "160000") return [];
    return [{ oldPath: m[4]!, path: m[5] ?? m[4]!, oldBlob: blob(m[2]!), newBlob: blob(m[3]!) }];
  });
}

/** A pure insertion has length 0; widen it to the two lines around the gap. */
function range(start: string, length = "1"): [number, number] {
  const from = Number(start);
  const count = Number(length);
  return count === 0 ? [from, from + 1] : [from, from + count - 1];
}
