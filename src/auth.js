const jwt = require('jsonwebtoken');
const { pool } = require('./db');

const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret-change-me';

function signClientToken(clientCode) {
  return jwt.sign({ sub: clientCode }, JWT_SECRET, { expiresIn: '12h' });
}

// Masks a PAN for responses/logs: keep first 3 and last 3 chars, blank the
// middle. e.g. ABCDE1234F -> ABCXXXX34F. Never log or return a raw PAN.
function maskPan(pan) {
  if (!pan || pan.length < 6) return 'XXXXXXXXXX';
  return `${pan.slice(0, 3)}XXXX${pan.slice(-3)}`;
}

// Admin endpoints: static key from env, sent as X-Admin-Key.
function requireAdmin(req, res, next) {
  const key = req.header('X-Admin-Key');
  if (!key || key !== process.env.ADMIN_KEY) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  next();
}

// Investor endpoints: bearer JWT whose subject is the client_code. We look
// the client up fresh from the DB each time (cheap single-row PK lookup) so
// identity, PAN and category always come from the client master, never from
// the request body - per spec, any client_code/pan/category in the body is
// ignored entirely.
async function requireClient(req, res, next) {
  const header = req.header('Authorization') || '';
  const match = header.match(/^Bearer (.+)$/);
  if (!match) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  let payload;
  try {
    payload = jwt.verify(match[1], JWT_SECRET);
  } catch (err) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  try {
    const { rows } = await pool.query(
      'SELECT client_code, pan, category FROM clients WHERE client_code = $1',
      [payload.sub]
    );
    if (rows.length === 0) {
      return res.status(401).json({ error: 'unauthorized' });
    }
    req.client = rows[0];
    next();
  } catch (err) {
    next(err);
  }
}

module.exports = { signClientToken, maskPan, requireAdmin, requireClient };
