const express = require('express');
const crypto = require('crypto');
const { pool, withTransaction } = require('../db');
const { requireAdmin } = require('../auth');
const { recordCategoryAvailable, recordSeriesAvailable } = require('../metrics');

const router = express.Router();
const VALID_CATEGORIES = ['I', 'II', 'III', 'IV'];

// POST /clients (admin) - seed the client master.
router.post('/clients', requireAdmin, async (req, res, next) => {
  const { client_code, pan, category } = req.body || {};
  if (
    typeof client_code !== 'string' || !client_code ||
    typeof pan !== 'string' || !pan ||
    !VALID_CATEGORIES.includes(category)
  ) {
    return res.status(422).json({ error: 'invalid_input' });
  }
  try {
    await pool.query(
      `INSERT INTO clients (client_code, pan, category) VALUES ($1, $2, $3)
       ON CONFLICT (client_code) DO UPDATE SET pan = EXCLUDED.pan, category = EXCLUDED.category`,
      [client_code, pan, category]
    );
    res.status(201).json({ client_code, category });
  } catch (err) {
    next(err);
  }
});

// POST /issues (admin) - create an issue with its series and category quotas.
router.post('/issues', requireAdmin, async (req, res, next) => {
  const body = req.body || {};
  const { name, face_value_paise, min_units, series, categories } = body;

  if (
    typeof name !== 'string' || !name ||
    !Number.isInteger(face_value_paise) || face_value_paise <= 0 ||
    !Number.isInteger(min_units) || min_units <= 0 ||
    !Array.isArray(series) || series.length === 0 ||
    !Array.isArray(categories) || categories.length === 0
  ) {
    return res.status(422).json({ error: 'invalid_input' });
  }

  const seenSeries = new Set();
  for (const s of series) {
    if (typeof s.code !== 'string' || !s.code || seenSeries.has(s.code)) {
      return res.status(422).json({ error: 'invalid_input', detail: 'duplicate_or_missing_series_code' });
    }
    seenSeries.add(s.code);
    if (!Number.isInteger(s.cap_units) || s.cap_units <= 0) {
      return res.status(422).json({ error: 'invalid_input', detail: 'invalid_cap_units' });
    }
  }

  const seenCategories = new Set();
  for (const c of categories) {
    if (!VALID_CATEGORIES.includes(c.code) || seenCategories.has(c.code)) {
      return res.status(422).json({ error: 'invalid_input', detail: 'duplicate_or_invalid_category_code' });
    }
    seenCategories.add(c.code);
    if (!Number.isInteger(c.quota_units) || c.quota_units < 0) {
      return res.status(422).json({ error: 'invalid_input', detail: 'invalid_quota_units' });
    }
  }

  const issueId = crypto.randomUUID();
  try {
    await withTransaction(async (client) => {
      await client.query(
        `INSERT INTO issues (id, name, face_value_paise, min_units, status, next_sequence)
         VALUES ($1, $2, $3, $4, 'open', 1)`,
        [issueId, name, face_value_paise, min_units]
      );
      for (const s of series) {
        await client.query(
          `INSERT INTO series (issue_id, code, tenor_months, coupon_bps, frequency, cap_units, accepted_units)
           VALUES ($1, $2, $3, $4, $5, $6, 0)`,
          [issueId, s.code, s.tenor_months ?? null, s.coupon_bps ?? null, s.frequency ?? null, s.cap_units]
        );
      }
      for (const c of categories) {
        await client.query(
          `INSERT INTO categories (issue_id, code, quota_units, accepted_units, per_pan_limit_paise)
           VALUES ($1, $2, $3, 0, $4)`,
          [issueId, c.code, c.quota_units, c.per_pan_limit_paise ?? null]
        );
      }
    });

    for (const s of series) recordSeriesAvailable(issueId, s.code, s.cap_units);
    for (const c of categories) recordCategoryAvailable(issueId, c.code, c.quota_units);

    const issue = await loadIssueState(issueId);
    res.status(201).json(issue);
  } catch (err) {
    next(err);
  }
});

// GET /issues/:id - current reconciled state.
router.get('/issues/:id', async (req, res, next) => {
  try {
    const issue = await loadIssueState(req.params.id);
    if (!issue) return res.status(404).json({ error: 'not_found' });
    res.json(issue);
  } catch (err) {
    next(err);
  }
});

// POST /issues/:id/close (admin) - hard line: after this, no application or
// withdrawal succeeds. Idempotent (closing an already-closed issue is a 200,
// not an error) since re-issuing the admin action is harmless.
router.post('/issues/:id/close', requireAdmin, async (req, res, next) => {
  try {
    const result = await withTransaction(async (client) => {
      // This lock is the other half of the "hard line": every application
      // and withdrawal transaction takes this same row lock first, so close
      // can never race with them - whichever gets here first wins, and the
      // loser sees the already-updated status. See services/applicationService.js.
      const { rows } = await client.query(
        'SELECT status FROM issues WHERE id = $1 FOR UPDATE',
        [req.params.id]
      );
      if (rows.length === 0) return null;
      if (rows[0].status === 'open') {
        await client.query(
          "UPDATE issues SET status = 'closed', closed_at = now() WHERE id = $1",
          [req.params.id]
        );
      }
      return true;
    });
    if (result === null) return res.status(404).json({ error: 'not_found' });
    const issue = await loadIssueState(req.params.id);
    res.status(200).json(issue);
  } catch (err) {
    next(err);
  }
});

async function loadIssueState(issueId) {
  const issueRes = await pool.query(
    'SELECT id, name, face_value_paise, min_units, status, created_at, closed_at FROM issues WHERE id = $1',
    [issueId]
  );
  if (issueRes.rows.length === 0) return null;
  const issue = issueRes.rows[0];

  const catRes = await pool.query(
    `SELECT code, quota_units, accepted_units, per_pan_limit_paise
     FROM categories WHERE issue_id = $1 ORDER BY code`,
    [issueId]
  );
  const seriesRes = await pool.query(
    `SELECT code, tenor_months, coupon_bps, frequency, cap_units, accepted_units
     FROM series WHERE issue_id = $1 ORDER BY code`,
    [issueId]
  );

  return {
    id: issue.id,
    name: issue.name,
    face_value_paise: Number(issue.face_value_paise),
    min_units: Number(issue.min_units),
    status: issue.status,
    created_at: issue.created_at,
    closed_at: issue.closed_at,
    categories: catRes.rows.map((c) => ({
      code: c.code,
      quota_units: Number(c.quota_units),
      accepted_units: Number(c.accepted_units),
      available_units: Number(c.quota_units) - Number(c.accepted_units),
      per_pan_limit_paise: c.per_pan_limit_paise === null ? null : Number(c.per_pan_limit_paise),
    })),
    series: seriesRes.rows.map((s) => ({
      code: s.code,
      tenor_months: s.tenor_months,
      coupon_bps: s.coupon_bps,
      frequency: s.frequency,
      cap_units: Number(s.cap_units),
      accepted_units: Number(s.accepted_units),
      available_units: Number(s.cap_units) - Number(s.accepted_units),
    })),
  };
}

module.exports = { router, loadIssueState };
