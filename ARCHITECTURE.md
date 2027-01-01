# HookPulse Architecture

How HookPulse works, why it is built this way, and what was measured.

## Processes

| Process | Job |
| :--- | :--- |
| **Worker** (Electron `UtilityProcess`) | HTTP sink, SQLite, WebSocket server, replay engine |
| **Main** | Starts the worker, passes typed IPC calls between the window and the worker |
| **Renderer** | React UI |

`better-sqlite3` is synchronous: a query blocks the process it runs in. Keeping it in the worker means a slow query can delay capture for a moment, but it cannot freeze the window.

Data reaches the UI in two ways:

- **WebSocket, pushed:** small event summaries, live statistics and replay status changes.
- **IPC, on request:** full payloads, loaded only when an event is opened.

## Capturing events

1. The sink reads up to 512 KB of the body, answers `200`, and puts the event in a memory buffer.
2. Every 100 ms, or once 250 events are waiting, the buffer is written in one SQLite transaction.
3. The summaries from that write are sent to the UI as one message.
4. Every 5 seconds, events beyond the newest 50,000 are deleted, up to 1,000 at a time.

**Trade-off:** the sender gets its `200` before the event is on disk. A crash can lose up to 100 ms of events. In return, the sender never waits for a disk write.

Events are split into two tables. `captured_events` holds the narrow columns the log needs, and `event_payloads` holds headers and bodies. Listing events never reads the bodies.

## Replay engine

Code: [`src/worker/replay-engine.ts`](src/worker/replay-engine.ts)

```text
PENDING ──► IN_FLIGHT ──► DELIVERED     2xx answer
              │  ▲  └───► DEAD_LETTER   permanent error, or attempts used up
  temporary   ▼  │ due again
    error   BACKOFF
```

**The queue is a SQLite table.** Every status change is saved before the next step, so closing the app loses nothing. One timer sleeps until the next job is due, and up to four jobs are sent at once.

**Which failures are retried.** Network errors, timeouts, `408`, `425`, `429` and `5xx` can fix themselves, so they are retried. Other `4xx` answers and redirects cannot, so the job stops there. Redirects are not followed, because that could send the payload to an unexpected host.

**Backoff with jitter.** The longest wait doubles each time: 1, 2, 4, then 8 seconds, with a ceiling of 60 seconds. The actual wait is half of that plus a random share of the other half. The fixed half gives the endpoint time to recover. The random half stops jobs that failed together from all coming back at the same moment. After five attempts the job becomes `DEAD_LETTER`.

**Restarts.** An attempt is counted when the job is claimed, before the request goes out.

- After a crash, jobs left `IN_FLIGHT` go back in the queue. Because the attempt already counted, a job that crashes the app cannot loop forever.
- On a normal exit, open requests are cancelled and their attempt is refunded.

**Delivery is at-least-once.** If the endpoint processes a request but the app stops before saving the answer, the webhook is sent again. Exactly-once delivery is not possible over HTTP without the receiver's help, so every replay carries an `x-hookpulse-replay-id` header that receivers can use to ignore repeats.

## Deleting data

Code: [`src/worker/db/client.ts`](src/worker/db/client.ts)

**Delete all** removes every row from the three tables in one transaction. That includes replays that are waiting, because each one holds its own copy of the headers and body. Requests that are open at that moment are aborted, but the endpoint may already have received them.

**Delete** and **Delete all replays** in the Replays list remove rows from `replay_queue` only, and abort those replays if they are being sent.

**Deleting rows is not enough.** By default SQLite only marks their space as free, so the text stays readable in the file. Three steps deal with that:

1. `secure_delete` is always on, so SQLite overwrites text with zeros when it is deleted or replaced. This covers automatic pruning too.
2. After a deletion, `wal_checkpoint(TRUNCATE)` moves the changes into the main file and empties the `-wal` file, which holds copies of recent writes.
3. **Delete all** also runs `VACUUM`, which rebuilds the file without its free space. This makes the file small again and removes text left by older versions, which did not use `secure_delete`. Deleting replays skips this step, because rebuilding a 617 MB database with its webhooks still in it took 16 to 20 seconds, and nothing can be captured meanwhile.

None of this can promise that recovery tools find nothing on the disk itself.

If the app is closed halfway through **Delete all**, the next start finds no rows and finishes the cleaning.

**Cost.** With 50,000 stored webhooks, **Delete all** took about 2 seconds for a 207 MB database and 7 seconds for 617 MB. Requests sent during that time wait for their answer.

**Replay numbers are never reused.** Receivers can use `x-hookpulse-replay-id` to ignore repeats, so starting again at 1 could make them ignore a new replay. `replay_queue` uses `AUTOINCREMENT` for this reason.

## Security

- The sink and the WebSocket server listen on `127.0.0.1` only.
- The WebSocket server checks the `Origin` header. Without that check, any website open in a browser on the same machine could read captured webhooks.
- The window has no Node access. The preload script exposes a fixed list of IPC channels.
- Replay targets must be `http` or `https`. Connection-level headers such as `Host` and `Content-Length` are removed and set again for the new target.

## Load test results

Run them with `npm run test:load`. Webhooks come from a Docker container at a fixed rate, whether or not earlier requests have been answered.

Measured on 29 December 2026 with the built app on Windows 11, an Intel Core i5-10300H and a 144 Hz display.

**Capture: 6,000 webhooks a minute for 60 seconds, run five times**

| Run | Sent | Stored | Median / p99 answer time | Frame rate, live log | Frame rate, scrolling | Slowest frame | UI tasks over 50 ms |
| :-- | --: | --: | --: | --: | --: | --: | --: |
| 1 | 6,000 | 6,000 | 1.7 / 6.2 ms | 143 fps | 95 fps | 56 ms | 0 |
| 2 | 6,000 | **5,999** | 2.2 / 1,596 ms | 141 fps | 82 fps | 76 ms | **1** |
| 3 | 6,000 | 6,000 | 1.9 / 9.8 ms | 144 fps | 79 fps | 56 ms | 0 |
| 4 | 6,000 | 6,000 | 1.8 / 8.5 ms | 144 fps | 82 fps | 49 ms | 0 |
| 5 | 6,000 | 6,000 | 1.8 / 9.8 ms | 144 fps | 81 fps | 63 ms | 0 |

- Every webhook HookPulse answered was stored, in all five runs.
- In run 2, one request timed out (`ETIMEDOUT`) and never got an answer. The cause was not found. Later tests that sent traffic from Docker and from Windows at once showed one source stalling while the other stayed fast, which points to the network layer rather than the app.
- Frame rates are averages. While scrolling, 95% of frames took 21 ms or less, so single frames do drop below 60 fps.
- These five runs used the first version of the UI. After the redesign, one run on 31 December 2026 stored all 6,000 webhooks with no UI task over 50 ms. The display was set to 60 Hz that day, and the frame rate stayed at that limit: 60 fps on the live log and 59.7 fps while scrolling.
- Five runs on 2 January 2027, after "Delete all" and `secure_delete` were added, also stored all 6,000 webhooks each, with a p99 answer time of 3.4 to 20 ms and no UI task over 50 ms. The display was at 60 Hz. One frame in the first run took 833 ms. The cause was not found, and it did not happen again in the other four.
- One shorter run at 30,000 a minute for 20 seconds stored all 10,000 webhooks.

**Capture while pruning: the same traffic with 60,000 webhooks already stored, run twice each**

The runs above never reach the 50,000-event limit, so they do not prune. These runs, on 2 January 2027, pruned the whole time. They used a temporary test that is not part of `npm run test:load`.

| Stored body size | Pruning step | p99 answer time | Slowest answer |
| :-- | :-- | --: | --: |
| 0.7 KB | 1,000 every 5 s | 17 / 8 ms | 151 / 181 ms |
| 0.7 KB | 50 every 250 ms | 4 / 26 ms | 38 / 235 ms |
| 10 KB | 1,000 every 5 s | 1,640 / 543 ms | 1,892 / 1,126 ms |
| 10 KB | 50 every 250 ms | 43 / 9 ms | 184 / 128 ms |

- Every webhook was stored in all eight runs.
- A prune blocks the worker, so webhooks that arrive during one wait for it to finish. `secure_delete` makes each deletion slower because the old text is overwritten. HookPulse therefore prunes in small, frequent steps (the 50 every 250 ms rows).

**Replay: 200 jobs sent to an endpoint that is down for 5 seconds, run twice**

Both times all 200 were delivered exactly once, about 8 seconds after the endpoint recovered. It had rejected 723 and 742 attempts by then.

## Known limits

- The log shows up to 5,000 events. Search covers all stored events, so it can find older ones.
- Bodies are stored as UTF-8 text, so binary bodies are not preserved exactly.
- Bodies over 512 KB are cut, and the UI does not offer to replay them.
- With four jobs in flight, replays can arrive in a different order from the original webhooks.
- `fetch` blocks some ports, such as 6000 and 6667. Replays to them fail at once with an explanation.
- Pruning removes at most 50 events every 250 ms, so above 12,000 webhooks a minute the store grows past 50,000 until traffic slows down.
- "Pause sending" is not remembered after a restart.
