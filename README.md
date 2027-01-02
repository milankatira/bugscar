# Bugscar

Turns a fixed bug into a code check, then replays your git history to show whether that check is worth keeping.

`learn` and `fix` use AI. `check`, the part that runs in CI, does not.

![Bugscar report for Hono: 24 fixed bugs, with a timeline of when each rule would have fired](docs/report.png)

## Install

```sh
npm install -g bugscar
```

Needs Node 22+ and git. `learn` and `fix` also need the [Claude Code](https://claude.com/claude-code) CLI, signed in, and use your account. They send the relevant diffs and code to Claude, including functions that flagged code uses from other files in the repository.

```sh
bugscar learn <bug-fix commit>     # write a rule from a fix
bugscar learn --last 12            # or let it pick small recent fixes
bugscar check --base main          # list problems in your changes, no AI
bugscar fix --test "npm test"      # judge and fix them
bugscar report                     # write the HTML report
```

Each command works on the current folder; add `--repo <dir>` for another one.

## Try the Hono demo

From a clone of this repository, with Node 23.6+:

```sh
npm install
git clone --single-branch https://github.com/honojs/hono.git repos/hono   # once
node src/cli.ts learn --repo repos/hono $(cat demo-fixes.txt)             # once, uses AI
npm run report   # writes repos/hono/.bugscar/report.html
npm run demo     # plants two old bugs in a throwaway copy and catches them
npm run demo:fix # the same, then fixes them (uses AI)
```

## How it works

1. **Learn.** AI reads one bug-fix diff and writes an [ast-grep](https://ast-grep.github.io) rule.
2. **Verify.** The rule must flag the buggy lines and stop flagging them after the fix. It gets three tries.
3. **Scout and widen.** Bugscar finds similar code in the project and shows it to the AI, which proposes a broader rule. It is kept only if it finds more in past history and stays quiet.
4. **Backtest.** Every commit is replayed. Tuning sees only history before the fix; later commits are the fair test.
5. **Judge.** A rule is *proven* only when a separate small fix removed the same kind of bug.

Rules are ast-grep YAML in `.bugscar/rules`. Bugscar blanks out type casts before matching, so plain ast-grep can miss code that Bugscar flags.

## Fixing what it finds

`check` only lists problems. `fix` repairs them in your working tree:

```sh
bugscar fix --test "npm test"
```

1. AI sees the flagged code, the file around it (all of it up to 400 lines), the functions it uses from other files, and the original fix. It answers *real*, *false alarm* or *unsure*. Only *real* leads to an edit.
2. The edit is kept only if the check stops flagging the code, the file still parses, no other rule fires, and the `--test` command passes. Otherwise the file is put back.
3. Nothing is committed. You review the diff.

Add `--dry-run` to see the verdicts and suggested edits without changing any file. Add `--all` to `check` or `fix` to cover existing code instead of only your changes.

## Results on Hono

| | 12 hand-picked fixes | 12 picked by Bugscar |
|---|---|---|
| Rules that passed verification | 12 | 10 |
| Rules proven by a separate fix | 2 | 0 |
| Tokens | 150,473 | 116,894 |

- **A new bug, now fixed in Hono.** Hono fixed missing WebSocket subprotocols in its Deno adapter (#4955). The rule from that fix flagged the Cloudflare Workers adapter, which had the same bug: Chrome refused the connection when a subprotocol was requested. Reproduced with Miniflare and Chrome, and reported as [honojs/hono#5858](https://github.com/honojs/hono/issues/5858). Hono labelled it a bug and merged a fix the same day ([#5859](https://github.com/honojs/hono/pull/5859)).
- **Fixing.** `fix --all` on Hono's 10 current findings made 5 edits that cleared 6 of them, called 4 false alarms, and used 26,338 tokens ($0.13). Its WebSocket fix connects in Chrome. The other edits are unconfirmed, and Hono's own tests were not run.
- **An early catch.** A rule learned on 19 Feb 2026 flags a bug that was fixed 183 days later.

## Results on four other projects

Each project learned rules from its own recent fixes, then `fix --all` judged today's code. "Confirmed" means the bug was reproduced by running the code.

| | unstorage | h3 | fastify | drizzle-orm |
|---|---|---|---|---|
| Rules learned (proven) | 14 (1) | 16 (0) | 15 (0) | 7 (0) |
| Findings | 11 | 7 | 2 | 5 |
| Judged real / false alarm / unsure / no safe edit | 7 / 3 / 1 / 0 | 2 / 4 / 0 / 1 | 1 / 0 / 1 / 0 | 0 / 0 / 5 / 0 |

- **fastify, confirmed.** A fix bound `this` for route error handlers. The rule from it flagged the not-found handler, which has the same bug. The one-line fix passes the related fastify tests.
- **unstorage, confirmed.** `snapshot`, `restoreSnapshot` and `unmount` accept a base containing `?`, which is cut off, so they act on another namespace. `setMeta` and `removeMeta` fail when called on their own.
- **Confirmed, but already reported by others.** unstorage lists only the first 1,000 objects in Cloudflare R2 ([#880](https://github.com/unjs/unstorage/issues/880)), and `clone()` fails on h3's validated requests ([#1752](https://github.com/h3js/h3/issues/1752)).
- **Cost.** Learning took about $3.75 and one round of judging about $0.70, at list price.

## Reading code from other files

`fix` used to see only the flagged file. On react-hook-form it called five `deepEqual(a, b)` calls real bugs, because an old fix had passed an extra argument there. The helper, in another file, had since been made strict by default. Now `fix` follows imports and shows the AI that helper, and a rerun called all five false alarms.

The reruns on react-hook-form, es-toolkit, unstorage and fastify still called the bugs confirmed there real. It was one run per project, and packages from npm are not followed.

## Known limits

- Most rules never catch anything beyond their own bug. The scout step cost about 70% more tokens on the first 12 fixes and did not raise the number of proven rules.
- One project and 24 fixes is a demo, not a benchmark, and AI output varies between runs.
- Findings in current code are often false alarms. `fix` filters some, but it can be wrong both ways, so review every edit.
- Verdicts can change between runs.
- `check --all` took 1 to 3.4 seconds on Hono's 198 source files, depending on how busy the computer was.
- AI decides whether two fixes are the same kind of bug. Check the linked commits.
- The model may have seen later fixes to public projects during training.
- JavaScript and TypeScript only.

## Related work

[Taskless](https://github.com/taskless/cli) is the closest: it turns corrections and review history into ast-grep rules, with agent integrations Bugscar does not have. [Autogrep](https://github.com/lambdasec/autogrep) writes Semgrep rules from security patches with the same before/after check. [KNighter](https://arxiv.org/abs/2503.09002v3) does this for the Linux kernel. Bugscar's focus is the backtest: showing whether a rule earns its place.

## License

MIT
