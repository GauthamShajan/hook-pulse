/**
 * A webhook receiver that can fail on demand, for testing replays.
 *
 *   POST /hook          200 normally, 503 during an outage
 *   POST /outage/on     start failing
 *   POST /outage/off    recover
 *   GET  /stats         how many requests were rejected, and how often each replay arrived
 */
const http = require('node:http');

let isDown = process.env.START_DOWN === '1';
let rejected = 0;
const deliveriesByReplayId = {};

const server = http.createServer((req, res) => {
  const reply = (status, data) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(data));
  };

  req.resume();
  req.on('end', () => {
    if (req.url === '/outage/on' || req.url === '/outage/off') {
      isDown = req.url === '/outage/on';
      return reply(200, { isDown });
    }
    if (req.url === '/stats') return reply(200, { isDown, rejected, deliveriesByReplayId });
    if (isDown) {
      rejected += 1;
      return reply(503, { error: 'simulated outage' });
    }
    const id = req.headers['x-hookpulse-replay-id'] ?? 'none';
    deliveriesByReplayId[id] = (deliveriesByReplayId[id] ?? 0) + 1;
    return reply(200, { ok: true });
  });
});

server.listen(Number(process.env.PORT ?? 5050), () => console.log('Target server ready'));

// Without this, `docker stop` waits 10 seconds: Node ignores SIGTERM when it runs as PID 1
process.on('SIGTERM', () => process.exit(0));
