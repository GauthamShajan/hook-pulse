# HookPulse

**Local-First, High-Throughput Webhook Inspector & Stream Debugger**

HookPulse is an offline-capable desktop developer utility built with **Electron, React, TypeScript, Node.js, and SQLite**. Designed for high-frequency edge telemetry, fintech webhook debugging, and air-gapped environments, it captures local HTTP traffic without routing sensitive payloads through third-party cloud servers, virtualizes tens of thousands of events at 60fps, and queues failed replays offline with exponential backoff.

---

## Why HookPulse?

Cloud webhook bins (`Webhook.site`, `Hookdeck`) send sensitive staging payloads over the public internet and stall when connectivity drops. Session-based CLI proxies (`ngrok`) hold traffic in volatile memory and lack persistent filtering or batch replay.

HookPulse bridges that gap as a single lightweight desktop binary:
* **Zero-Cloud Privacy:** All captured headers, raw bodies (preserving exact bytes for HMAC-SHA256 signature verification), and replay queues remain strictly on your local disk.
* **Sustained High Throughput:** Designed to ingest **5,000+ webhooks/minute** without blocking Electron's UI thread or dropping frames.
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
| **Process Isolation** | Electron `UtilityProcess` for Proxy, WS, SQLite & Replay | Isolates synchronous `better-sqlite3` disk I/O and bursty HTTP parsing away from Electron's main UI thread so window interactions stay responsive at 60fps. |
| **Relational Storage** | Two-table SQLite WAL split (`captured_events` vs. `event_payloads`) | Narrow ~100-byte metadata rows pack ~35–40 records per 4 KB SQLite B-tree leaf page, preventing multi-kilobyte JSON bodies from thrashing the OS page cache during list scans. |
| **Primary Keys & Retention** | 64-bit `INTEGER PRIMARY KEY` + 50,000-event ring buffer | Direct `rowid` clustering eliminates secondary PK B-tree lookups and guarantees strict monotonic ordering during sub-millisecond bursts. Chunked idle pruning reuses freed SQLite pages without `VACUUM` overhead. |
| **Stream Backpressure** | Auto-Pause on Scroll (`Live` vs. `Inspecting` mode) | Streams compact metadata over local WebSockets only when scrolled to the top (`scrollTop === 0`); scrolling down pauses UI updates while SQLite continues recording in the background. |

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
├── .github/workflows/ci.yml        # Typecheck, Vitest, Playwright & electron-builder CI
├── docker/
│   ├── docker-compose.yml          # Mock webhook producer + target server
│   └── load-generator.js           # 5,000+ req/min load & outage simulator
├── drizzle/                        # Generated SQLite schema migrations
├── src/
│   ├── shared/                     # Shared TypeScript interfaces & IPC channel constants
│   ├── main/                       # Electron main process (window lifecycle, IPC handlers)
│   ├── preload/                    # Strict contextBridge API (zero nodeIntegration)
│   ├── worker/                     # Isolated UtilityProcess (Proxy, WS, SQLite, Replay loop)
│   └── renderer/                   # React + Vite frontend (VirtualEventLog, Inspector, ReplayDrawer)
├── tests/
│   ├── unit/                       # Vitest specs (batch-writer & exponential backoff state machine)
│   └── e2e/                        # Playwright Electron capture & replay verification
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

# 2. Generate SQLite migrations via Drizzle
npm run db:generate

# 3. Launch HookPulse in development mode
npm run dev
```

Once running, send any HTTP request to `http://localhost:4040/webhook` to inspect it in real time:
```bash
curl -X POST http://localhost:4040/webhook/razorpay \
  -H "Content-Type: application/json" \
  -H "X-Razorpay-Signature: test_sig_123" \
  -d '{"event":"payment.captured","amount":49900,"currency":"INR"}'
```

---

## Roadmap

- [x] **Day 1:** Project scaffold, architectural specification, native SQLite ABI setup, and `contextIsolation` preload boundary
- [ ] **Day 2–3:** Drizzle ORM schema (`captured_events`, `event_payloads`, `replay_queue`) + WAL mode + `UtilityProcess` HTTP proxy (`:4040`)
- [ ] **Day 4–5:** 100ms transactional batch writer + 50,000-event ring-buffer pruner + local WebSocket metadata broadcaster
- [ ] **Day 6–7:** 60fps virtualized event log (`@tanstack/react-virtual`), Auto-Pause on Scroll UX, and lazy IPC payload inspector
- [ ] **Day 8–9:** Request editor + offline replay queue (`PENDING -> IN_FLIGHT -> BACKOFF -> DELIVERED`)
- [ ] **Day 10–13:** Docker 5k req/min load generator, Vitest + Playwright E2E suite, GitHub Actions CI, and benchmark docs