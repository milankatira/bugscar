#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs, styleText } from "node:util";
import { loadVersions, pickFixes } from "./backtest.ts";
import { check } from "./check.ts";
import { Repo } from "./git.ts";
import { learn } from "./learn.ts";
import type { Learned } from "./learn.ts";
import { askClaude } from "./llm.ts";
import { render } from "./report.ts";
import { loadResults, loadRules, saveResults, saveRule } from "./store.ts";

const HELP = `bugscar: turn fixed bugs into checks that prove they are worth keeping

  bugscar learn <commit...>     Learn a rule from each bug-fix commit (the only command that uses AI)
  bugscar learn --last <n>      Pick the n newest small bug fixes by itself (add --until <date> to go back)
  bugscar check [--base HEAD]   Flag new findings in your changes (no AI); exits 1 if any
  bugscar report                Write the backtest report as HTML

  --repo <dir>               Repository to work on (default: current folder)`;

const PARALLEL = 6;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    repo: { type: "string", default: "." },
    base: { type: "string", default: "HEAD" },
    last: { type: "string" },
    until: { type: "string" },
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
    const { files, problems } = check(repo, rules, values.base);
    for (const { rule, path, match } of problems) {
      console.log(`${styleText("red", `${path}:${match.start}`)}  ${rule.id}\n  ${match.text.split("\n")[0]}\n  ${rule.message}\n  ${styleText("dim", `Learned from ${rule.metadata.commit.slice(0, 8)}: ${rule.metadata.learned_from}`)}\n`);
    }
    console.log(`${problems.length} new problem(s), ${files} changed file(s), ${rules.length} rule(s), ${Math.round(performance.now() - started)} ms, 0 tokens`);
    return problems.length ? 1 : 0;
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
