# HookPulse

**Local-First, High-Throughput Webhook Inspector & Stream Debugger**

HookPulse is an offline-capable desktop developer utility built with **Electron, React, TypeScript, Node.js, and SQLite**. Designed for high-frequency edge telemetry, fintech webhook debugging, and air-gapped environments, it captures local HTTP traffic without routing sensitive payloads through third-party cloud servers, keeps the latest 50,000 events in SQLite, shows the newest 5,000 in a virtualized log, and queues failed replays offline with exponential backoff.

![HookPulse with a list of captured webhooks, the selected one's details, and a replay waiting for its next try](docs/hookpulse-retrying.png)

Here the endpoint is down, so the replay waits before trying again. Once the endpoint is back, the same replay is delivered:

![The same replay marked as delivered on the fourth of five attempts](docs/hookpulse-delivered.png)

---

## Why HookPulse?

Cloud webhook bins (`Webhook.site`, `Hookdeck`) send sensitive staging payloads over the public internet and stall when connectivity drops. `ngrok` can replay and edit requests too. Its online dashboard can [store full requests](https://ngrok.com/docs/obs/traffic-inspection/http-requests), but on ngrok's servers, cut off at 10 KB, and for 24 hours on the free plan.

HookPulse bridges that gap as a single lightweight desktop binary:
* **Zero-Cloud Privacy:** All captured headers, raw bodies (text bodies are kept unparsed, so HMAC-SHA256 signatures still verify), and replay queues remain strictly on your local disk.
* **Sustained High Throughput:** Handles **5,000+ webhooks/minute** in a separate process, so the UI stays responsive. Tested at 6,000/minute; see the [measured results](ARCHITECTURE.md#load-test-results).
* **Offline-First Resilience:** Failed or paused replays persist in a local SQLite write-ahead queue and flush automatically with exponential backoff + jitter once the target endpoint recovers.

---

## System Architecture

```mermaid
flowchart LR
    Producer["Webhook Producer /<br/>Docker Load Generator"] -->|HTTP POST :4040| Proxy["Node.js HTTP Proxy<br/>(Electron UtilityProcess)"]
    Proxy --> Batcher["100ms Transactional<br/>Batch Writer"]
    Batcher -->|WAL Mode| SQLite[("SQLite (better-sqlite3)<br/>captured_events + event_payloads<br/>+ replay_queue")]
    Batcher -->|Compact Metadata| WS["Local WebSocket Server"]
    WS -->|Live Mode Stream| UI["React + @tanstack/react-virtual<br/>(60fps Event Log)"]
    UI -->|Typed IPC on Click| Main["Electron Main Process"]
    Main -->|Lazy Body Fetch /<br/>Queue Replay| SQLite
    SQLite --> ReplayWorker["Offline Replay Worker<br/>(Exponential Backoff)"]
    ReplayWorker -->|HTTP Replay| Target["Local / Staging API"]
```

### Core Engineering Decisions

| Layer | Decision | Engineering Rationale |
| :--- | :--- | :--- |
| **Process Isolation** | Electron `UtilityProcess` for Proxy, WS, SQLite & Replay | Isolates synchronous `better-sqlite3` disk I/O and bursty HTTP parsing away from Electron's main UI thread so window interactions stay responsive. |
| **Relational Storage** | Two-table SQLite WAL split (`captured_events` vs. `event_payloads`) | Narrow ~100-byte metadata rows pack ~35–40 records per 4 KB SQLite B-tree leaf page, preventing multi-kilobyte JSON bodies from thrashing the OS page cache during list scans. |
| **Primary Keys & Retention** | 64-bit `INTEGER PRIMARY KEY` + 50,000-event ring buffer | Direct `rowid` clustering eliminates secondary PK B-tree lookups and guarantees strict monotonic ordering during sub-millisecond bursts. Chunked idle pruning reuses freed SQLite pages without `VACUUM` overhead. |
| **Stream Backpressure** | Auto-Pause on Scroll (live or paused) | Compact metadata streams over a local WebSocket. Scrolling down holds new rows in a buffer so the list does not move while you read, and SQLite keeps recording in the background. |

---

## Tech Stack

* **Desktop & Runtime:** Electron (`UtilityProcess`, strict `contextIsolation`), Node.js, TypeScript
* **Frontend:** React, Vite, `@tanstack/react-virtual`
* **Storage & Messaging:** SQLite (`better-sqlite3` in WAL mode), Drizzle ORM, WebSockets (`ws`)
* **Testing & Tooling:** Vitest, Playwright (Electron E2E), Docker Compose, GitHub Actions

---

## Project Structure

```text
hookpulse/
├── .github/workflows/ci.yml        # Typecheck, lint, Vitest, build & Playwright CI
├── docker/
│   ├── docker-compose.yml          # Webhook producer + target server
│   ├── load-generator.js           # Fixed-rate webhook producer
│   └── target-server.js            # Endpoint that can simulate an outage
├── drizzle/                        # Generated SQLite schema migrations
├── src/
│   ├── shared/                     # Shared TypeScript interfaces & IPC channel constants
│   ├── main/                       # Electron main process (window lifecycle, IPC handlers)
│   ├── preload/                    # Strict contextBridge API (zero nodeIntegration)
│   ├── worker/                     # Isolated UtilityProcess (Proxy, WS, SQLite, Replay loop)
│   └── renderer/                   # React + Vite frontend (event log, inspector, replay form & panel)
├── tests/
│   ├── unit/                       # Vitest specs (batch writer & replay engine)
│   ├── e2e/                        # Playwright Electron capture & replay verification
│   └── load/                       # Docker load test with frame-rate measurement
├── ARCHITECTURE.md                 # Deep-dive system trade-offs & load-test benchmarks
└── package.json
```

---

## Getting Started (Local Development)

### Prerequisites
* **Node.js** `v20+`
* **C++ Build Tools** (required by `better-sqlite3` native bindings — Xcode Command Line Tools on macOS, Visual Studio Build Tools on Windows, or `build-essential` on Linux)

### Installation & Run
```bash
# 1. Install dependencies (automatically rebuilds better-sqlite3 for Electron's Node ABI)
npm install

# 2. Launch HookPulse in development mode
npm run dev
```

Once running, send any HTTP request to `http://localhost:4040/webhook` to inspect it in real time:
```bash
curl -X POST http://localhost:4040/webhook/razorpay \
  -H "Content-Type: application/json" \
  -H "X-Razorpay-Signature: test_sig_123" \
  -d '{"event":"payment.captured","amount":49900,"currency":"INR"}'
```

To replay a captured webhook, select it, set the target URL, and choose **Replay**. **Edit before replaying** lets you change the headers and body first. If the endpoint is down, HookPulse retries up to five times.

### Windows installer
```bash
npm run build:win    # Creates dist/hook-pulse-<version>-setup.exe
```

The installer is not code-signed, so Windows may show a SmartScreen warning. To run the end-to-end tests on an installed copy, set `HOOKPULSE_EXECUTABLE` to its `.exe` and run `npx playwright test --project=e2e`.

### Tests
```bash
npm test             # Vitest unit tests
npm run test:e2e     # Builds the app and drives it with Playwright
npm run test:load    # Load test, needs Docker (RATE_PER_MIN and DURATION_S can be set)
```

Tests use their own ports and a temporary database. To run a second copy of the app the same way, set `HOOKPULSE_PROXY_PORT`, `HOOKPULSE_WS_PORT`, and `HOOKPULSE_USER_DATA`.

---

## Privacy

HookPulse is a testing tool, so use test data.

- Captured webhooks are saved in `hookpulse.db` in the app's data folder (`%APPDATA%\hook-pulse` on Windows). HookPulse sends them only to the target URLs you replay to.
- **They are not encrypted.** Anyone who can open that file can read them.
- The newest 50,000 webhooks are kept and older ones are deleted automatically. A webhook you replay also keeps its own copy in the replay list, which holds the newest 1,000 finished replays.
- **Delete all** erases every saved webhook and every replay. In the Replays list, **Delete** erases one replay and **Delete all replays** erases the whole list; both keep your saved webhooks. None of these can be undone, and a deleted replay that was still waiting will not be sent.
- Deleted text is also removed from the database file, so it can't be read from there. Text that an older version of HookPulse left in the file is removed by **Delete all**. Backups and other copies of the file are not touched, and the replay form still remembers the last target URL.
- HookPulse listens only on your own computer (`127.0.0.1`). To receive webhooks from a service on the internet you need a tunnel such as `ngrok`, and the webhooks then pass through that service too.
- Editing a signed webhook breaks its signature, so your code may reject it.

---

## Roadmap

- [x] **Day 1:** Project scaffold, architectural specification, native SQLite ABI setup, and `contextIsolation` preload boundary
- [x] **Day 2–3:** Drizzle ORM schema (`captured_events`, `event_payloads`, `replay_queue`) + WAL mode + `UtilityProcess` HTTP proxy (`:4040`)
- [x] **Day 4–5:** 100ms transactional batch writer + 50,000-event ring-buffer pruner + local WebSocket metadata broadcaster
- [x] **Day 6–7:** 60fps virtualized event log (`@tanstack/react-virtual`), Auto-Pause on Scroll UX, and lazy IPC payload inspector
- [x] **Day 8–9:** Request editor + offline replay queue (`PENDING -> IN_FLIGHT -> BACKOFF -> DELIVERED`)
- [x] **Day 10–13:** Docker 6k req/min load generator, Vitest + Playwright E2E suite, GitHub Actions CI, and benchmark docs

---

## License

[MIT](LICENSE) © Gautham Shajan
