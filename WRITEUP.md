# WRITEUP

## The atomic decision

Every `POST .../applications`, `POST .../withdraw` and `POST .../close` opens
one DB transaction that starts with `SELECT ... FROM issues WHERE id = $1 FOR
UPDATE` — a lock on the issue row, taken *first*, before anything else is
read or written. Because every one of these three operations takes that same
lock in that same position, only one of them can ever be inside its critical
section for a given issue at a time. That is the entire mechanism: it is
race-free because nothing else can be concurrently mutating category,
series or PAN-usage rows while you hold it, and it is deadlock-free because
there is nothing to deadlock against — no second transaction is ever in the
critical section to contend with.

Inside that section, the category, series and PAN-usage checks are still
implemented as guarded `UPDATE ... WHERE accepted_units + x <= quota
RETURNING ...` statements, and a multi-series request's series rows are
locked in a fixed order (sorted by series code) rather than request order.
Neither is strictly load-bearing given the coarse lock above, but both are
kept as defense in depth and because they're what makes the design still
correct if the lock were ever narrowed (see "Hot-row throughput").

This is the simplest of the three mechanisms the brief names ("a row lock on
the category counter", "serializable transaction with retries", or a single
coarse lock) — chosen specifically because it needs no retry loop and no
manual reasoning about lock ordering across rows. The cost is throughput:
every application for one issue is fully serialized through one row lock,
not just the ones competing for the same category.

## Idempotency

Keyed by `(client_code, issue_id, Idempotency-Key)`, stored in an
`idempotency_keys` table. A `pg_advisory_xact_lock` on that triple is taken
before anything else, so N concurrent requests with the same key queue up
one at a time instead of racing each other into the quota logic. The first
one through finds no row, runs the normal accept flow, and — only on
success, inside the same transaction — inserts the key row with a SHA-256
hash of the normalized (series-sorted) request body and the full `201`
response body. Every subsequent request with that key compares hashes: same
body → `200` + `Idempotent-Replay: true` header with the original response;
different body → `409 idempotency_conflict`. The advisory lock is
transaction-scoped, so it releases automatically on commit or rollback —
no expiry/cleanup job needed.

A **declined** attempt (`category_exhausted`, `issue_closed`, etc.) never
writes a key row, so the key isn't consumed — a legitimate retry later
(after a withdrawal frees capacity, say) can still succeed. Keys otherwise
live forever (no TTL); in production I'd add one (e.g. a day past issue
close) and a cleanup job.

## Close and withdraw races

`close` takes the same issue-row lock, in the same position, as apply and
withdraw. Its `UPDATE issues SET status = 'closed'` only becomes visible at
commit, and it holds the lock for its whole transaction — so any
application/withdrawal already past the lock acquisition is guaranteed to
commit *before* close's response can be returned, and any transaction still
waiting for the lock only gets it after close's write is visible, reads
`status = 'closed'`, and declines. There's no window where both proceed
concurrently, so no application can have a commit time after close's
response and no sequence number can be issued after it.

A withdraw releases units with a plain `UPDATE ... SET accepted_units =
accepted_units - n` *inside* that same lock, so nothing else can be
concurrently mutating the counter — `available` can never be pushed above
`quota` by a withdraw racing an accept.

## Hot-row throughput

Today: one issue = one lock = fully serial commits (unrelated reads are
unaffected). A transaction this short commits in low single-digit
milliseconds on commodity Postgres, which comfortably cleared the
concurrency levels tested here, but it is a hard ceiling — it does not get
better with more app instances or CPUs, only with a faster disk/WAL.

To raise it without giving up correctness: shard the category counter into
N sub-counters (e.g. 16), have each request hash to a shard and lock only
that shard's row instead of the whole issue. Keep `close` as a separate,
rarer operation that sets a `closed` flag read (not exclusively locked) by
in-flight shard transactions, with a short drain/barrier to let the last few
in-flight writers finish before the flag is trusted. This reintroduces the
deadlock-ordering problem for multi-series requests (fix: always lock
shards in a fixed global order, e.g. sorted by shard id, independent of
request order) and reintroduces rebalancing complexity if quotas change
live — which is why it isn't the default here.

## Downstream failure (design only)

Accepting an application and uploading it to the exchange can't be one
transaction — the exchange is a different system. The standard fix is a
transactional outbox: insert an `outbox` row for the application in the
*same* DB transaction that accepts it. A separate worker polls/streams the
outbox and pushes to the exchange, marking rows done on success and
retrying with backoff (and a dedupe key per application, since the exchange
side must also tolerate at-least-once delivery) on failure. The application
is "accepted" to the investor immediately; "uploaded" is a separate,
eventually-consistent status exposed for polling. A withdrawal after a
successful upload needs its own outbound "cancel" message through the same
outbox, ordered after the original upload (e.g. a monotonically increasing
per-application sequence in the outbox row).

## Consistency vs availability

This design picks consistency over availability for writes: every
accept/withdraw/close goes through the primary via a locking transaction, so
a failover or a network partition that isolates the primary makes writes
unavailable (timeouts/5xx at the proxy, not silent wrong answers) rather
than risk a split-brain double-accept on two primaries. Reads
(`GET /issues/:id`) could be served from a read replica for availability at
the cost of being slightly stale — fine for a status page, not for the
accept/decline decision itself, which always reads the primary under lock.

## Observability — what would page at 10:02 on issue day

A spike in `ncd_applications_declined_total{reason="category_exhausted"}`
right at issue open is *expected*, not a page. What should page: any
non-zero `5xx` rate; `/readyz` failing (DB unreachable); the reconciliation
invariant breaking (`available + accepted != quota`, checked by an external
probe against `GET /issues/:id` using the same numbers the gauges expose);
p99 request latency crossing a few hundred milliseconds sustained (the
issue-row lock backing up); and the idempotent-replay rate dropping to zero
while retry traffic is known to be flowing (a sign dedupe silently broke).