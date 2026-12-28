/**
 * Sends webhooks at a fixed rate and prints one JSON line with the result.
 *
 * It is "open loop": requests start on schedule whether or not earlier ones have been answered.
 * A slow receiver therefore shows up as higher latency instead of quietly lowering the rate.
 *
 *   TARGET_URL=http://localhost:4040 RATE_PER_MIN=6000 DURATION_S=60 node docker/load-generator.js
 *
 * No dependencies, so it runs in a plain Node container.
 */
const http = require('node:http');

const targetUrl = new URL(process.env.TARGET_URL ?? 'http://localhost:4040');
const ratePerMin = Number(process.env.RATE_PER_MIN ?? 6000);
const durationS = Number(process.env.DURATION_S ?? 60);
const total = Math.round((ratePerMin / 60) * durationS);

const agent = new http.Agent({ keepAlive: true, maxSockets: 64 });
const latencies = [];
const errors = {};
let started = 0;
let ok = 0;
let failed = 0;

function sendOne(seq) {
  const body = JSON.stringify({
    event: 'payment.captured',
    seq,
    payload: { payment: { id: `pay_${seq}`, amount: 49900, currency: 'INR', notes: 'x'.repeat(600) } }
  });

  return new Promise((resolve) => {
    const startedAt = performance.now();
    const finish = (error) => {
      if (error) {
        failed += 1;
        errors[error] = (errors[error] ?? 0) + 1;
      } else {
        ok += 1;
        latencies.push(performance.now() - startedAt);
      }
      resolve();
    };

    const req = http.request(
      new URL(`/load?seq=${seq}`, targetUrl),
      {
        agent,
        method: 'POST',
        timeout: 10_000,
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
          'x-request-id': `load-${seq}`
        }
      },
      (res) => {
        res.resume();
        res.on('end', () => finish(res.statusCode === 200 ? null : `HTTP ${res.statusCode}`));
      }
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (err) => finish(err.code ?? err.message));
    req.end(body);
  });
}

function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Number(sorted[index].toFixed(1));
}

async function main() {
  const pending = [];
  const startedAt = performance.now();

  await new Promise((resolve) => {
    const timer = setInterval(() => {
      const elapsedS = (performance.now() - startedAt) / 1000;
      const due = Math.min(total, Math.floor((ratePerMin / 60) * elapsedS));
      while (started < due) pending.push(sendOne(started++));
      if (started >= total) {
        clearInterval(timer);
        resolve();
      }
    }, 5);
  });
  await Promise.all(pending);

  const elapsedS = (performance.now() - startedAt) / 1000;
  latencies.sort((a, b) => a - b);
  console.log(
    JSON.stringify({
      requested: total,
      ok,
      failed,
      errors,
      durationS: Number(elapsedS.toFixed(1)),
      achievedPerMin: Math.round((ok / elapsedS) * 60),
      latencyMs: {
        p50: percentile(latencies, 50),
        p95: percentile(latencies, 95),
        p99: percentile(latencies, 99),
        max: percentile(latencies, 100)
      }
    })
  );
  agent.destroy();
}

main();
