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
git clone https://github.com/jonathanmurray24/workspace-timing-test.git ~/wsbench && cd ~/wsbench
node bench.mjs all --label mac
```

**WorkSpace (Command Prompt):**
```bat
git clone https://github.com/jonathanmurray24/workspace-timing-test.git D:\wsbench
cd /d D:\wsbench
node bench.mjs all --label workspace
```
On WorkSpaces your home folder is on the D: drive (the user volume), which is where you'd normally work, so use `D:\wsbench`. If you can't `git clone`, use **Code → Download ZIP** on GitHub and unzip it there. Keep the path short: Windows has path-length limits, and `node_modules` goes deep.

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
--budget <usd>     spend cap for one agent run (default: 25)
--quick            machine: 1 run per step. agent: calibration subagent only (~1 min)
--skip-machine     with `all`: skip the baseline
```

## Privacy

Results contain timings, tool names, the shell commands the agent ran and file paths inside this folder. They contain no source code, prompts or keys. `preflight` records only *whether* auth and proxy variables are set, never their values. Everything the kit creates lives in `work/` and `results/`, both git-ignored. Delete the folder when you're done.
