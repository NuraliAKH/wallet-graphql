Wallet
======

Backend for a wallet: NestJS + Prisma + GraphQL + Docker.

The full task description is provided separately. You are responsible for
everything in your final repository, including what came with this template.

Before submitting, answer every `<!-- OWNER: ... -->` block in
[`DECISIONS.md`](DECISIONS.md) yourself, in your own words.


## Getting started

```bash
make up     # docker compose up (database + app replicas behind nginx)
make down   # stop and remove containers and volumes
```

Without make: `docker compose up -d --build --wait`, GraphQL at `http://localhost:3000/graphql`.

Order of start: `db` → one-shot `migrate` (`prisma migrate deploy`) → 2 `app` replicas (healthcheck `/health`) → `nginx` (round-robin, no sticky sessions).

## Tests

```bash
npm ci
npm test                          # unit + service + GraphQL tests (node:test via tsx)
node scripts/e2e-check.mjs        # against a running stack on :3000
```

CI (`.github/workflows/e2e.yml`) builds the whole stack on every push and runs `scripts/e2e-check.mjs`:
snapshot of Alice / Bob / Charlie against `scripts/expected.json` (computed independently from the seed),
30 concurrent `withdraw` through nginx and both replicas (exactly 20 succeed, 10 get `INSUFFICIENT_FUNDS`, balance never negative),
idempotent retries (same key → same transaction, different params → `CONFLICT`) and amount validation.
Last run: **15 passed, 0 failed**.

Example (Alice, from CI):

| account | currency | balance | available |
|---|---|---|---|
| 101 | USD | 5723.68 | 5423.68 |
| 102 | USD | 501.23 | 301.23 |
| 103 | EUR | 972.62 | 972.62 |
| 104 | GBP | 0.00 | 0.00 |

```graphql
query { user(name: "Alice") { id accounts { id currency balance available }
        monthlyStats { month currency income expense count } } }

mutation { withdraw(accountId: 101, amount: "10.00", idempotencyKey: "3f2c…") { id amount status } }
```

Decisions and their reasons: [`DECISIONS.md`](DECISIONS.md).

## Use of AI

This solution was built with AI assistance, and I want to state it openly:
Claude (Anthropic) planned the work, wrote the specs, reviewed every change and the money/concurrency code line by line;
Gemini wrote most of the code from those specs. Business rules were cross-checked against an independent
reference calculation and the end-to-end run above. I am responsible for the result and can explain every decision.
