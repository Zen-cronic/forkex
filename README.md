# Forkline

Fork-aware OpenTelemetry for agents running in [Virtax](https://github.com/boxd-sh/virtax) microVMs.

**Six span deliveries. Two span IDs. How many model calls really ran?**

A Virtax point copies a running machine, memory included. Fork an agent and you also copy its telemetry: spans waiting to be sent, spans still open, and the state of its random number generator. The trace can no longer say how much work was done.

These are real forks. One agent makes one model call in each of two tasks, and is forked into three machines. Only the instant of the capture changes.

| Capture | Spans delivered | Distinct span IDs | Calls the provider received | Forkline |
|---|---:|---:|---:|---:|
| before either call | 6 | 2 | **6** | 6 |
| between the calls | 6 | 2 | **4** | 4 |
| after both calls | 6 | 2 | **2** | 2 |

Counting deliveries is wrong. Removing duplicate IDs is wrong. Both give the same answer in every row, while the truth changes. The agent in the first three number columns is stock OpenTelemetry JS with default settings, sending through its own OTLP exporter.

Counting the distinct answer IDs the provider returned does better. It is right in 8 of the 9 stock runs below. In the ninth it says 2 where the provider served 4, because two machines' exports were lost, and nothing in the trace shows it. Forkline's ledger counts each call as it is made, so its count does not depend on the trace arriving.

The first row in Jaeger, as delivered. Three machines' calls sit under one `plan`, and Jaeger warns of duplicate span IDs:

![Jaeger, raw: one tree holding all three machines' calls, with orphaned plan, review and invoke_agent spans](docs/jaeger-raw.png)

The same deliveries, repaired. One agent per machine, each with its own two calls:

![Jaeger, repaired: three separate agent trees, each with plan, review and one call under each](docs/jaeger-repaired.png)

Check it yourself without a server:

```sh
npm ci && npm run replay
```

This replays 18 recorded runs against the provider's receipts, then breaks copies of them on purpose to show that the check notices.

## What goes wrong in a fork

1. **Finished spans are sent by every machine.** One call looks like three. Flushing before the capture avoids this one.
2. **Open spans are finished by every machine, under one ID.** Three calls look like one. Flushing does not help.
3. **New spans collide too.** After a fork, `Math.random`, `crypto.randomUUID`, `crypto.randomBytes`, WebCrypto and OpenTelemetry's ID generator return the same values in every machine. The kernel reseeds itself a moment after the fork. Generators inside the process go on from the copied state.
4. **Exports are lost.** A fork has a new address, so a connection its source kept open is dead. The stock exporter waits on it, times out, and drops the batch.

The measurements are in [docs/FEASIBILITY.md](docs/FEASIBILITY.md).

## How it works

```
 machine A ──┐  OTLP, claims   ┌─────────────────────────┐
 fork B    ──┼────────────────▶│ Forkline host service   │──▶ repaired OTLP
 fork C    ──┘                 │ (one worker per run)    │──▶ VERIFIED / UNVERIFIED
                               └───────────┬─────────────┘
                                           │ whoIs(address)
                                    virtax-worker
```

Forkline is a Virtax host service, so it runs on every worker. When a request arrives, it asks the worker which machine holds the caller's address. A fork carries its source's memory, so it honestly believes it is its source. The worker knows better.

**Layer 1: repair, with no change to the agent.** Point any OTLP/HTTP JSON exporter at `http://10.64.255.201:4318`. Spans with the same ID and the same content are one span that was copied. Spans with the same ID and different content, from different machines, are separate work. Each gets its own ID, a link to the original, and its own machine's parent.

**Layer 2: a ledger, for counts you can rely on.** Wrap a call:

```ts
const forkline = new Forkline({ url: "http://10.64.255.201:4318", run: "nightly-review" });

const answer = await forkline.operation("chat", () => callModel(prompt), { responseId: (a) => a.id });

await forkline.close(); // this machine is done
```

From the worker, say which machines the run has, then ask. For a fork, `from` is its point's `of`, and `at` is when the point was ready, in milliseconds:

```sh
curl -d '[{"machine": "mch_a…", "from": null}, {"machine": "mch_b…", "from": "mch_a…", "at": 1798574400000}]' \
  "http://10.64.255.201:4318/forkline/expect?run=nightly-review"
curl "http://10.64.255.201:4318/forkline/report?run=nightly-review"
```

The client claims an operation before running it and names the epoch it believes it is in. If the worker says that epoch belongs to another machine, the caller is a fork, and it is given a new epoch whose parent is the old one. Nothing has to notice the fork when it happens: no hook, no coordinator, no pause.

**When it cannot know, it says so.** A call that is in flight at the capture may or may not have reached the provider twice. Repair alone gets that case wrong. The ledger reports it as `UNVERIFIED` and names the operation. The same goes for an operation nobody settled, work done while the ledger was out of reach, a machine that never said it was done, a fork whose process died and began anew, and a run whose machines were never declared.

`VERIFIED` means that every wrapped operation is accounted for, on every machine the run declared. It counts requests only if one operation makes one request: a retry hidden inside the model SDK is not seen. Within that, it must never be wrong. `test/model.test.ts` runs the real client through 6,000 random histories. It copies the process at any `await`, loses, repeats and delays its messages, and kills and restarts it. Every `VERIFIED` is compared with what the provider really received, apart from two losses that [Limits](#limits) names: work after `close()` that never reached the ledger, and a process that was replaced before it ever did.

## Results

18 live runs, Virtax 0.1.26, one run per row. "Match" compares the provider's answer IDs one by one, not just the totals.

| Agent | Capture | Machines | Spans delivered | Distinct ids | Distinct answers | Repaired | Ledger | Provider receipts | Repaired vs receipts | Ledger vs receipts | Ledger verdict |
|---|---|---:|---:|---:|---:|---:|---:|---:|---|---|---|
| forkline | after | 3 | 6 | 2 | 2 | 2 | 2 | 2 | match | match | VERIFIED |
| forkline | before | 3 | 6 | 6 | 6 | 6 | 6 | 6 | match | match | VERIFIED |
| forkline | between | 1 | 2 | 2 | 2 | 2 | 2 | 2 | match | match | VERIFIED |
| forkline | between | 3 | 6 | 4 | 4 | 4 | 4 | 4 | match | match | VERIFIED |
| forkline | between + flush | 3 | 4 | 4 | 4 | 4 | 4 | 4 | match | match | VERIFIED |
| forkline | between, fork of a fork | 4 | 8 | 5 | 5 | 5 | 5 | 5 | match | match | VERIFIED |
| forkline | inflight | 3 | 6 | 2 | 2 | 4 | 2 | 2 | NO MATCH | match | UNVERIFIED |
| forkline | open | 3 | 6 | 2 | 2 | 2 | 2 | 2 | match | match | VERIFIED |
| forkline | open, fork of a fork | 4 | 8 | 2 | 2 | 2 | 2 | 2 | match | match | VERIFIED |
| stock | after | 3 | 6 | 2 | 2 | 2 |  | 2 | match |  |  |
| stock | before | 3 | 6 | 2 | 6 | 6 |  | 6 | match |  |  |
| stock | between | 1 | 2 | 2 | 2 | 2 |  | 2 | match |  |  |
| stock | between | 3 | 6 | 2 | 4 | 4 |  | 4 | match |  |  |
| stock | between + flush | 3 | 2 | 2 | 2 | 2 |  | 4 | NO MATCH |  |  |
| stock | between, fork of a fork | 4 | 8 | 2 | 5 | 5 |  | 5 | match |  |  |
| stock | inflight | 3 | 6 | 2 | 2 | 4 |  | 2 | NO MATCH |  |  |
| stock | open | 3 | 6 | 2 | 2 | 2 |  | 2 | match |  |  |
| stock | open, fork of a fork | 4 | 8 | 2 | 2 | 2 |  | 2 | match |  |  |

The three mismatches are expected. Two are calls in flight at the capture, which repair cannot settle. One is the stock exporter losing two machines' spans to dead connections.

The provider is a mock. It runs in its own machine, which is never captured, and writes a receipt before it answers. Forkline never reads the receipts; only the checker does, after Forkline's answer is on disk.

Each operation costs two durable writes. Measured inside a machine, that added 12 to 18 ms at the median and 25 to 32 ms at the 95th percentile (three runs of 500 operations in each position, on a laptop with Virtax itself inside a VM).

## Run it live

You need a disposable x86-64 Linux machine with KVM, kernel 6.17 or later, Node 24, and `sudo` without a password. `scripts/one-host` installs Virtax on the machine it runs on.

```sh
npm ci
scripts/one-host ~/virtax-one        # skip this if you have a cluster
scripts/deploy ~/virtax-one          # adds the host service to cluster.toml
export VIRTAX_API=<server address> VIRTAX_API_KEY=$(cat ~/virtax-one/.virtax-state/api-key)
node src/live/main.ts --matrix       # all 18 runs, about 90 seconds
node src/live/main.ts --agent forkline --checkpoint between --children 2
```

Each run removes the machines, points, disks and network it made. A run that was interrupted cannot: `node scripts/clean.ts` lists what such runs left, and `node scripts/clean.ts RUN` removes it, going only by that run's label. One disk stays, `forkline-node24`: the Node image is pulled once per cluster, and machines boot from copies of it. The same experiment runs on GitHub's own runners from [`prove.yml`](.github/workflows/prove.yml): [this run](https://github.com/Zen-cronic/forkline/actions/runs/52603780044) went from an empty runner to 18 right results in seven and a half minutes. It has no simulated fallback: without KVM it fails.

`npm test` runs the unit tests, which need no server.

## Limits

- The ledger counts operations that go through the wrapper, and one operation must be one request. Turn off the model SDK's own retries, and retry around `operation` instead. It is Node only for now.
- An exact count for a call in flight needs the provider's own answer ID.
- Repair is exact when each call has its own span and no call is in flight at the capture. If two machines finish one open span with the very same end time and content, repair takes it for a copy.
- `close()` belongs at the end. An operation after it opens the machine again, but if that operation cannot reach the ledger, nothing shows it until the next close.
- A process that never reached the ledger, did work and died, and was replaced in the same machine, leaves no trace. Use one client per machine and run.
- A run is declared by whoever forks the machines, and Forkline trusts that declaration. `at` must come from the worker's clock.
- If a machine's own copy of a parent span is lost, its child spans hang under its source's copy.
- Two machines' work is told apart by the worker, but any machine may write into any run by its name. A machine nobody named makes the run `UNVERIFIED`.
- The host service keeps its ledger on one worker. Forks placed on another worker would reach that worker's own copy, so a run must stay on one worker today.
- Span repair reads OTLP as JSON, not protobuf.
- Clocks in a fork can disagree with the source's, so Forkline never orders events by guest time.

## What was built for the hackathon

Everything in this repository, from December 29, 2026. It uses Virtax, the OpenTelemetry JS SDK and esbuild as dependencies.
