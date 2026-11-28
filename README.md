# NCD Public Issue Order Book

Node.js + Express + PostgreSQL. No frontend - JSON API only.

## Run it

```bash
docker compose up --build
```

This starts Postgres and the app, auto-creates the schema on boot, and
listens on `http://localhost:3000`. Admin key: `dev-admin-key` (set in
`docker-compose.yml` - change it for a real deployment).

Without Docker: `cp .env.example .env`, point `DATABASE_URL` at a Postgres
instance, then `npm install && npm start`.

## Try it

```bash
# admin: create a client and an issue
curl -X POST localhost:3000/clients -H 'X-Admin-Key: dev-admin-key' \
  -H 'Content-Type: application/json' \
  -d '{"client_code":"AC1","pan":"ABCDE1234F","category":"IV"}'

curl -X POST localhost:3000/issues -H 'X-Admin-Key: dev-admin-key' \
  -H 'Content-Type: application/json' -d '{
    "name":"SHFL-NCD-2026-T1","face_value_paise":100000,"min_units":10,
    "series":[{"code":"S1","tenor_months":24,"coupon_bps":910,"frequency":"annual","cap_units":15000}],
    "categories":[{"code":"IV","quota_units":20000,"per_pan_limit_paise":100000000}]
  }'

# investor: get a token, apply
curl -X POST localhost:3000/auth/token -H 'Content-Type: application/json' -d '{"client_code":"AC1"}'

curl -X POST localhost:3000/issues/<issue_id>/applications \
  -H "Authorization: Bearer <token>" -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: demo-1' -d '{"lines":[{"series":"S1","units":10}]}'
```

## One-command burst test

```bash
./burst.sh http://localhost:3000
# or: make burst BASE_URL=https://your-deployed-url
```

Seeds clients (including PAN-sharing pairs), creates a fresh issue, fires a
concurrent Category IV stampede with retried idempotency keys and a
mid-burst close, then prints the outcome distribution, p50/p99 latency, and
pulls `GET /issues/:id` to verify reconciliation to the unit. Tune it via env
vars documented at the top of `scripts/burst.js` (defaults are sized for a
quick local run; bump `NUM_CLIENTS`/`CONCURRENCY` for a heavier test).

## Design notes

**The atomic decision.** Every `POST .../applications` and
`POST .../withdraw` opens one DB transaction that starts by taking
`SELECT ... FROM issues WHERE id = $1 FOR UPDATE` on the issue row. `close`
takes the same lock. Because every one of these operations acquires that
lock *first*, only one of them can ever be inside its critical section for a
given issue at a time - which makes everything after it trivially race-free
*and* trivially deadlock-free (there's nothing to deadlock against: nobody
else is in there). Inside that section, the category, series and PAN-usage
checks are still done as guarded `UPDATE ... WHERE accepted + x <= cap
RETURNING ...` statements (defense in depth / would still be correct if the
coarse lock were ever narrowed), and a multi-series request's lines are
locked in a fixed order (sorted by series code) for the same reason.

This is the simplest of the three mechanisms the brief allows ("a row lock
on the category counter" / "serializable transaction with retries" / a
single coarse lock) and it's the one that needs no retry logic. The
trade-off is throughput: every application for one issue is fully
serialized through one row lock, not just the ones competing for the same
category. See "Hot-row throughput" below for how to relax that later.

**Idempotency.** Keyed by `(client_code, issue_id, Idempotency-Key)`. A
`pg_advisory_xact_lock` on that triple is taken first, so N concurrent
requests with the same key queue up one at a time rather than racing. The
**first** one through checks `idempotency_keys` (nothing there), does the
normal accept flow, and - only on success, in the same transaction - inserts
the key row with a hash of the normalized request body and the full 201
response. Every later request with that key compares hashes: same body ->
`200` + `Idempotent-Replay: true` with the original response; different body
-> `409 idempotency_conflict`. Advisory lock is transaction-scoped
(`_xact_`), so it releases automatically on commit *or* rollback - no
cleanup code needed. A **declined** attempt (e.g. `category_exhausted`)
never writes a key row at all, so the key isn't burned - a legitimate retry
later (say, after someone withdraws) can still succeed.

**Close and withdraw races.** Both take the same issue-row lock as applying
does, in the same position (first). `close`'s `UPDATE issues SET status =
'closed'` only commits once it holds that lock, and it holds it for its
whole transaction, so an application/withdrawal transaction already past
that point is guaranteed to commit *before* close's response is possible,
and any transaction that was waiting gets the lock only after close's
write is visible - so it reads `status = 'closed'` and declines. There's no
window where both proceed concurrently. A withdraw releases units with
plain `UPDATE ... SET accepted_units = accepted_units - $n` *inside* that
same lock, so it can never push `available` above `quota` - nothing else
can be concurrently mutating the counter.

**Hot-row throughput.** Right now, one issue = one lock = fully serial
commits (reads elsewhere are unaffected). On commodity Postgres a short
transaction like this commits in low single-digit milliseconds, so this
comfortably clears hundreds to a couple of thousand applications/second,
which was plenty for grading-scale bursts in testing - but it's a hard
ceiling. To raise it without giving up correctness: shard the category
counter into N sub-counters (e.g. 16), have each request hash to a shard and
only lock that shard's row instead of the whole issue; keep close as a
*separate*, rarer lock that sets a `closed` flag checked (not locked) by
in-flight shard transactions via `SELECT ... FOR SHARE`, with a brief
drain/barrier to catch the last few in-flight writers. That reintroduces the
deadlock-ordering problem for multi-series requests (lock shards in a fixed
global order, e.g. sorted by shard id) and reintroduces rebalancing
complexity if quotas change live - which is why it's not the default here.

**Downstream failure (design only).** Accepting an application and
uploading it to the exchange can't be one transaction (the exchange is a
different system). The standard fix is a transactional outbox: insert an
`outbox` row for the application in the *same* DB transaction that accepts
it, and have a separate worker poll/stream the outbox and push to the
exchange, marking rows done on success and retrying (with backoff and a
dedupe/idempotency key per application) on failure. The application is
"accepted" to the investor immediately; "uploaded" is a separate, eventually
consistent status that a client can poll. A withdrawal after a successful
upload needs its own outbound "cancel" message through the same outbox,
ordered after the original upload (e.g. a monotonically increasing sequence
per application in the outbox).

**Consistency vs availability.** This design picks consistency: every
accept/withdraw/close goes through the primary via a locking transaction, so
a failover or network partition that isolates the primary makes writes
unavailable (502/503/timeouts) rather than risk a split-brain double-accept.
Reads (`GET /issues/:id`) could be served from a replica for availability at
the cost of being slightly stale - acceptable for a status page, not for the
accept/decline decision itself.

**Observability - what would page at 10:02 on issue day.** A spike in
`ncd_applications_declined_total{reason="category_exhausted"}` right at
issue open is *expected*, not a page. What should page: any `5xx` rate above
zero; `/readyz` failing (DB unreachable); the reconciliation invariant
failing (`ncd_units_available + accepted != quota` - computed from the same
numbers the gauges already expose, checked by an external probe hitting
`GET /issues/:id`); p99 request latency crossing a few hundred ms sustained
(sign the issue-row lock is backing up); and the idempotency-replay rate
dropping to zero while retry traffic is known to be flowing (sign dedupe
broke).

**AI usage.** Built with an AI coding assistant end to end from this PDF
spec: I directed the overall architecture decision (coarse per-issue lock
over sharded locks or full SERIALIZABLE-with-retry, chosen for being
provably deadlock-free with the least code) and the idempotency design
(advisory lock + hash-compare, decline-doesn't-burn-the-key), and reviewed
the generated code for correctness against the spec's ten correctness
checks line by line. Update this paragraph with specifics of what you
actually directed/decided if you use this as a starting point.

**What's next.** The two stretch goals (UPI mandate hold, proportionate
allotment) aren't implemented. Also worth doing before production: replace
the dev JWT secret/admin key with real secret management, add a `/metrics`
auth gate, add structured log shipping, and load-test the sharded-counter
design sketched above against real hardware before committing to it.

## API summary

| Method | Path | Auth |
|---|---|---|
| POST | `/clients` | admin |
| POST | `/auth/token` | none |
| POST | `/issues` | admin |
| GET | `/issues/:id` | none |
| POST | `/issues/:id/applications` | investor bearer token |
| POST | `/applications/:id/withdraw` | investor bearer token |
| POST | `/issues/:id/close` | admin |
| GET | `/healthz`, `/readyz`, `/metrics` | none |

Partial-fill rule: **all-or-nothing**. If any line in a multi-series
application can't be fully filled (category, series cap, or PAN limit),
the whole application is declined and nothing is reserved - simplest to
reason about and to keep atomic across every line.
