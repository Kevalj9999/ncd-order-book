const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

// A deliberately small pool. Every application/withdraw/close transaction
// takes a lock on its issue's row for the full transaction (see
// services/applicationService.js), so only one of them per issue can ever be
// doing useful work at a time anyway. A small pool just means excess
// concurrent requests queue in Node (cheap) instead of piling up as open
// Postgres connections (expensive). Raise DB_POOL_SIZE if you have several
// issues open concurrently and want cross-issue parallelism.
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: Number(process.env.DB_POOL_SIZE || 20),
});

async function migrate() {
  const schema = fs.readFileSync(path.join(__dirname, '..', 'db', 'schema.sql'), 'utf8');
  await pool.query(schema);
}

// Runs `fn(client)` inside a BEGIN/COMMIT, rolling back on throw.
async function withTransaction(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (_) {
      // ignore rollback errors
    }
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { pool, migrate, withTransaction };
