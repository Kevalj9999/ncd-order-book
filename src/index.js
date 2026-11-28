require('dotenv').config();
const crypto = require('crypto');
const express = require('express');

const logger = require('./logger');
const { pool, migrate } = require('./db');
const metrics = require('./metrics');
const { router: adminRouter } = require('./routes/admin');
const { router: authRouter } = require('./routes/auth');
const { router: applicationsRouter } = require('./routes/applications');

const app = express();
app.use(express.json());

// Request id + structured JSON access log + latency histogram, all in one
// place so every route gets them for free.
app.use((req, res, next) => {
  const requestId = req.header('X-Request-Id') || crypto.randomUUID();
  req.id = requestId;
  res.set('X-Request-Id', requestId);
  const start = process.hrtime.bigint();

  res.on('finish', () => {
    const durationSec = Number(process.hrtime.bigint() - start) / 1e9;
    const route = (req.route && `${req.baseUrl}${req.route.path}`) || req.path;
    metrics.httpDuration.observe({ route, method: req.method, status: res.statusCode }, durationSec);

    logger.info({
      request_id: requestId,
      method: req.method,
      path: req.path,
      status: res.statusCode,
      duration_ms: Math.round(durationSec * 1000),
      client_code: res.locals.clientCode || undefined,
      outcome: res.locals.outcome || undefined,
      // Never log pan or authorization - see src/logger.js redact list too.
    }, 'request');
  });

  next();
});

app.get('/healthz', (req, res) => {
  res.json({ status: 'ok' });
});

app.get('/readyz', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ status: 'ready' });
  } catch (err) {
    res.status(503).json({ status: 'not_ready', error: err.message });
  }
});

app.get('/metrics', async (req, res) => {
  res.set('Content-Type', metrics.register.contentType);
  res.send(await metrics.register.metrics());
});

app.use(adminRouter);
app.use(authRouter);
app.use(applicationsRouter);

app.use((req, res) => {
  res.status(404).json({ error: 'not_found' });
});

// Central error handler: anything that reaches here is an infrastructure
// failure (bad DB connection, programming error), never a domain decline -
// those are returned as normal 4xx responses by the route handlers. We log
// the full error server-side but only ever return a generic 500 body.
app.use((err, req, res, next) => {
  logger.error({ request_id: req.id, err: err.message, stack: err.stack }, 'unhandled_error');
  res.status(500).json({ error: 'internal_error' });
});

const PORT = process.env.PORT || 3000;

async function start() {
  // Small retry loop: in docker-compose the app can start a beat before
  // Postgres is accepting connections even with a healthcheck dependency.
  const maxAttempts = 20;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await migrate();
      break;
    } catch (err) {
      if (attempt === maxAttempts) throw err;
      logger.warn({ attempt, err: err.message }, 'db_not_ready_retrying');
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  app.listen(PORT, () => {
    logger.info({ port: PORT }, 'server_started');
  });
}

start().catch((err) => {
  logger.error({ err: err.message, stack: err.stack }, 'startup_failed');
  process.exit(1);
});

module.exports = app;
