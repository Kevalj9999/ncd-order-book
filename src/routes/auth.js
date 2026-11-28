const express = require('express');
const { pool } = require('../db');
const { signClientToken } = require('../auth');

const router = express.Router();

// POST /auth/token - issue a bearer token for a known client_code.
// Not admin-protected: this stands in for whatever real login flow (OTP,
// password, SSO) would sit in front of a real deployment. The token's
// subject is just the client_code; every other field (pan, category) is
// always re-read from the client master on each authenticated request.
router.post('/auth/token', async (req, res, next) => {
  const { client_code } = req.body || {};
  if (typeof client_code !== 'string' || !client_code) {
    return res.status(422).json({ error: 'invalid_input' });
  }
  try {
    const { rows } = await pool.query(
      'SELECT client_code FROM clients WHERE client_code = $1',
      [client_code]
    );
    if (rows.length === 0) {
      return res.status(404).json({ error: 'not_found' });
    }
    const token = signClientToken(client_code);
    res.status(201).json({ token });
  } catch (err) {
    next(err);
  }
});

module.exports = { router };
