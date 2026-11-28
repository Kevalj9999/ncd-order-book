const express = require('express');
const { requireClient } = require('../auth');
const { applyToIssue, withdrawApplication } = require('../services/applicationService');

const router = express.Router();

// POST /issues/:id/applications
router.post('/issues/:id/applications', requireClient, async (req, res, next) => {
  const idempotencyKey = req.header('Idempotency-Key') || null;
  const lines = (req.body || {}).lines;

  try {
    const result = await applyToIssue({
      issueId: req.params.id,
      client: req.client,
      lines,
      idempotencyKey,
    });

    res.locals.clientCode = req.client.client_code;
    res.locals.outcome = result.body && result.body.error ? result.body.error : 'accepted';

    if (result.headers) {
      for (const [k, v] of Object.entries(result.headers)) res.set(k, v);
    }
    res.status(result.status).json(result.body);
  } catch (err) {
    next(err);
  }
});

// POST /applications/:id/withdraw
router.post('/applications/:id/withdraw', requireClient, async (req, res, next) => {
  try {
    const result = await withdrawApplication({
      applicationId: req.params.id,
      clientCode: req.client.client_code,
    });
    res.locals.clientCode = req.client.client_code;
    res.locals.outcome = result.body && result.body.error ? result.body.error : 'withdrawn';
    res.status(result.status).json(result.body);
  } catch (err) {
    next(err);
  }
});

module.exports = { router };
