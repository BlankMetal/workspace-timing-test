# Claude Code timing kit: local machine vs AWS WorkSpace

This kit measures how long **each individual operation** takes when a Claude Code agent works on a local Mac compared with an AWS WorkSpace. That covers every tool call, every model API request, every shell command, and Claude Code's own overhead between them.

It isn't a race. Agents are non-deterministic, so the two runs will write different code and make a different number of calls. The kit compares the **distribution** of each kind of operation instead, using the median and 90th percentile. Two controls keep the comparison fair:

- **Machine baseline.** The exact same commands (npm, next build, tsc, eslint, git, file reads) run on both machines with no AI involved.
- **Calibration subagent.** Inside the agent run, a subagent replays the same 40 scripted tool calls (`CAL-01` to `CAL-40`) on both machines, so each call can be compared directly with its twin.

The rest of the agent run is realistic, unscripted work done by three more subagents in parallel:
- **research**: reads the Next.js docs and searches the web
- **implementation**: builds a feature, then installs, builds, lints and tests until everything passes
- **audit**: searches and reads through the React source tree

## What you need

On both machines:
- **Claude Code**, at the **same version** on each. Run `claude update` on both, then check with `claude --version`. You need to be logged in already.
- **Node 18+**
- **git**
- On Windows, **Git for Windows**, which gives Claude Code its Bash shell.
- Internet access to npmjs.org and github.com, plus whatever endpoint the model is served from.
- About 3 GB of free disk space.

## Run it

Start the two machines **at roughly the same time**, so both face the same model-API conditions.

**Mac (Terminal):**
```bash
git clone https://github.com/BlankMetal/workspace-timing-test.git ~/wsbench && cd ~/wsbench
node bench.mjs all --label mac
```

**WorkSpace (Command Prompt):**
```bat
git clone https://github.com/BlankMetal/workspace-timing-test.git D:\src\wsbench
cd /d D:\src\wsbench
node bench.mjs all --label workspace
```
Put the kit where you'd actually keep code. On WorkSpaces that's the D: drive (the user volume), and if IT has excluded a development folder from security scanning, such as `D:\src`, put it inside that folder. The kit does its work inside its own folder, so it measures the folder it's in. The agents use npm's normal cache, as they would on a real project. If you can't `git clone`, use **Code → Download ZIP** on GitHub and unzip it there. Keep the path short: Windows has path-length limits, and `node_modules` goes deep.

`all` runs these steps in order:

1. **preflight** (~10 s) records the OS, CPU, RAM, tool versions and network reachability, and stops early if something is missing. It records which model provider Claude Code uses (Anthropic or Bedrock), but only the fact, never keys.
2. **machine** (~5–15 min) is the deterministic baseline.
3. **agent** (~20–45 min) is one instrumented headless Claude Code run. It starts its own clean session, with no MCP servers, plugins, skills or CLAUDE.md files, so both machines run with the same setup. It prints progress every 30 s.
4. **report** writes `results/<label>/SUMMARY.md`.

You don't need to type anything into a Claude Code session; the kit drives everything.

For more samples, run extra agent rounds; they're pooled automatically:
```
node bench.mjs agent --label workspace
node bench.mjs report --label workspace
```

## Parallel agents: how does each machine hold up as more agents work at once?

The project will have several agents working tickets at the same time, so the kit can also run **N Claude Code sessions at once**. Each session gets:
- **Its own ticket:** session *i* always gets ticket T*i* from `tickets.md`, so both machines do the same work. Tickets are features such as a directory, a product catalog with a cart, a blog with an RSS feed, a kanban board, a dashboard, forms, search and a calendar.
- **Its own git worktree:** a separate copy of the same larger Next.js app, with 60 generated routes on top of the starter app so builds do real work.

Each session runs `npm ci`, implements its ticket, then repeats build, type-check, lint and test until they all pass, and commits.

```
node bench.mjs parallel --levels 1,4,8 --label workspace
```

This runs three rounds, one after the other: 1 session, then 4 sessions at once, then 8 sessions at once. During each round the kit records the usual per-operation timing for every session, and samples **CPU and free RAM every 2 seconds**. `SUMMARY.md` gains a **PARALLEL SCALING** table showing each kind of operation (npm install, next build, tsc, lint, tests, git, file tools, model requests) at 1, 4 and 8 sessions at once. `compare` shows both machines side by side.

Things to know:
- **Cost:** the budget is capped at $10 per session by default (`--budget`), and 1 + 4 + 8 = 13 sessions per machine. `--model sonnet` costs less; use the same model on both machines.
- **Run the parallel rounds on one machine at a time**, not both at once. Sixteen sessions on one Claude account at the same time can hit account rate limits, and that would cloud the model timings. Tool timings aren't affected by rate limits. Any rate-limit events are counted per session.
- **Disk:** each worktree has its own `node_modules` (~0.5 GB), so 8 sessions need about 8 GB free.
- Nothing else heavy should run on the machine during a round.

## Follow-up checks: why is the WorkSpace slow?

```
node bench.mjs checks
```
Takes about a minute and needs no AI. On Windows it lists file-system filter drivers (`fltmc filters`, which needs an administrator Command Prompt) and any known security products running (works without admin), and shows Defender's mode. On every machine it:
- times bare process starts: a native process, `node`, Git Bash and PowerShell. If a native process is as slow to start as Git Bash, the shell isn't the problem.
- writes, reads, checks and deletes 1,000 small files, in the kit's folder and in the system temp folder. If the kit's folder is excluded from scanning and temp isn't, the kit's folder should be clearly faster. If the two match, the exclusion isn't working (or isn't needed).

```
node bench.mjs parallel --levels 1 --label ws-bash
node bench.mjs parallel --levels 1 --shell powershell --label ws-powershell
node bench.mjs compare results/ws-bash results/ws-powershell
```
Runs ticket T1 twice, once with Claude Code's Bash tool (Git Bash) and once with its PowerShell tool instead (Windows only, ~6 minutes each). The kit turns the PowerShell tool on with `CLAUDE_CODE_USE_POWERSHELL_TOOL=1` and warns if a session didn't get it.

## Rerunning after a change

After any change to the machine (a scan exclusion, a bigger bundle, a different OS), run the same commands with a new label, then compare before and after:
```
node bench.mjs checks --label workspace-2
node bench.mjs all --label workspace-2
node bench.mjs parallel --levels 1,4,8 --label workspace-2
node bench.mjs compare results/workspace results/workspace-2
```
If you moved the kit to a new folder, copy the old `results` folder across first so `compare` can find it. Check `claude --version` too: if it changed since the first run, Claude Code's own steps may differ a little, but npm, builds and file speed won't.

## Get the results back

Bring back the whole `results/workspace` folder if you can. If file transfer is blocked, bring back `results/workspace/SUMMARY.md` instead (it's plain text, so even a screenshot works). Then, on the Mac:

```bash
node bench.mjs compare results/mac results/workspace
```

This writes `results/compare-mac-vs-workspace.md`, a side-by-side table per operation type. The ratio column is WorkSpace median / Mac median, so a value above 1 means the WorkSpace is slower.

## What gets measured, and where it comes from

| Layer | Source |
|---|---|
| Tool execution time per call (Bash, Read, Write, Edit, Glob, Grep, WebFetch…), including inside subagents | Claude Code `PostToolUse` hook → `duration_ms` |
| Shell commands grouped by type (npm install, next build, tsc, eslint, tests, git, search…) | the same hook, using the command text |
| Model API requests: time to first block, full request, ms per output token | Claude Code session transcripts (request sent and response block timestamps) |
| Claude Code overhead: startup, model→tool and tool→next-request gaps, time when neither the model nor a tool is busy | stream-json arrival times + transcripts + hooks |
| Raw machine speed | `bench.mjs machine` |

Total wall time, turns and cost are reported as **context only**.

## Options

```
--label <name>     results folder name (default: mac on macOS, workspace on Windows)
--model <alias>    model for the agent run (default: opus); use the same on both machines
--effort <level>   default: medium
--budget <usd>     spend cap for one agent run (default: 25); for parallel, per session (default: 10)
--quick            machine: 1 run per step. agent: calibration subagent only (~1 min)
--levels 1,4,8     parallel: rounds to run (sessions at once)
--routes <n>       parallel: generated routes in the shared app (default 60)
--prep-only        parallel: build the app and worktrees, then stop (for checking setup)
--skip-machine     with `all`: skip the baseline
```

## Privacy

Results contain timings, tool names, the shell commands the agent ran, file paths (which include your username), the machine's hardware details and, from `checks`, the security software it found. Each run's `stream.jsonl` is the agent's raw output, so it also holds the code the agents wrote for the throwaway test app and the files they read. The results hold no keys, and nothing from outside this folder. `preflight` records only *whether* auth and proxy variables are set, never their values. Don't commit results to a public repo. Everything the kit creates lives in `work/` and `results/`, both git-ignored. Delete the folder when you're done.
