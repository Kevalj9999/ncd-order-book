const client = require('prom-client');

const register = new client.Registry();
client.collectDefaultMetrics({ register });

const applicationsAccepted = new client.Counter({
  name: 'ncd_applications_accepted_total',
  help: 'Total accepted applications',
  labelNames: ['issue', 'category'],
  registers: [register],
});

const applicationsDeclined = new client.Counter({
  name: 'ncd_applications_declined_total',
  help: 'Total declined/replayed application attempts',
  labelNames: ['issue', 'reason'],
  registers: [register],
});

const unitsAvailable = new client.Gauge({
  name: 'ncd_units_available',
  help: 'Units remaining in a category quota',
  labelNames: ['issue', 'category'],
  registers: [register],
});

const seriesUnitsAvailable = new client.Gauge({
  name: 'ncd_series_units_available',
  help: 'Units remaining under a series cap',
  labelNames: ['issue', 'series'],
  registers: [register],
});

const withdrawalsTotal = new client.Counter({
  name: 'ncd_withdrawals_total',
  help: 'Total successful withdrawals',
  labelNames: ['issue'],
  registers: [register],
});

const httpDuration = new client.Histogram({
  name: 'http_request_duration_seconds',
  help: 'HTTP request latency',
  labelNames: ['route', 'method', 'status'],
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5],
  registers: [register],
});

// Convenience: set both the category gauge and (optionally) the series
// gauges after any mutation, from values already in hand (we always have
// quota/accepted/cap figures right after an UPDATE...RETURNING, so this
// never needs an extra query).
function recordCategoryAvailable(issueId, categoryCode, availableUnits) {
  unitsAvailable.set({ issue: issueId, category: categoryCode }, availableUnits);
}

function recordSeriesAvailable(issueId, seriesCode, availableUnits) {
  seriesUnitsAvailable.set({ issue: issueId, series: seriesCode }, availableUnits);
}

module.exports = {
  register,
  applicationsAccepted,
  applicationsDeclined,
  unitsAvailable,
  seriesUnitsAvailable,
  withdrawalsTotal,
  httpDuration,
  recordCategoryAvailable,
  recordSeriesAvailable,
};
