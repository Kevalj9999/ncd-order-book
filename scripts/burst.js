#!/usr/bin/env node
/**
 * One-command burst test.
 *
 * Usage:
 *   node scripts/burst.js [BASE_URL]
 *   BASE_URL=https://your-app.example.com node scripts/burst.js
 *
 * Env overrides (all optional):
 *   ADMIN_KEY            (default: dev-admin-key - matches docker-compose.yml)
 *   NUM_CLIENTS          (default: 800)   distinct-PAN Category IV clients
 *   SHARED_PAN_PAIRS     (default: 20)    PANs that get TWO client codes each,
 *                                         used to hammer the per-PAN limit
 *   CATEGORY_IV_QUOTA    (default: 4000)  units - kept well below total demand
 *   CONCURRENCY          (default: 150)   max in-flight requests at once
 *   RETRY_FRACTION       (default: 0.1)   fraction of applications re-sent
 *                                         with the same Idempotency-Key
 *   CLOSE_AT_FRACTION    (default: 0.7)   fire /close after this fraction of
 *                                         application requests have been issued
 *
 * Prints: outcome distribution, 5xx count, p50/p99 latency, and the final
 * per-category/per-series reconciliation pulled from GET /issues/:id.
 */

const BASE_URL = process.argv[2] || process.env.BASE_URL || 'http://localhost:3000';
const ADMIN_KEY = process.env.ADMIN_KEY || 'dev-admin-key';
const NUM_CLIENTS = Number(process.env.NUM_CLIENTS || 800);
const SHARED_PAN_PAIRS = Number(process.env.SHARED_PAN_PAIRS || 20);
const CATEGORY_IV_QUOTA = Number(process.env.CATEGORY_IV_QUOTA || 4000);
const CONCURRENCY = Number(process.env.CONCURRENCY || 150);
const RETRY_FRACTION = Number(process.env.RETRY_FRACTION || 0.1);
const CLOSE_AT_FRACTION = Number(process.env.CLOSE_AT_FRACTION || 0.7);

function randomPan(i) {
  const letters = () => String.fromCharCode(65 + Math.floor(Math.random() * 26));
  return `${letters()}${letters()}${letters()}${letters()}${letters()}${String(1000 + (i % 9000)).padStart(4, '0')}${letters()}`;
}

async function withConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  async function runner() {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await worker(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, runner));
  return results;
}

async function timedFetch(url, options) {
  const start = Date.now();
  try {
    const res = await fetch(url, options);
    const ms = Date.now() - start;
    let json = null;
    try {
      json = await res.json();
    } catch (_) {
      // no body
    }
    return { status: res.status, json, ms };
  } catch (err) {
    return { status: 0, json: null, ms: Date.now() - start, error: err.message };
  }
}

function percentile(sortedArr, p) {
  if (sortedArr.length === 0) return 0;
  const idx = Math.min(sortedArr.length - 1, Math.floor((p / 100) * sortedArr.length));
  return sortedArr[idx];
}

async function main() {
  console.log(`Target: ${BASE_URL}`);
  console.log(`Clients: ${NUM_CLIENTS} distinct-PAN + ${SHARED_PAN_PAIRS} shared-PAN pairs`);
  console.log(`Category IV quota: ${CATEGORY_IV_QUOTA} units\n`);

  // 1. Create the issue.
  const issueRes = await timedFetch(`${BASE_URL}/issues`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Admin-Key': ADMIN_KEY },
    body: JSON.stringify({
      name: `BURST-${Date.now()}`,
      face_value_paise: 100000,
      min_units: 10,
      series: [
        { code: 'S1', tenor_months: 24, coupon_bps: 910, frequency: 'annual', cap_units: 3000 },
        { code: 'S2', tenor_months: 36, coupon_bps: 935, frequency: 'monthly', cap_units: 3000 },
        { code: 'S3', tenor_months: 60, coupon_bps: 975, frequency: 'annual', cap_units: 3000 },
      ],
      categories: [
        { code: 'I', quota_units: 2000 },
        { code: 'II', quota_units: 2000 },
        { code: 'III', quota_units: 4000 },
        { code: 'IV', quota_units: CATEGORY_IV_QUOTA, per_pan_limit_paise: 1000000000 },
      ],
    }),
  });
  if (issueRes.status !== 201) {
    console.error('Failed to create issue:', issueRes.status, issueRes.json);
    process.exit(1);
  }
  const issueId = issueRes.json.id;
  console.log(`Issue created: ${issueId}`);

  // 2. Seed clients: distinct-PAN Category IV investors...
  const clients = [];
  for (let i = 0; i < NUM_CLIENTS; i += 1) {
    clients.push({ client_code: `BC${i}`, pan: randomPan(i), category: 'IV' });
  }
  // ...plus shared-PAN pairs (one PAN, two client codes) to stress the
  // per-PAN limit under concurrency.
  const sharedPairs = [];
  for (let i = 0; i < SHARED_PAN_PAIRS; i += 1) {
    const pan = randomPan(100000 + i);
    const a = { client_code: `SP${i}A`, pan, category: 'IV' };
    const b = { client_code: `SP${i}B`, pan, category: 'IV' };
    clients.push(a, b);
    sharedPairs.push([a, b]);
  }

  console.log(`Seeding ${clients.length} clients...`);
  await withConcurrency(clients, CONCURRENCY, async (c) => {
    await timedFetch(`${BASE_URL}/clients`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Admin-Key': ADMIN_KEY },
      body: JSON.stringify(c),
    });
  });

  console.log('Fetching tokens...');
  const tokens = {};
  await withConcurrency(clients, CONCURRENCY, async (c) => {
    const r = await timedFetch(`${BASE_URL}/auth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_code: c.client_code }),
    });
    if (r.json && r.json.token) tokens[c.client_code] = r.json.token;
  });

  // 3. Build the application task list.
  // Plain stampede: every distinct-PAN client applies once, alternating the
  // order of series in the request body (S1,S2,S3 vs S3,S2,S1) to exercise
  // lock-order symmetry. ~RETRY_FRACTION of them are additionally re-sent
  // with the same Idempotency-Key, fired concurrently with the original.
  const tasks = [];
  clients.slice(0, NUM_CLIENTS).forEach((c, i) => {
    const units = [10, 20, 10];
    const linesForward = [
      { series: 'S1', units: units[0] },
      { series: 'S2', units: units[1] },
      { series: 'S3', units: units[2] },
    ];
    const lines = i % 2 === 0 ? linesForward : [...linesForward].reverse();
    const idemKey = `apply-${c.client_code}`;
    tasks.push({ client: c, lines, idemKey });
    if (Math.random() < RETRY_FRACTION) {
      tasks.push({ client: c, lines, idemKey }); // deliberate retry, same key+body
    }
  });

  // Shared-PAN stress: each member of each pair fires several ~1-lakh
  // applications in parallel. With a 10-lakh per-PAN limit, at most 10
  // of these (across BOTH client codes sharing the PAN) should succeed.
  // face_value_paise is 100000 (=Rs.1000/unit), so 100 units = Rs.1,00,000 -
  // with a Rs.10,00,000 per-PAN limit, at most 10 such applications across
  // the pair should be accepted.
  sharedPairs.forEach(([a, b], i) => {
    for (let k = 0; k < 8; k += 1) {
      tasks.push({ client: a, lines: [{ series: 'S1', units: 100 }], idemKey: `pan-${i}-a-${k}` });
      tasks.push({ client: b, lines: [{ series: 'S1', units: 100 }], idemKey: `pan-${i}-b-${k}` });
    }
  });

  // Shuffle so retries/pan-stress interleave with the main stampede rather
  // than running as a separate tail phase.
  for (let i = tasks.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [tasks[i], tasks[j]] = [tasks[j], tasks[i]];
  }

  console.log(`Firing ${tasks.length} application requests (concurrency ${CONCURRENCY})...`);
  const closeAtIndex = Math.floor(tasks.length * CLOSE_AT_FRACTION);
  let fired = 0;
  let closeFired = false;
  const latencies = [];
  const outcomes = {}; // status/reason -> count
  let serverErrors = 0;

  const results = await withConcurrency(tasks, CONCURRENCY, async (task) => {
    const myIndex = fired++;
    if (myIndex === closeAtIndex && !closeFired) {
      closeFired = true;
      timedFetch(`${BASE_URL}/issues/${issueId}/close`, {
        method: 'POST',
        headers: { 'X-Admin-Key': ADMIN_KEY },
      }).then((r) => console.log(`\n[mid-burst] close -> ${r.status}`));
    }
    const token = tokens[task.client.client_code];
    const r = await timedFetch(`${BASE_URL}/issues/${issueId}/applications`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        'Idempotency-Key': task.idemKey,
      },
      body: JSON.stringify({ lines: task.lines }),
    });
    latencies.push(r.ms);
    const key = r.status >= 500 || r.status === 0
      ? `5xx/${r.status}`
      : r.json && r.json.error
        ? `${r.status}:${r.json.error}`
        : `${r.status}:ok`;
    outcomes[key] = (outcomes[key] || 0) + 1;
    if (r.status === 0 || r.status >= 500) serverErrors += 1;
    return r;
  });

  if (!closeFired) {
    await timedFetch(`${BASE_URL}/issues/${issueId}/close`, {
      method: 'POST',
      headers: { 'X-Admin-Key': ADMIN_KEY },
    });
  }

  latencies.sort((a, b) => a - b);

  console.log('\n--- Outcome distribution ---');
  Object.entries(outcomes).sort().forEach(([k, v]) => console.log(`${k.padEnd(28)} ${v}`));
  console.log(`\n5xx / network errors: ${serverErrors}`);
  console.log(`p50 latency: ${percentile(latencies, 50)} ms`);
  console.log(`p99 latency: ${percentile(latencies, 99)} ms`);

  // 4. Final reconciliation.
  const finalState = await timedFetch(`${BASE_URL}/issues/${issueId}`, { method: 'GET' });
  console.log('\n--- Reconciliation (GET /issues/:id) ---');
  let allGood = true;
  for (const c of finalState.json.categories) {
    const ok = c.available_units + c.accepted_units === c.quota_units && c.available_units >= 0;
    allGood = allGood && ok;
    console.log(
      `category ${c.code}: quota=${c.quota_units} accepted=${c.accepted_units} available=${c.available_units} ${ok ? 'OK' : 'MISMATCH'}`
    );
  }
  for (const s of finalState.json.series) {
    const ok = s.available_units + s.accepted_units === s.cap_units && s.available_units >= 0;
    allGood = allGood && ok;
    console.log(
      `series   ${s.code}: cap=${s.cap_units} accepted=${s.accepted_units} available=${s.available_units} ${ok ? 'OK' : 'MISMATCH'}`
    );
  }
  console.log(`\nReconciliation: ${allGood ? 'PASS' : 'FAIL'}`);
  console.log(`Issue status: ${finalState.json.status}`);

  if (serverErrors > 0 || !allGood) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
