# Bugscar

Turns a fixed bug into a code check, then replays your git history to show whether that check is worth keeping.

AI is used once, when a rule is learned. Checking code uses none.

![Bugscar report for Hono: 24 fixed bugs, with a timeline of when each rule would have fired](docs/report.png)

## Try it

Needs Node 23.6+, and the `claude` CLI for `learn` only.

```sh
npm install
git clone --single-branch https://github.com/honojs/hono.git repos/hono   # once
node src/cli.ts learn --repo repos/hono $(cat demo-fixes.txt)             # once, uses AI
npm run report   # writes repos/hono/.bugscar/report.html
npm run demo     # plants two old bugs in a throwaway copy and catches them
```

On your own project: `node src/cli.ts learn --repo <dir> <bug-fix commit>`, then `node src/cli.ts check --repo <dir> --base main`. It is not on npm yet.

To let Bugscar pick the fixes: add `--last 12` instead of a commit.

## How it works

1. **Learn.** AI reads one bug-fix diff and writes an [ast-grep](https://ast-grep.github.io) rule.
2. **Verify.** The rule must flag the buggy lines and stop flagging them after the fix. It gets three tries.
3. **Scout and widen.** Bugscar finds similar code in the project and shows it to the AI, which proposes a broader rule. It is kept only if it finds more in past history and stays quiet.
4. **Backtest.** Every commit is replayed. Tuning sees only history before the fix; later commits are the fair test.
5. **Judge.** A rule is *proven* only when a separate small fix removed the same kind of bug.

Rules are ast-grep YAML in `.bugscar/rules`. Bugscar blanks out type casts before matching, so plain ast-grep can miss code that Bugscar flags.

## Results on Hono

| | 12 hand-picked fixes | 12 picked by Bugscar |
|---|---|---|
| Rules that passed verification | 12 | 10 |
| Rules proven by a separate fix | 2 | 0 |
| Tokens | 150,473 | 116,894 |

- **A bug nobody had fixed.** Hono fixed missing WebSocket subprotocols in its Deno adapter (#4955). The rule from that fix flagged the Cloudflare Workers adapter, which has the same bug: Chrome refuses the connection when a subprotocol is requested. Reproduced with Miniflare and Chrome, and reported as [honojs/hono#5858](https://github.com/honojs/hono/issues/5858).
- **An early catch.** A rule learned on 19 Feb 2026 flags a bug that was fixed 183 days later.

## Known limits

- Most rules never catch anything beyond their own bug. The scout step cost about 70% more tokens on the first 12 fixes and did not raise the number of proven rules.
- One project and 24 fixes is a demo, not a benchmark, and AI output varies between runs.
- Findings in current code are often false alarms. A person has to check them.
- AI decides whether two fixes are the same kind of bug. Check the linked commits.
- The model may have seen later fixes to public projects during training.
- JavaScript and TypeScript only.

## Related work

[Autogrep](https://github.com/lambdasec/autogrep) writes Semgrep rules from security patches with the same before/after check. [KNighter](https://arxiv.org/abs/2503.09002v3) does this for the Linux kernel. Bugscar's focus is the backtest: showing whether a rule earns its place.
