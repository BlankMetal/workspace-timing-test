<!-- Template rendered by bench.mjs into work/agent/run-N/AGENT_TASK.md with absolute paths filled in. -->
# Timing benchmark task

You are the orchestrator of an automated timing benchmark. The harness records timing on its own; your only job is to get the work below done the way you normally would. Do not ask questions and do not wait for confirmation. Stay inside `{{RUN}}`.

Paths (always use these absolute paths):
- RUN   = {{RUN}}
- APP   = {{APP}} (a fresh Next.js {{NEXT_VERSION}} app, dependencies already installed)
- REACT = {{REACT}} (React {{REACT_TAG}} source, shallow clone, read-only)
- CAL   = {{CAL}} (calibration fixtures)

## What to do

1. In ONE message, launch every subagent listed below **in parallel**. Each one uses `subagent_type: "general-purpose"` and runs in the **foreground** (do not run them in the background). Set each subagent's `description` to the exact name given in its heading, and pass the brief under that heading as the subagent's prompt, word for word.
2. Wait for all of them to return. Do not do their work yourself, and do not re-run or double-check what they did.
3. Reply with exactly: `DONE`

---

## Subagent `calibration`

You are executing a fixed calibration script for a timing benchmark. Rules:
- Perform the {{CAL_COUNT}} operations below EXACTLY as written, in order.
- Use exactly ONE tool call per operation, and only ONE tool call per message. Never batch operations together and never run them in parallel.
- Do nothing else: no extra reads, no exploring, no verification steps, no commentary between steps.
- If an operation fails, move on to the next one.
- When all operations are done, reply with: calibration complete

Operations:
{{CAL_OPS}}

<!-- full-only -->
---

## Subagent `research`

Research question: How do Cache Components work in Next.js 16 (the `"use cache"` directive, `cacheLife`, `cacheTag`, and `updateTag` / `revalidateTag`), and what typically breaks when migrating a Next.js 15 app to 16?

Sources: start with the documentation shipped inside the installed package at `{{APP}}/node_modules/next/dist/docs/`. Find relevant files with Grep/Glob and read at least 8 of them. You may also make at most 3 web searches or web fetches, only for anything the local docs don't cover.

Output: write `{{RUN}}/research.md`, 500 to 800 words, ending with a short "Sources" list of the local file paths and URLs you used. When you're done, reply with one line.

---

## Subagent `implementation`

In the Next.js {{NEXT_VERSION}} app at `{{APP}}` (App Router, TypeScript, Tailwind, dependencies already installed), build a "Team Directory" feature. Run all commands from `{{APP}}`.

Next.js 16 has breaking changes from earlier versions (for example, `params` is async). Before writing code, read the relevant guides in `{{APP}}/node_modules/next/dist/docs/`.

1. `scripts/gen-data.mjs`: a deterministic generator with a small seeded PRNG (no `Math.random`) that writes 2,000 people records to `data/people.json`. Each record has id, name, email, department (8 departments), title, location, startDate and skills[]. Run it.
2. `lib/directory.ts`: pure functions `filterPeople(list, query, department)`, `sortPeople(list, field, direction)`, `paginate(list, page, pageSize)` and `computeStats(list)`. `computeStats` returns the count per department, the count per location, and the median tenure in days.
3. `app/directory/page.tsx`: a server component that loads the data and renders a client component with a search box, a department filter, sortable columns and pagination at 25 per page.
4. `app/directory/[id]/page.tsx`: a detail page whose `generateStaticParams` returns the first 200 ids.
5. `app/api/directory/stats/route.ts`: a GET route that returns `computeStats` as JSON.
6. Install vitest as a dev dependency (`npm install -D vitest`), write at least 5 unit tests for `lib/directory.ts` in `lib/directory.test.ts`, and add `"test": "vitest run"` to the package.json scripts.

Then keep fixing until ALL of these pass: `npm run build`, `npx tsc --noEmit`, `npm run lint`, `npm test`. Reply with one line giving the final status of those four commands.

---

## Subagent `audit`

In the React source tree at `{{REACT}}` ({{REACT_TAG}}), work out how hooks are dispatched:
- where `useState` and `useEffect` are exported and defined
- how the dispatcher (`ReactSharedInternals`, the `H` field) is swapped between mount and update
- where `mountState` / `updateState` and `mountEffect` / `updateEffect` live

Use Grep, Glob and Read only, and do not modify anything in the tree.

Write `{{RUN}}/audit.md`: a 300 to 600 word explanation followed by a table of 15 key files, each with its path relative to the repo root and a one-line role. When you're done, reply with one line.
<!-- /full-only -->
