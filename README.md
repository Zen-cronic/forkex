# Forkallie

Fork-aware OpenTelemetry for agents running in [Virtax](https://github.com/boxd-sh/virtax) microVMs.

**Six span deliveries. Two span IDs. How many model calls really ran?**

A Virtax point copies a running machine, memory included. Fork an agent and you also copy its telemetry: spans waiting to be sent, spans still open, and the state of its random number generator. The trace can no longer say how much work was done.

These are real forks. One agent makes one model call in each of two tasks, and is forked into three machines. Only the instant of the capture changes.

| Capture | Spans delivered | Distinct span IDs | Calls the provider received | Forkallie |
|---|---:|---:|---:|---:|
| before either call | 6 | 2 | **6** | 6 |
| between the calls | 6 | 2 | **4** | 4 |
| after both calls | 6 | 2 | **2** | 2 |

Counting deliveries is wrong. Removing duplicate IDs is wrong. Both give the same answer in every row, while the truth changes. The agent in the first three number columns is stock OpenTelemetry JS with default settings, sending through its own OTLP exporter.

Counting the distinct answer IDs the provider returned does better. It is right in 8 of the 9 stock runs below. In the ninth it says 2 where the provider served 4, because two machines' exports were lost, and nothing in the trace shows it. Forkallie's ledger counts each call as it is made, so its count does not depend on the trace arriving. You wrap the calls you want counted.

The first row in Jaeger, as delivered. Three machines' calls sit under one `plan`, and Jaeger warns of duplicate span IDs:

![Jaeger, raw: one tree holding all three machines' calls, with orphaned plan, review and invoke_agent spans](docs/jaeger-raw.png)

The same deliveries, repaired. One agent per machine, each with its own two calls:

![Jaeger, repaired: three separate agent trees, each with plan, review and one call under each](docs/jaeger-repaired.png)

Check it yourself without a server:

```sh
npm ci && npm run replay
```

This replays 35 recorded runs against the test provider's receipts, then breaks copies of them on purpose to show that the check notices. Each run's `manifest.json` names the commit it was recorded from. The check finds faults and damage in recorded runs, but it can't tell when someone has rewritten a recording so that all its files agree. For that, [run the proof yourself](#run-it-live).

## What goes wrong in a fork

1. **Finished spans are sent by every machine.** One call looks like three. Flushing before the capture avoids this one.
2. **Open spans are finished by every machine, under one ID.** Three calls look like one. Flushing does not help.
3. **New spans collide too.** After a fork, `Math.random`, `crypto.randomUUID`, `crypto.randomBytes`, WebCrypto and OpenTelemetry's ID generator return the same values in every machine. Virtax gives the kernel new randomness as the fork starts. Generators inside the process go on from the copied state.
4. **Exports are lost.** A fork has a new address, so a connection its source kept open is dead. The stock exporter waits on it, times out, and drops the batch.

The measurements are in [docs/FEASIBILITY.md](docs/FEASIBILITY.md).

## How it works

```
 machine A ──┐  OTLP, claims   ┌─────────────────────────┐
 fork B    ──┼────────────────▶│ Forkallie host service   │──▶ repaired OTLP
 fork C    ──┘                 │ (one worker per run)    │──▶ VERIFIED / UNVERIFIED
                               └───────────┬─────────────┘
                                           │ whoIs(address)
                                    virtax-worker
```

Forkallie is a Virtax host service, so it runs on every worker. When a request arrives, it asks the worker which machine holds the caller's address. A fork carries its source's memory, so it honestly believes it is its source. The worker knows better.

**Layer 1: repair, with no change to the agent.** Point any OTLP/HTTP JSON exporter at `http://10.64.255.201:4318`. Spans with the same ID and the same content are one span that was copied. Spans with the same ID and different content, from different machines, are separate work. Each gets its own ID, a link to the original, and its own machine's parent.

**Layer 2: a ledger, for counts you can rely on.** Wrap a call:

```ts
const forkallie = new Forkallie({ url: "http://10.64.255.201:4318", run: "nightly-review" });

const answer = await forkallie.operation("chat", () => callModel(prompt), { responseId: (a) => a.id });

await forkallie.close(); // this machine is done
```

On the worker, fork through the helper instead of calling Virtax directly. It captures the source, gives each fork its own copy of the disk and its source's network rules, and tells Forkallie that a fork is coming and then which machine came from which:

```ts
import { connect } from "virtax";
import { Run } from "forkallie/virtax";

const client = await connect();
const run = new Run(client, { run: "nightly-review" });
// Create the source machine with run.labels. It can then write into this run only.
const { machines } = await run.fork(source, 2); // the forks may still be starting

// When the agents are done:
const { verdict, count, problems } = await run.report();
await run.forward("http://localhost:4318"); // repaired traces, to any OTLP/HTTP collector
```

If anything fails half way, `fork` removes what it made and throws the first error. It asks Virtax for everything with the label `forkallie.fork` and this fork's id, so it also finds a machine whose creation was never confirmed. One that Virtax makes only after that stays, with the run's label. An announcement or a declaration that gets no answer, or a server error, is sent up to three times first. Once the fork is announced, a failure leaves the run `UNVERIFIED` for good, because a fork may have worked before it was removed. The one exception is a declaration that arrived and whose replies were lost, if every fork had already said it was done. If only the replies to the announcement were lost, that is a false alarm. The same answers on the command line:

```sh
forkallie report nightly-review                                # exits 0 for VERIFIED, 1 for UNVERIFIED, 2 for a failure
forkallie traces nightly-review --to http://localhost:4318
```

### Roll back a machine

Save a point before a risky change. To go back, start a replacement from it beside the current machine, move the traffic, then stop the current one, as in [Virtax's own guide](https://docs.virtax.dev/build/rollback.md):

```ts
const saved = await run.point(current, { name: "before-upgrade" }); // plain data: keep it as JSON if you like

// The change went wrong. `port` is the public port that sends to `current`.
const replacement = await run.rollback(current, saved, { name: "reviewer" });
await client.machine.until(replacement, "running");
await client.port.point(port, { machine: replacement, net: "eth0", port: 8080 });
await client.machine.stop(current, { wait: true }); // its agent calls forkallie.close() before it exits
```

The replacement has a new id and a new address. `rollback` never stops, removes or reroutes `current`, and it keeps the point, so you can go back to it again. It copies the boot disk only, and refuses a point that has a data disk or that was saved in another run.

Rolling back does not take back calls that were made. The run counts what the old machine did as well, and stays `UNVERIFIED` until that machine has said it is done. If it is stopped before its agent has called `close()`, the run stays `UNVERIFIED`. The report's `machines` lists each declared machine, the one it came `from` and the one it `replaces`.

### See which calls were undone

A replacement starts with the memory of the point, so it knows nothing of the calls the old machine made after it. The provider has served those all the same, and the replacement may make them again. To list them:

```sh
forkallie undone nightly-review            # in the whole run
forkallie undone nightly-review mch_b…     # by this replacement; add --json for the whole answer
```

```text
1 undone call
  nightly-review/5f7d…#2  chat  mch_a…  msg_d221…
```

Each line has the call's id and name, the machine that made it, and the provider's answer id. For a whole run, a call is undone when no machine that is still in place remembers it, so the work of a fork that nobody replaced is never listed. For one replacement, after several rollbacks, the list goes back through every machine that was replaced. It exits 0 when it is sure, also when nothing was undone, 1 when it is not sure, with the reason, and 2 for a failure. In code, `await run.undone()` answers for the run, and `await run.memory(replacement)` answers `remembered` and `undone` for a machine.

The run's repaired trace shows it too: the span of an undone call has the attribute `forkallie.undone`, set to `true`. The span must carry the provider's answer id as `gen_ai.response.id`, whichever library made it. Nothing is marked while the list is not sure, or when you ask for the traces of named machines.

What it can say has limits:

- There is no list while the run is `UNVERIFIED`, for instance when the old machine was killed in the middle of a call.
- It needs one agent process in each machine. With more, it says it is not sure.
- When one machine gave two different answers to the same call it inherited, the list of undone calls is not sure.
- It is about the memory each machine had when it closed, not about files or anything else the calls changed.

`npm pack` makes the package, which needs plain Node 24 and has no runtime dependencies. It is not on npm. Inside this repository the command is `node src/cli.ts`.

<details>
<summary>Without the helper, over HTTP</summary>

Announce a fork after the capture and before you make its machines, with an `id` of your own. Then declare exactly that many machines, and name the `id`. Until then the run is `UNVERIFIED`. The service confirms an announcement with `{"forking": ID}`: make no machine on any other answer. It confirms a declaration with `{"expected": [ID, …]}`, the machines you sent, in your order: take any other answer for a failure. Declare the source of each machine too, or the run stays `UNVERIFIED`. For a rollback, announce one machine and add `"replaces": "mch_…"` to its declaration, naming a machine the run has declared. `from` is the point's `of`, and `at` is when the point was ready, by the clock that `/healthz` tells:

```sh
curl -d '[{"machine": "mch_a…", "from": null}]' "http://10.64.255.201:4318/forkallie/expect?run=nightly-review"
curl -d '{"id": "fork-1", "source": "mch_a…", "count": 1}' "http://10.64.255.201:4318/forkallie/forking?run=nightly-review"
curl -d '[{"machine": "mch_b…", "from": "mch_a…", "at": 1798574400000}]' \
  "http://10.64.255.201:4318/forkallie/expect?run=nightly-review&forking=fork-1"
curl "http://10.64.255.201:4318/forkallie/report?run=nightly-review"
```

For a client of your own: a machine closes with `POST /forkallie/present`, which must have `came`: `null`, or `{"epoch": …, "last": …}`, the epoch and the highest operation number its memory had when it learned that it is in a copy.

</details>

The client claims an operation before running it and names the epoch it believes it is in. If the worker says that epoch belongs to another machine, the caller is a fork, and it is given a new epoch whose parent is the old one. Nothing in the machine has to notice the fork when it happens, and no guest hook is needed. For a `VERIFIED` run, whoever makes the forks must still declare them.

**When it cannot know, it says so.** A call that is in flight at the capture may or may not have reached the provider twice. Repair alone gets that case wrong. The ledger reports it as `UNVERIFIED` and names the operation. The same goes for an operation nobody settled, work done while the ledger was out of reach, a machine that never said it was done, a fork whose process died and began anew, two operations with the same answer ID, a fork that was announced and never declared, and a run whose machines were never declared.

`VERIFIED` means that every wrapped operation is accounted for, on every machine the run declared. It counts requests only if one operation makes one request: a retry hidden inside the model SDK is not seen. Within that, it must never be wrong. Two tests run the real client through random histories, 3,000 each and one fixed one each. Both copy the process at any `await`, also while an answer has arrived and is still unread. In `test/model.test.ts` nothing is lost, and every run must be `VERIFIED`. `test/model-harsh.test.ts` also loses, repeats and delays messages, and kills and restarts the process. Every `VERIFIED` is compared with what the provider really received, apart from two losses that [Limits](#limits) names: work after `close()` that never reached the ledger, and a process that was replaced before it ever did.

## Results

18 live runs, Virtax 0.1.26, one run per row. "Match" compares the provider's answer IDs one by one, not just the totals.

| Agent | Capture | Machines | Spans delivered | Distinct ids | Distinct answers | Repaired | Ledger | Provider receipts | Repaired vs receipts | Ledger vs receipts | Ledger verdict |
|---|---|---:|---:|---:|---:|---:|---:|---:|---|---|---|
| forkallie | after | 3 | 6 | 2 | 2 | 2 | 2 | 2 | match | match | VERIFIED |
| forkallie | before | 3 | 6 | 6 | 6 | 6 | 6 | 6 | match | match | VERIFIED |
| forkallie | between | 1 | 2 | 2 | 2 | 2 | 2 | 2 | match | match | VERIFIED |
| forkallie | between | 3 | 6 | 4 | 4 | 4 | 4 | 4 | match | match | VERIFIED |
| forkallie | between + flush | 3 | 4 | 4 | 4 | 4 | 4 | 4 | match | match | VERIFIED |
| forkallie | between, fork of a fork | 4 | 8 | 5 | 5 | 5 | 5 | 5 | match | match | VERIFIED |
| forkallie | inflight | 3 | 6 | 2 | 2 | 4 | 2 | 2 | NO MATCH | match | UNVERIFIED |
| forkallie | open | 3 | 6 | 2 | 2 | 2 | 2 | 2 | match | match | VERIFIED |
| forkallie | open, fork of a fork | 4 | 8 | 2 | 2 | 2 | 2 | 2 | match | match | VERIFIED |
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

The provider is a stand-in for a model service. It runs in its own machine, which is never captured, and writes a receipt before it answers. Forkallie never reads the receipts; only the checker does, after Forkallie's answer is on disk.

### Rolled back to a point

4 more runs. The point is saved between the calls, so the replacement remembers the first call and makes the second again. "Undone" counts the calls that no machine still in place remembers.

| Run | Machines | Provider receipts | Ledger | Undone | Ledger verdict |
|---|---:|---:|---:|---:|---|
| rolled back once | 2 | 3 | 3 | 1 | VERIFIED |
| rolled back twice to one point | 3 | 4 | 4 | 2 | VERIFIED |
| killed in its second call, then rolled back | 2 | 3 | 3 | not sure | UNVERIFIED |
| put to sleep and woken, for comparison | 1 | 2 | 2 | 0 | VERIFIED |

In the killed run, the ledger names the call that nobody settled. The provider had served it, and its answer never reached the machine. `node src/live/main.ts --rollbacks` repeats these.

### With an agent whose spans a library writes

You don't have to write the spans yourself. This agent calls the model through the OpenAI SDK, and [OpenTelemetry's instrumentation](https://www.npmjs.com/package/@opentelemetry/instrumentation-openai) writes a span for each call. These are the lines Forkallie adds:

```ts
import { Forkallie, forkSafeExport, ForkSafeIdGenerator } from "forkallie";

const exporter = new OTLPTraceExporter({ url: "http://10.64.255.201:4318/v1/traces", ...forkSafeExport });
const provider = new TracerProvider({ idGenerator: new ForkSafeIdGenerator(), spanProcessors: [new BatchSpanProcessor({ exporter })] });
const forkallie = new Forkallie({ url: "http://10.64.255.201:4318", run: "nightly-review" });
const answer = await forkallie.operation("chat", () => openai.chat.completions.create(request), { responseId: (a) => a.id });
await forkallie.close(); // after the last call
```

| Agent | Capture | Machines | Spans delivered | Distinct ids | Repaired | Provider receipts | Ledger | Undone |
|---|---|---:|---:|---:|---:|---:|---|---:|
| openai | between | 3 | 6 | 2 | 4 | 4 | | |
| openai-forkallie | between | 3 | 6 | 4 | 4 | 4 | VERIFIED 4 | 0 |
| openai-forkallie | between, rolled back once | 2 | 4 | 3 | 3 | 3 | VERIFIED 3 | 1 |

Every repaired call matches a receipt by its answer ID, and the mark on the undone call is on a span the library wrote. Both agents create the SDK client with `defaultHeaders: { connection: "close" }`, because a connection kept open is dead in a fork, and `maxRetries: 0`, because the ledger can't see a retry inside the SDK. The SDK's defaults were not tried on a real fork.

Tried with `openai` 6.49.0 and `@opentelemetry/instrumentation-openai` 0.25.0 only, with chat completions that aren't streamed, against the stand-in provider. `node src/live/main.ts --library` repeats it.

### With something killed under way

10 more runs, captured between the calls, with each later call made to take 2.5 seconds. At a set time after the machines were released, one fork or Forkallie's own service was killed. The provider served 4 calls in each run, or 3 where the fork died before its call.

| Killed | at 0 ms | at 750 ms | at 1,500 ms | at 2,750 ms | at 4,000 ms |
|---|---|---|---|---|---|
| a fork | UNVERIFIED | UNVERIFIED | UNVERIFIED | VERIFIED | VERIFIED |
| the service | UNVERIFIED | VERIFIED | VERIFIED | VERIFIED | VERIFIED |

`VERIFIED` always came with the right count: 4. Killed at 2,750 or 4,000 ms, the fork had already finished. In the one `UNVERIFIED` service run, the machines got no answer from the ledger and went on working. Its count was 1 of 4, and it named the 3 calls it had missed. When the service was killed at 2,750 ms, only three of the four answers reached the trace. The ledger still had all four, as the receipts do. The kills land at fixed times, and the machines are not always equally far along, so a verdict can differ from run to run. On GitHub's runner, the fork killed at 2,750 ms and the service killed at 750 ms both ended `UNVERIFIED`. `node src/live/main.ts --kills` repeats these.

Each operation costs two durable writes. Measured inside a machine, that added 12 to 18 ms at the median and 25 to 32 ms at the 95th percentile (three runs of 500 operations in each position, on a laptop with Virtax itself inside a VM).

## Run it live

You need a disposable x86-64 Linux machine with:

- KVM, and kernel 6.17 or later
- Node 24
- `sudo` without a password, and a running SSH server
- 24 GiB free on `/`

`scripts/one-host` installs Virtax on the machine it runs on. Virtax's installer works over SSH, so the script lets your user sign in to its own machine with a key, and makes one if there is none. It checks KVM, the kernel, `sudo` and the free space first, and stops if one is not enough.

```sh
npm ci
scripts/one-host ~/virtax-one        # skip this if you have a cluster
scripts/deploy ~/virtax-one          # adds the host service to cluster.toml
export PATH=~/.local/bin:$PATH        # where one-host puts vx
export VIRTAX_API=$(sed -n '/^\[cluster\]/,/^at/s/^at = "\(.*\)"/\1/p' ~/virtax-one/cluster.toml)
export VIRTAX_API_KEY=$(cat ~/virtax-one/.virtax-state/api-key)
node src/live/main.ts --matrix       # all 18 runs, about 90 seconds
node src/live/main.ts --rollbacks    # back to a point once, twice and after a kill, and a sleep
node src/live/main.ts --rollback once # one of those: once, twice, killed or sleep
node src/live/main.ts --library      # an agent built on the OpenAI SDK, forked and rolled back
node src/live/main.ts --agent forkallie --checkpoint between --children 2
```

Each run removes the machines, points, disks and network it made. A run that was interrupted cannot: `node scripts/clean.ts` lists what such runs left, and `node scripts/clean.ts RUN` removes it, going only by that run's label. One disk stays, `forkallie-node24`: the Node image is pulled once per cluster, and machines boot from copies of it. The same experiment runs on GitHub's own runners from [`prove.yml`](.github/workflows/prove.yml): [this run](https://github.com/Zen-cronic/forkallie/actions/runs/52660781218) went from an empty runner to 32 right results in 15 minutes: 18 of the matrix, 4 of rollbacks and a sleep, and 10 with something killed. It has no simulated fallback: without KVM it fails.

`npm test` runs the unit tests, which need no server.

## Limits

- The ledger counts operations that go through the wrapper, and one operation must be one request. Turn off the model SDK's own retries (`maxRetries: 0` in the OpenAI SDK), and retry around `operation` instead. It is Node only for now.
- An exact count for a call in flight needs the provider's own answer ID.
- Repair is exact when each call has its own span and no call is in flight at the capture. If two machines finish one open span with the very same end time and content, repair takes it for a copy.
- `close()` belongs at the end. It keeps asking a ledger that does not answer for 30 seconds, or for the `within` you give it. An operation after it opens the machine again, but if that operation cannot reach the ledger, nothing shows it until the next close.
- A machine can be captured in the moment when the ledger's answer to its last report of a call, or to its `close()`, has arrived and is still unread. The copy then reads that answer as its own and sends no report itself. The run can stay `UNVERIFIED` although nothing was lost. That is a false alarm, never a wrong `VERIFIED`.
- A process that never reached the ledger, did work and died, and was replaced in the same machine, leaves no trace. Use one client per machine and run.
- A run is declared by whoever forks the machines, and Forkallie trusts that declaration. A machine cannot be declared twice with different facts.
- If a machine's own copy of a parent span is lost, its child spans hang under its source's copy.
- Two machines' work is told apart by the worker, but only a machine that carries `run.labels` is held to its own run. Any other may write into any run by its name, and one that nobody declared makes that run `UNVERIFIED`.
- One machine may open 1,000 epochs and store, over all its runs, 64 MiB of traces, one epoch may hold 100,000 operations, and one report lists 1,000 problems. At a limit the service refuses, and the run is `UNVERIFIED`. One run may announce 10,000 forks, and `fork` makes no machine for one more. One fork makes at most 1,000 machines. Reading the traces of a whole run stops at 64 MiB too.
- If a machine dies after it starts or wakes from a point and before Virtax records that it runs, Virtax may start it from that point again under the same id. A call made in that time can go uncounted. This comes from reading the source of Virtax 0.1.26 and 0.1.27, not from a run.
- The host service keeps its ledger on one worker. A machine that is placed on another worker, or moves to one, reaches that worker's own copy, so a run must stay on one worker today.
- Span repair reads OTLP as JSON, not protobuf.
- Clocks in a fork can disagree with the source's, so Forkallie never orders events by guest time.

## What was built for the hackathon

Everything in this repository, from December 29, 2026. To build and test, it uses Virtax's SDK, the OpenTelemetry JS SDK and its OpenAI instrumentation, the OpenAI SDK, esbuild and TypeScript. The installed package has no runtime dependencies.
