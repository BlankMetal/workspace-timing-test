<!--
Tickets for `node bench.mjs parallel`. The text before the first "## " heading is the brief every session gets, and
{{TICKET}} is replaced by that session's ticket. Session i always gets ticket Ti, so the same slot does the same work
on every machine. The tickets are meant to be about the same size.
-->
# Ticket {{ID}}: {{TITLE}}

You are one of {{SESSIONS}} agents working at the same time. Each agent has its own ticket and its own git worktree of the same Next.js {{NEXT_VERSION}} application. You work alone: do not ask questions and do not wait for confirmation. Stay inside `{{DIR}}` and run every command from there.

1. Install dependencies with `npm ci`.
2. Next.js 16 has breaking changes from what you may know. Before writing code, read the guides relevant to your ticket in `node_modules/next/dist/docs/`.
3. Implement the ticket below. The app already contains a large generated section (`app/(generated)/` and `components/generated/`). Leave it alone, but it must keep building.
4. Do not start a dev server (`npm run dev`, `next dev` or `next start`). Other agents are working on this machine. Verify your work with the build and the tests instead.
5. Add vitest (`npm install -D vitest`), put unit tests next to the code you write, and add `"test": "vitest run"` to the package.json scripts if it isn't there.
6. Keep fixing until ALL of these pass: `npm run build`, `npx tsc --noEmit`, `npm run lint`, `npm test`.
7. Commit your work on the current branch with `git add -A` and then `git commit -m "{{ID}}: <one-line summary>"`.

Reply with one line giving the final status of the four checks.

## Your ticket

{{TICKET}}

## T1 — Team directory

- `scripts/gen-data.mjs`: a deterministic generator with a small seeded PRNG (no `Math.random`) that writes 2,000 people to `data/people.json`. Each person has id, name, email, department (8 departments), title, location, startDate and skills[]. Run it.
- `lib/directory.ts`: pure functions `filterPeople(list, query, department)`, `sortPeople(list, field, direction)`, `paginate(list, page, pageSize)` and `computeStats(list)`. `computeStats` returns the count per department, the count per location, and the median tenure in days.
- `/directory`: a server component that loads the data and renders a client component with a search box, a department filter, sortable columns and pagination at 25 per page.
- `/directory/[id]`: a detail page whose `generateStaticParams` returns the first 200 ids.
- `/api/directory/stats`: a GET route that returns `computeStats` as JSON.
- At least 6 unit tests for `lib/directory.ts`.

## T2 — Product catalog and cart

- `scripts/gen-products.mjs`: a seeded generator (no `Math.random`) that writes 500 products to `data/products.json`. Each product has id, name, category (10 categories), priceCents, rating and stock.
- `/products`: a grid with a category filter, a price-range filter, sorting by price or rating, and pagination at 24 per page.
- `/products/[id]`: a detail page whose `generateStaticParams` returns the first 100 ids.
- A client-side cart in React context with add, remove and change-quantity, persisted to `localStorage`. A cart drawer shows the subtotal, tax at 8.25% and the total.
- `lib/cart.ts`: pure functions `addItem`, `removeItem`, `setQuantity` and `totals`, with at least 6 unit tests.

## T3 — Blog with tags and RSS feed

- `scripts/gen-posts.mjs`: a seeded generator that writes 60 markdown posts to `content/posts/*.md`. Each post has frontmatter with title, date, tags and summary.
- `lib/markdown.ts`: write your own frontmatter parser and markdown-to-HTML converter with no new dependencies. It handles headings, paragraphs, bold and italic, links, fenced code blocks and lists.
- `/blog`: the post index, paginated at 10 per page.
- `/blog/[slug]`: statically generated post pages.
- `/tags/[tag]`: tag pages.
- `/feed.xml`: a route handler that returns RSS 2.0.
- At least 8 unit tests for the markdown converter.

## T4 — Kanban board

- A board with four columns (Backlog, In progress, Review, Done) and 200 seeded cards, generated with a seeded PRNG.
- A client component that moves cards between columns and reorders them within a column, using buttons and the keyboard (no drag library). Each column shows a warning when it goes over its work-in-progress limit.
- `lib/board.ts`: a state reducer with `moveCard`, `reorder`, `addCard`, `deleteCard` and `filterByAssignee`, with at least 6 unit tests.
- The board state is persisted to `localStorage`.
- `/api/board`: a GET route that returns the seed board.

## T5 — Analytics dashboard

- `scripts/gen-metrics.mjs`: a seeded generator that writes 365 days × 5 metrics of time series to `data/metrics.json`.
- `lib/analytics.ts`: `movingAverage`, `percentChange`, `bucketByWeek`, `topN`, and anomaly detection that flags values with a z-score above 3.
- `/dashboard`: KPI tiles plus inline SVG line and bar charts that you draw yourself (no chart library). A client-side date-range selector switches between 7, 30, 90 and 365 days.
- `/api/metrics?metric=&range=`: a route that returns the selected series.
- At least 8 unit tests for `lib/analytics.ts`.

## T6 — Settings and profile forms

- `/settings`: tabs for Profile, Notifications and Security.
- `lib/validate.ts`: write your own small schema-validation module with no new dependencies. It supports required, email, minLength, maxLength, pattern and match-other-field.
- The forms submit through Server Actions. The actions validate on the server and return field-level errors. The UI uses `useActionState` and shows pending and success states.
- Submissions are stored in an in-memory module-level store.
- At least 8 unit tests for `lib/validate.ts`.

## T7 — Documentation search

- `scripts/gen-docs.mjs`: a seeded generator that writes 300 documentation pages to `content/docs/*.json`. Each page has a title, a section and a body of about 150 words, built from a seeded word list.
- `lib/search.ts`: a tokenizer, an inverted index, TF-IDF scoring, prefix matching, and `highlight(snippet, terms)`.
- `/docs/search`: instant client-side search with highlighted results and pagination.
- `/docs/[slug]`: statically generated pages for all 300 docs.
- `/api/search?q=`: a search route.
- At least 8 unit tests for `lib/search.ts`.

## T8 — Event calendar

- `scripts/gen-events.mjs`: a seeded generator that writes 400 events to `data/events.json`. Some events recur daily, weekly or monthly, ending either after a count or on an until-date.
- `lib/calendar.ts`: `expandRecurrences(event, rangeStart, rangeEnd)`, `monthGrid(year, month)` with weeks starting on Monday, `eventsForDay`, and overlap detection.
- `/calendar`: month and week views with next and previous navigation (client-side).
- `/calendar/[date]`: day pages.
- `/api/events?from=&to=`: an events route.
- At least 8 unit tests for `lib/calendar.ts`.
