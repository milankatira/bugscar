import { candidates, loadVersions, MAX_OPEN, replay, scanHistory, score, snapshot } from "./backtest.ts";
import type { Backtest, History, Score, Versions } from "./backtest.ts";
import { scan } from "./engine.ts";
import type { RuleBody } from "./engine.ts";
import type { Commit, Repo } from "./git.ts";
import type { Ask, Usage } from "./llm.ts";
import { verify } from "./verify.ts";

const MAX_ATTEMPTS = 3;
const MAX_WIDEN = 2;
const MAX_DIFF = 12_000;

const SYSTEM = `You turn one bug fix into one ast-grep rule that flags the same KIND of bug elsewhere in the codebase.
Reply with JSON only:
{"pattern":"<the bug class in one plain sentence>","id":"kebab-case-id","message":"<what is wrong and how to fix it>","rule":{...},"constraints":{...},"scout":{...}}
"scout" is a second, deliberately loose ast-grep rule (one or two patterns or kinds, no guards) that finds code doing the same kind of operation, correct or not. It is used to show you real code later.
If no syntax pattern can describe this bug (business logic, one-off typo, wrong constant), reply {"skip":"<why>"}.

The rule must match the buggy code and not match the fixed code. Aim for the bug class, not this one line: do not hard-code local variable names, but do keep the API names or value shapes that make it a bug. Match the smallest node that shows the bug.

Type casts ("x as T", "x satisfies T", "x!") are blanked out before matching, so never write them in patterns.

ast-grep rule reference (TypeScript, tree-sitter kinds):
- "pattern": code with $A (one node), $$$A (many nodes). It must parse as complete code. Use {"context":"...","selector":"kind"} for fragments.
- "kind", "regex" (Rust regex on the node text, no lookaround or backreferences)
- "has" / "inside" / "precedes" / "follows": a nested rule. Add "stopBy":"end" to search past direct neighbours.
- "all", "any": lists. "not": a rule.
- "constraints": {"A":{"regex":"..."}} limits $A. Keys have no $, and only single-node variables work.`;

const WIDEN = `This rule passed: it flags the bug and not the fix, and history shows no false alarms. It is probably too narrow.
The project code listed above does similar things. Decide which snippets contain the same mistake and which are correct, then let that guide the rule.
Write a broader rule for the same bug class: the same mistake through sibling APIs, other syntax (operators, loops, methods, missing optional parts) or other variable shapes. It must still match the smallest node, skip correct code, and not match the fixed code. If it cannot be broader without flagging correct code, reply {"skip":"<why>"}.`;

const JUDGE = `You check evidence. Given one bug class and a list of other bug-fix commits, decide for each commit whether the bug it FIXES is an instance of that class. A commit that only rewrote or removed similar code while fixing something else does not count. Be strict.
Reply with JSON only: {"same":[<numbers of the commits that count>]}`;

export interface Learned {
  source: Commit;
  status: "accepted" | "rejected" | "skipped";
  reason: string;
  id: string;
  pattern: string;
  message: string;
  body: RuleBody | null;
  caught: { path: string; line: number; text: string } | null;
  attempts: string[];
  /** True when a broader second version replaced the first one that passed. */
  widened: boolean;
  usage: Usage;
  score: Score | null;
  backtest: Backtest | null;
  diff: string;
}

interface Draft {
  id: string;
  pattern: string;
  message: string;
  body: RuleBody;
}

interface Tested extends Draft {
  caught: NonNullable<Learned["caught"]>;
  /** Findings up to the day of the fix. */
  known: number;
  full: Backtest;
}

const MAX_SNIPPETS = 14;

/** Real code near the bug class, from the day of the fix. */
function scoutCode(rule: unknown, files: Versions): string {
  if (!rule || typeof rule !== "object") return "";
  const seen = new Set<string>();
  const snippets: string[] = [];
  for (const [, path, source] of files) {
    for (const match of scan(path, source, { rule } as RuleBody)) {
      if (seen.has(match.key)) continue;
      seen.add(match.key);
      const from = Math.max(0, match.start - 3);
      const text = source.split("\n").slice(from, Math.min(match.end + 1, from + 8)).map((l) => l.trimEnd().slice(0, 140)).join("\n");
      snippets.push(`${path}:${match.start}\n${text}`);
    }
  }
  // Spread the sample over the whole project instead of taking the first files.
  const step = Math.max(1, snippets.length / MAX_SNIPPETS);
  return Array.from({ length: Math.min(snippets.length, MAX_SNIPPETS) }, (_, i) => snippets[Math.floor(i * step)]).join("\n\n");
}

const json = (text: string) => JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));

function parseDraft(text: string, fallbackId: string): Draft | { skip: string } {
  const reply = json(text);
  if (reply.skip) return { skip: String(reply.skip) };
  if (!reply.rule || typeof reply.rule !== "object") throw new Error('missing "rule"');
  return {
    id: String(reply.id ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || fallbackId,
    pattern: String(reply.pattern ?? ""),
    message: String(reply.message ?? ""),
    body: { rule: reply.rule, ...(reply.constraints && { constraints: reply.constraints }) },
  };
}

export async function learn(
  repo: Repo,
  ref: string,
  ask: Ask,
  history: History = repo.history(),
  versions: Versions = loadVersions(repo, history),
): Promise<Learned> {
  const source = repo.commit(repo.resolve(ref));
  const shortId = source.sha.slice(0, 8);
  const diff = repo.diff(source.sha, 8);
  const result: Learned = {
    source, status: "rejected", reason: "", id: shortId, pattern: "", message: "",
    body: null, caught: null, attempts: [], widened: false,
    usage: { calls: 0, input: 0, output: 0, usd: 0 },
    score: null, backtest: null, diff: repo.diff(source.sha, 2).slice(0, 6000),
  };
  const skip = (reason: string): Learned => ({ ...result, status: "skipped", reason });
  if (!diff.trim()) return skip("The commit changes no JavaScript or TypeScript source.");
  if (diff.length > MAX_DIFF) return skip("The diff is too large to hold one clear bug.");

  // Feedback may only use what was known when the fix landed. The rest of the
  // history stays unseen, so it can grade the rule honestly.
  const index = history.findIndex(({ commit }) => commit.sha === source.sha);
  if (index < 0) return skip("The commit is not on this branch's mainline.");
  const past = history.slice(0, index + 1);
  const files = snapshot(past, versions);

  const call = async (system: string, prompt: string): Promise<string> => {
    const reply = await ask(system, prompt);
    for (const key of ["calls", "input", "output", "usd"] as const) result.usage[key] += reply.usage[key];
    return reply.text;
  };

  /** Runs both gates. Returns the problem as text when a draft fails. */
  const tryDraft = async (draft: Draft): Promise<Tested | string> => {
    const check = verify(repo, source.sha, draft.body);
    if (!check.ok) return check.reason;
    // The tree on the day of the fix is a fraction of the history, so reject loud rules here.
    const loud = files.flatMap(([, path, text]) => scan(path, text, draft.body).map((m) => `${path}: ${m.text.slice(0, 200)}`));
    if (loud.length > MAX_OPEN) {
      return `it is too noisy: it also flags ${loud.length} other places in the code at that time. Examples:\n${loud.slice(0, 4).join("\n")}`;
    }
    const matches = await scanHistory(draft.body, versions);
    const before = replay(past, matches);
    const known = score(before, source);
    if (known.verdict === "noisy") {
      const examples = known.open.slice(0, 4).map((f) => `${f.path}: ${f.text.slice(0, 200)}`).join("\n");
      return `it is too noisy: it also flags ${known.open.length} other place(s) in the code at that time and would have blocked ${known.blocked} commits. Examples:\n${examples}`;
    }
    return {
      ...draft,
      caught: { path: check.path, line: check.match.start, text: check.match.text },
      known: before.findings.length,
      full: replay(history, matches),
    };
  };

  const prompt = `Commit: ${source.subject}\n\n${diff}`;
  let best: Tested | undefined;
  let scout: unknown;
  let feedback = "";
  for (let attempt = 1; attempt <= MAX_ATTEMPTS && !best; attempt++) {
    const text = await call(SYSTEM, prompt + feedback);
    let problem: string;
    try {
      const draft = parseDraft(text, shortId);
      scout = json(text).scout ?? scout;
      if ("skip" in draft) return skip(draft.skip);
      Object.assign(result, draft);
      const tested = await tryDraft(draft);
      if (typeof tested !== "string") {
        best = tested;
        result.attempts.push("Passed");
        break;
      }
      problem = tested;
    } catch (error) {
      problem = `the reply could not be used: ${(error as Error).message}`;
    }
    result.attempts.push(problem);
    result.reason = problem;
    feedback = `\n\nYour previous reply:\n${text.slice(0, 3000)}\n\nIt was rejected because ${problem}\nReturn a corrected rule, or skip.`;
  }
  if (!best) return result;

  // A rule that only finds its own bug is of little use, so try wider versions
  // and keep one only if it finds more and stays quiet.
  let nearby = "";
  try {
    nearby = scoutCode(scout, files);
  } catch {
    result.attempts.push("The scout rule was invalid, so no project code was shown.");
  }
  const { id, pattern, message, body } = best;
  const widen = `${prompt}\n\nProject code:\n${nearby || "(none found)"}\n\nCurrent rule:\n${JSON.stringify({ id, pattern, message, ...body })}\n\n${WIDEN}`;
  feedback = "";
  for (let attempt = 1; attempt <= MAX_WIDEN && !result.widened; attempt++) {
    const text = await call(SYSTEM, widen + feedback);
    let problem: string;
    try {
      const draft = parseDraft(text, shortId);
      if ("skip" in draft) {
        result.attempts.push(`Not widened: ${draft.skip}`);
        break;
      }
      const wider = await tryDraft(draft);
      if (typeof wider !== "string" && wider.known > best.known) {
        best = wider;
        result.widened = true;
        result.attempts.push("Wider version passed");
        break;
      }
      problem = typeof wider === "string" ? wider : "it found nothing more than the current rule in past history";
    } catch (error) {
      problem = `the reply could not be used: ${(error as Error).message}`;
    }
    result.attempts.push(`Wider version rejected: ${problem}`);
    feedback = `\n\nYour previous wider rule:\n${text.slice(0, 3000)}\n\nIt was rejected because ${problem}\nReturn a corrected wider rule, or skip.`;
  }

  const evidence = candidates(best.full, source).slice(-6);
  const confirmed = new Set<string>();
  if (evidence.length) {
    const list = evidence.map(({ sha, subject }, i) => `#${i + 1} ${subject}\n${repo.diff(sha, 1).slice(0, 1500)}`);
    try {
      const same: unknown = json(await call(JUDGE, `Bug class: ${best.pattern}\n\n${list.join("\n\n")}`)).same;
      if (Array.isArray(same)) for (const n of same) if (evidence[n - 1]) confirmed.add(evidence[n - 1]!.sha);
    } catch {
      result.attempts.push("The evidence check failed, so no other fix is counted.");
    }
  }

  const graded = score(best.full, source, confirmed);
  const { known: _, full, ...rule } = best;
  return {
    ...result, ...rule, backtest: full, score: graded,
    status: graded.verdict === "noisy" ? "rejected" : "accepted",
    reason: graded.verdict === "noisy" ? "Too noisy on the history it had not seen." : "",
  };
}
