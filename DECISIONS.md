# Decisions

Why this project is built the way it is, in the owner's own words. Each
`<!-- OWNER: ... -->` block is for you to replace with your answer.


## Money type

Chosen: `NUMERIC(18,2)` in Postgres (Prisma `Decimal`), all arithmetic in `bigint` cents (`src/wallet/ledger.ts`), returned to GraphQL as `String` with exactly 2 decimals.

<!-- OWNER: which type you store and return amounts as, and why; what the
README output would look like with the other option -->


## Primary keys and seed data

Chosen: `SERIAL` ids kept; migration `20261208000000_money_and_keys` moves every sequence past the seeded max id with `setval`.

<!-- OWNER: what happens on the first insert after the seed, and how you
handled it -->


## Balance and available

Chosen: balance = COMPLETED in − COMPLETED out; available = balance − outgoing HELD that have no child transaction. FAILED ignored.

<!-- OWNER: which transactions count towards balance and towards available
(statuses, holds, parent_id), with an example from the data -->


## Monthly stats

Chosen: Months cut in UTC, grouped by (month, currency); transfers between the user's own accounts excluded; a reversal counts in the category of its chain root, signed by direction relative to the root.

<!-- OWNER: how months are cut (time zone), what counts as income and
expense (own-account transfers, refunds, chargebacks), and what you do about
accounts in different currencies -->


## Mutations and concurrency

Chosen: One DB transaction per mutation: `SELECT … FOR UPDATE` on involved accounts ordered by id, available re-computed in SQL under the lock; required `idempotencyKey` with a UNIQUE index (retries return the same transaction, other parameters → CONFLICT).

<!-- OWNER: what stops two concurrent withdrawals or transfers from
overdrawing an account when the app runs in two replicas -->


## Nested data in GraphQL

Chosen: `@ResolveField` per level, batched with request-scoped DataLoaders (accounts by user, transactions by account, stats by user) — no N+1.

<!-- OWNER: how user -> accounts -> transactions / monthlyStats are loaded,
and what queries hit the database for the README query (without
transactions) -->


## Database initialization

Chosen: A one-shot `migrate` compose service runs `prisma migrate deploy`; app replicas start only after it completes successfully and never migrate themselves.

<!-- OWNER: how and where migrations run, what happens when two replicas
start at the same time, and how you would make them run exactly once -->


## Dockerfile

Chosen: Multi-stage on `node:24-alpine` (deps → build → prune → runtime); runtime has only `dist`, prod `node_modules` and prisma files, runs as `node`, healthcheck on `/health`.

<!-- OWNER: what ends up in the final image and why; its size and start
time -->


## Template conventions

Chosen: Kept: NestJS code-first GraphQL, Prisma 7 client in `src/generated` (not committed), ESM imports. Rejected the skills' Float money, in-process locks/caches (2 replicas, no sticky sessions), microservices/CQRS, port 3917, migrations in every replica.

<!-- OWNER: which conventions from .claude/skills you kept, changed or
removed, and why -->


## What I delegated

Chosen: Code written with AI assistance (Claude + Gemini), see README «Использование AI».

<!-- OWNER: what you wrote or decided yourself, what you delegated to a
tool, and how you checked the result -->
