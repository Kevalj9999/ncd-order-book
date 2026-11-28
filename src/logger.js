const pino = require('pino');

const logger = pino({
  level: process.env.LOG_LEVEL || 'info',
  redact: {
    // Defense in depth: even if a field named pan/token slips into a log
    // call, pino will redact it rather than print it verbatim. We also
    // never pass raw PAN or tokens into log calls in the first place -
    // see maskPan() in src/auth.js.
    paths: ['pan', 'token', 'authorization', '*.pan', '*.token'],
    censor: '[redacted]',
  },
});

module.exports = logger;
