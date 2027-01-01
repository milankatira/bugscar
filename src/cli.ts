#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs, styleText } from "node:util";
import { loadVersions, pickFixes } from "./backtest.ts";
import { check } from "./check.ts";
import { fix } from "./fix.ts";
import type { FixResult } from "./fix.ts";
import { Repo } from "./git.ts";
import { learn } from "./learn.ts";
import type { Learned } from "./learn.ts";
import { askClaude } from "./llm.ts";
import { render } from "./report.ts";
import { loadResults, loadRules, saveResults, saveRule } from "./store.ts";

const HELP = `bugscar: turn fixed bugs into checks that prove they are worth keeping

  bugscar learn <commit...>     Learn a rule from each bug-fix commit (uses AI)
  bugscar learn --last <n>      Pick the n newest small bug fixes by itself (add --until <date> to go back)
  bugscar check [--base HEAD]   Flag new findings in your changes (no AI); exits 1 if any
  bugscar fix [--test <cmd>]    Judge and fix those findings with AI; undoes any fix that fails a check
  bugscar report                Write the backtest report as HTML

  --all                         With check or fix: look at all code, not only your changes
  --dry-run                     With fix: judge and suggest, but change nothing
  --repo <dir>                  Repository to work on (default: current folder)`;

const PARALLEL = 6;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    repo: { type: "string", default: "." },
    base: { type: "string", default: "HEAD" },
    last: { type: "string" },
    until: { type: "string" },
    all: { type: "boolean" },
    test: { type: "string" },
    "dry-run": { type: "boolean" },
    help: { type: "boolean", short: "h" },
  },
});
const [command, ...refs] = positionals;

function summary(item: Learned): string {
  const title = `${item.source.sha.slice(0, 8)} ${item.source.subject}`;
  if (item.status !== "accepted") {
    return `${styleText("yellow", item.status.padEnd(9))} ${title}\n          ${item.reason.split("\n")[0]}`;
  }
  const s = item.score!;
  return [
    `${styleText("green", s.verdict.padEnd(9))} ${title}`,
    `          ${item.id}${item.widened ? " (widened)" : ""}: ${item.pattern}`,
    `          original bug lived at least ${s.livedDays ?? "?"} days; ${s.otherFixes.length} other fixes (${s.laterFixes.length} later); would block ${s.blocked} of ${item.backtest!.commits} commits; ${s.open.length} open today`,
  ].join("\n");
}

const FIX_LABEL = {
  fixed: styleText("green", "fixed"),
  real: styleText("red", "looks real"),
  false_alarm: styleText("dim", "false alarm"),
  unsure: styleText("yellow", "unsure"),
  failed: styleText("red", "not fixed"),
};

function describeFix({ problem, outcome, why, edits }: FixResult): string {
  const mark = (text: string, sign: string, color: "red" | "green") =>
    text.split("\n").map((line) => styleText(color, `  ${sign} ${line}`)).join("\n");
  return [
    `${FIX_LABEL[outcome]}  ${problem.path}:${problem.match.start}  ${problem.rule.id}`,
    `  ${why}`,
    ...edits.flatMap((edit) => [mark(edit.old, "-", "red"), mark(edit.new, "+", "green")]),
    "",
  ].join("\n");
}

async function main(): Promise<number> {
  if (values.help || !command) {
    console.log(HELP);
    return 0;
  }
  const repo = new Repo(resolve(values.repo));

  if (command === "learn") {
    const history = repo.history();
    if (values.last) {
      const until = values.until ? Date.parse(values.until) / 1000 : Infinity;
      if (!(Number(values.last) > 0) || Number.isNaN(until)) throw new Error("Use --last with a number and --until with a date like 2026-06-30.");
      refs.push(...pickFixes(history.filter(({ commit }) => commit.time <= until), Number(values.last)).map(({ sha }) => sha));
    }
    if (!refs.length) throw new Error("Give at least one bug-fix commit, for example: bugscar learn 1a2b3c4");
    const versions = loadVersions(repo, history);
    const items: Learned[] = [];
    const waiting = [...new Set(refs)];
    const learnNext = async (): Promise<void> => {
      for (let ref = waiting.shift(); ref; ref = waiting.shift()) {
        try {
          const item = await learn(repo, ref, askClaude, history, versions);
          items.push(item);
          console.log(summary(item));
        } catch (error) {
          // One failed AI call must not throw away the rules already paid for.
          console.error(`failed    ${ref}: ${(error as Error).message}`);
        }
      }
    };
    await Promise.all(Array.from({ length: PARALLEL }, learnNext));
    for (const item of items) if (item.status === "accepted") saveRule(repo.root, item);
    saveResults(repo.root, items);
    const tokens = items.reduce((sum, { usage }) => sum + usage.input + usage.output, 0);
    console.log(`\n${tokens.toLocaleString("en-US")} tokens, $${items.reduce((sum, i) => sum + i.usage.usd, 0).toFixed(3)} at list price`);
    return 0;
  }

  if (command === "check") {
    const rules = loadRules(repo.root);
    const started = performance.now();
    const { files, problems } = await check(repo, rules, values.all ? null : values.base);
    for (const { rule, path, match } of problems) {
      console.log(`${styleText("red", `${path}:${match.start}`)}  ${rule.id}\n  ${match.text.split("\n")[0]}\n  ${rule.message}\n  ${styleText("dim", `Learned from ${rule.metadata.commit.slice(0, 8)}: ${rule.metadata.learned_from}`)}\n`);
    }
    console.log(`${problems.length} ${values.all ? "" : "new "}problem(s), ${files} ${values.all ? "" : "changed "}file(s), ${rules.length} rule(s), ${Math.round(performance.now() - started)} ms, 0 tokens`);
    return problems.length ? 1 : 0;
  }

  if (command === "fix") {
    const rules = loadRules(repo.root);
    const { problems } = await check(repo, rules, values.all ? null : values.base);
    if (!values.test && !values["dry-run"] && problems.length) {
      console.log(styleText("yellow", 'No --test command given, so fixes are only checked against the rules. Example: --test "npm test"\n'));
    }
    const { results, usage } = await fix(repo, rules, problems, askClaude, { test: values.test, dryRun: values["dry-run"], onResult: (r) => console.log(describeFix(r)) });
    const count = (outcome: FixResult["outcome"]) => results.filter((r) => r.outcome === outcome).length;
    console.log(`${values["dry-run"] ? `${count("real")} look real` : `${count("fixed")} fixed`}, ${count("false_alarm")} false alarm(s), ${count("unsure")} unsure, ${count("failed")} not fixed; ${(usage.input + usage.output).toLocaleString("en-US")} tokens, $${usage.usd.toFixed(3)} at list price`);
    if (count("fixed")) console.log("Nothing is committed. Review the changes with: git diff");
    return count("real") + count("unsure") + count("failed") ? 1 : 0;
  }

  if (command === "report") {
    const file = join(repo.root, ".bugscar", "report.html");
    writeFileSync(file, render(repo.root, loadResults(repo.root)));
    console.log(file);
    return 0;
  }
  throw new Error(`Unknown command "${command}".\n\n${HELP}`);
}

main().then(
  (code) => (process.exitCode = code),
  (error: Error) => {
    console.error(error.message);
    process.exitCode = 2;
  },
);
