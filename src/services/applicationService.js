const crypto = require('crypto');
const { pool, withTransaction } = require('../db');
const { maskPan } = require('../auth');
const metrics = require('../metrics');

// --- validation helpers (cheap, outside any transaction) -------------------

async function loadIssueMeta(issueId) {
  const issueRows = await pool.query(
    'SELECT id, status, min_units, face_value_paise FROM issues WHERE id = $1',
    [issueId]
  );
  if (issueRows.rows.length === 0) return null;
  const seriesRows = await pool.query('SELECT code FROM series WHERE issue_id = $1', [issueId]);
  return {
    issue: issueRows.rows[0],
    seriesCodes: new Set(seriesRows.rows.map((r) => r.code)),
  };
}

// Validates the request shape and business minimums that never depend on
// concurrent state (unknown series, below min_units, duplicate series,
// negative/non-integer units). Capacity checks happen later, under lock.
function validateLines(lines, meta) {
  if (!Array.isArray(lines) || lines.length === 0) {
    return { ok: false, status: 422, body: { error: 'invalid_input', detail: 'lines_required' } };
  }
  const seen = new Set();
  let totalUnits = 0;
  for (const line of lines) {
    if (!line || typeof line.series !== 'string') {
      return { ok: false, status: 422, body: { error: 'invalid_input', detail: 'bad_line' } };
    }
    if (seen.has(line.series)) {
      return { ok: false, status: 422, body: { error: 'invalid_input', detail: 'duplicate_series' } };
    }
    seen.add(line.series);
    if (!meta.seriesCodes.has(line.series)) {
      return { ok: false, status: 422, body: { error: 'invalid_input', detail: 'unknown_series' } };
    }
    if (!Number.isInteger(line.units) || line.units <= 0) {
      return { ok: false, status: 422, body: { error: 'invalid_input', detail: 'invalid_units' } };
    }
    totalUnits += line.units;
  }
  if (totalUnits < meta.issue.min_units) {
    return { ok: false, status: 422, body: { error: 'invalid_input', detail: 'below_min_units' } };
  }
  return { ok: true, totalUnits };
}

function canonicalHash(lines) {
  const sorted = [...lines].map((l) => ({ series: l.series, units: l.units }))
    .sort((a, b) => (a.series < b.series ? -1 : a.series > b.series ? 1 : 0));
  return crypto.createHash('sha256').update(JSON.stringify(sorted)).digest('hex');
}

function advisoryLockKey(parts) {
  // hashtext() is Postgres-side (see query below); here we just build the
  // string key. Scoping by client_code + issue + idempotency key means two
  // different clients (or issues) never contend on the same lock.
  return parts.join(':');
}

// --- apply -------------------------------------------------------------

// Returns { status, body, headers? }. Never throws for domain-level outcomes
// (422/401/404/409) - only infrastructure errors (DB down, etc.) propagate.
async function applyToIssue({ issueId, client, lines, idempotencyKey }) {
  const meta = await loadIssueMeta(issueId);
  if (!meta) return { status: 404, body: { error: 'not_found' } };

  const validation = validateLines(lines, meta);
  if (!validation.ok) return validation;

  const { totalUnits } = validation;
  const amountPaise = totalUnits * Number(meta.issue.face_value_paise);
  const requestHash = canonicalHash(lines);
  const lockKey = advisoryLockKey([client.client_code, issueId, idempotencyKey || '']);

  return withTransaction(async (db) => {
    if (idempotencyKey) {
      await db.query('SELECT pg_advisory_xact_lock(hashtext($1)::bigint)', [lockKey]);
      const existing = await db.query(
        `SELECT request_hash, response_status, response_body FROM idempotency_keys
         WHERE client_code = $1 AND issue_id = $2 AND idempotency_key = $3`,
        [client.client_code, issueId, idempotencyKey]
      );
      if (existing.rows.length > 0) {
        const row = existing.rows[0];
        if (row.request_hash !== requestHash) {
          metrics.applicationsDeclined.inc({ issue: issueId, reason: 'idempotency_conflict' });
          return { status: 409, body: { error: 'idempotency_conflict' } };
        }
        metrics.applicationsDeclined.inc({ issue: issueId, reason: 'idempotent_replay' });
        return {
          status: 200,
          body: row.response_body,
          headers: { 'Idempotent-Replay': 'true' },
          replay: true,
        };
      }
    }

    // Single coarse lock for the whole issue. Holding it for the duration of
    // this transaction makes every other check below trivially race-free and
    // trivially deadlock-free (only one application/withdraw/close per issue
    // is ever "inside" the critical section at a time) at the cost of
    // serializing all applications on one issue through one lock. See
    // README "Hot-row throughput" for the scaling discussion.
    const issueRows = await db.query(
      'SELECT status, next_sequence FROM issues WHERE id = $1 FOR UPDATE',
      [issueId]
    );
    if (issueRows.rows.length === 0) return { status: 404, body: { error: 'not_found' } };
    if (issueRows.rows[0].status !== 'open') {
      return declined(db, issueId, 'issue_closed', { status: 409, body: { error: 'issue_closed' } });
    }

    const catRows = await db.query(
      `SELECT accepted_units, quota_units, per_pan_limit_paise FROM categories
       WHERE issue_id = $1 AND code = $2 FOR UPDATE`,
      [issueId, client.category]
    );
    if (catRows.rows.length === 0) {
      return declined(db, issueId, 'category_exhausted', { status: 409, body: { error: 'category_exhausted' } });
    }
    const cat = catRows.rows[0];
    if (Number(cat.accepted_units) + totalUnits > Number(cat.quota_units)) {
      return declined(db, issueId, 'category_exhausted', { status: 409, body: { error: 'category_exhausted' } });
    }

    // Lock series rows in a fixed order (sorted by code) - belt-and-braces
    // determinism on top of the issue-level lock above, in case this logic
    // is ever lifted out from under that coarser lock.
    const sortedLines = [...lines].sort((a, b) => (a.series < b.series ? -1 : 1));
    const seriesState = {};
    for (const line of sortedLines) {
      const sRows = await db.query(
        'SELECT accepted_units, cap_units FROM series WHERE issue_id = $1 AND code = $2 FOR UPDATE',
        [issueId, line.series]
      );
      const s = sRows.rows[0];
      if (Number(s.accepted_units) + line.units > Number(s.cap_units)) {
        return declined(db, issueId, 'series_exhausted', {
          status: 409,
          body: { error: 'series_exhausted', series: line.series },
        });
      }
      seriesState[line.series] = s;
    }

    if (cat.per_pan_limit_paise !== null) {
      const panRows = await db.query(
        `SELECT used_paise FROM pan_usage WHERE issue_id = $1 AND pan = $2 AND category = $3 FOR UPDATE`,
        [issueId, client.pan, client.category]
      );
      const usedPaise = panRows.rows.length > 0 ? Number(panRows.rows[0].used_paise) : 0;
      if (usedPaise + amountPaise > Number(cat.per_pan_limit_paise)) {
        return declined(db, issueId, 'pan_limit_exceeded', { status: 409, body: { error: 'pan_limit_exceeded' } });
      }
    }

    // All checks passed - commit the decision.
    await db.query(
      'UPDATE categories SET accepted_units = accepted_units + $1 WHERE issue_id = $2 AND code = $3',
      [totalUnits, issueId, client.category]
    );
    metrics.recordCategoryAvailable(issueId, client.category, Number(cat.quota_units) - Number(cat.accepted_units) - totalUnits);

    for (const line of lines) {
      await db.query(
        'UPDATE series SET accepted_units = accepted_units + $1 WHERE issue_id = $2 AND code = $3',
        [line.units, issueId, line.series]
      );
      const s = seriesState[line.series];
      metrics.recordSeriesAvailable(issueId, line.series, Number(s.cap_units) - Number(s.accepted_units) - line.units);
    }

    if (cat.per_pan_limit_paise !== null) {
      await db.query(
        `INSERT INTO pan_usage (issue_id, pan, category, used_paise) VALUES ($1, $2, $3, $4)
         ON CONFLICT (issue_id, pan, category) DO UPDATE SET used_paise = pan_usage.used_paise + $4`,
        [issueId, client.pan, client.category, amountPaise]
      );
    }

    const seqRows = await db.query(
      'UPDATE issues SET next_sequence = next_sequence + 1 WHERE id = $1 RETURNING next_sequence - 1 AS seq',
      [issueId]
    );
    const sequenceNo = Number(seqRows.rows[0].seq);

    const applicationId = crypto.randomUUID();
    await db.query(
      `INSERT INTO applications (id, issue_id, client_code, pan, category, status, total_units, amount_paise, sequence_no)
       VALUES ($1, $2, $3, $4, $5, 'accepted', $6, $7, $8)`,
      [applicationId, issueId, client.client_code, client.pan, client.category, totalUnits, amountPaise, sequenceNo]
    );
    for (const line of lines) {
      await db.query(
        'INSERT INTO application_lines (application_id, series_code, units) VALUES ($1, $2, $3)',
        [applicationId, line.series, line.units]
      );
    }

    const responseBody = {
      application_id: applicationId,
      issue_id: issueId,
      client_code: client.client_code,
      pan_masked: maskPan(client.pan),
      category: client.category,
      lines: lines.map((l) => ({ series: l.series, units: l.units })),
      total_units: totalUnits,
      amount_paise: amountPaise,
      sequence_no: sequenceNo,
      status: 'accepted',
    };

    if (idempotencyKey) {
      await db.query(
        `INSERT INTO idempotency_keys (client_code, issue_id, idempotency_key, request_hash, application_id, response_status, response_body)
         VALUES ($1, $2, $3, $4, $5, 201, $6)`,
        [client.client_code, issueId, idempotencyKey, requestHash, applicationId, JSON.stringify(responseBody)]
      );
    }

    metrics.applicationsAccepted.inc({ issue: issueId, category: client.category });
    return { status: 201, body: responseBody };
  });
}

async function declined(db, issueId, reason, result) {
  metrics.applicationsDeclined.inc({ issue: issueId, reason });
  return result;
}

// --- withdraw ------------------------------------------------------------

async function withdrawApplication({ applicationId, clientCode }) {
  const lookup = await pool.query('SELECT issue_id FROM applications WHERE id = $1', [applicationId]);
  if (lookup.rows.length === 0) return { status: 404, body: { error: 'not_found' } };
  const issueId = lookup.rows[0].issue_id;

  return withTransaction(async (db) => {
    // Same global issue lock as applyToIssue(), acquired first, so close()
    // can never race a withdraw either.
    const issueRows = await db.query('SELECT status FROM issues WHERE id = $1 FOR UPDATE', [issueId]);
    if (issueRows.rows.length === 0) return { status: 404, body: { error: 'not_found' } };

    const appRows = await db.query('SELECT * FROM applications WHERE id = $1 FOR UPDATE', [applicationId]);
    if (appRows.rows.length === 0) return { status: 404, body: { error: 'not_found' } };
    const app = appRows.rows[0];

    if (app.client_code !== clientCode) {
      // Not the owner: answer exactly as if it doesn't exist.
      return { status: 404, body: { error: 'not_found' } };
    }
    if (issueRows.rows[0].status !== 'open') {
      return { status: 409, body: { error: 'issue_closed' } };
    }
    if (app.status === 'withdrawn') {
      return { status: 409, body: { error: 'already_withdrawn' } };
    }

    const lineRows = await db.query(
      'SELECT series_code, units FROM application_lines WHERE application_id = $1',
      [applicationId]
    );

    await db.query(
      'UPDATE categories SET accepted_units = accepted_units - $1 WHERE issue_id = $2 AND code = $3',
      [Number(app.total_units), issueId, app.category]
    );
    for (const line of lineRows.rows) {
      await db.query(
        'UPDATE series SET accepted_units = accepted_units - $1 WHERE issue_id = $2 AND code = $3',
        [Number(line.units), issueId, line.series_code]
      );
    }

    const catRows = await db.query(
      'SELECT per_pan_limit_paise FROM categories WHERE issue_id = $1 AND code = $2',
      [issueId, app.category]
    );
    if (catRows.rows[0] && catRows.rows[0].per_pan_limit_paise !== null) {
      await db.query(
        `UPDATE pan_usage SET used_paise = used_paise - $1
         WHERE issue_id = $2 AND pan = $3 AND category = $4`,
        [Number(app.amount_paise), issueId, app.pan, app.category]
      );
    }

    await db.query(
      "UPDATE applications SET status = 'withdrawn', withdrawn_at = now() WHERE id = $1",
      [applicationId]
    );

    metrics.withdrawalsTotal.inc({ issue: issueId });

    // Refresh gauges for the categories/series touched (fire-and-forget
    // reads outside the lock are fine here - we already committed).
    refreshAvailabilityGauges(issueId, app.category, lineRows.rows.map((l) => l.series_code)).catch(() => {});

    return {
      status: 200,
      body: {
        application_id: applicationId,
        issue_id: issueId,
        status: 'withdrawn',
      },
    };
  });
}

async function refreshAvailabilityGauges(issueId, categoryCode, seriesCodes) {
  const catRows = await pool.query(
    'SELECT quota_units, accepted_units FROM categories WHERE issue_id = $1 AND code = $2',
    [issueId, categoryCode]
  );
  if (catRows.rows[0]) {
    metrics.recordCategoryAvailable(
      issueId,
      categoryCode,
      Number(catRows.rows[0].quota_units) - Number(catRows.rows[0].accepted_units)
    );
  }
  for (const code of seriesCodes) {
    const sRows = await pool.query(
      'SELECT cap_units, accepted_units FROM series WHERE issue_id = $1 AND code = $2',
      [issueId, code]
    );
    if (sRows.rows[0]) {
      metrics.recordSeriesAvailable(issueId, code, Number(sRows.rows[0].cap_units) - Number(sRows.rows[0].accepted_units));
    }
  }
}

module.exports = { applyToIssue, withdrawApplication };
