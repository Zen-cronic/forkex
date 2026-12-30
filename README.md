# <img src="site/public/logo.svg" alt="" width="36" height="36" align="absmiddle"> Forkex

Forkex shows which model calls your agent made, and which ones a Virtax rollback undid.

Virtax runs programs in small virtual machines. After a rollback, an agent forgets its latest calls, but the model provider has already answered them. Forkex keeps a list of the calls outside the machine.

This chart shows one recorded run of an AI agent, whose machine was rolled back twice. Time runs clockwise. Further out means more calls. Red is every call made. Blue is what the machine remembers.

![Round chart of one recorded run. A red line rises with each of 4 calls made and never falls. A blue line counts the calls the machine remembers and falls back at two rollbacks, which undo call 2 and then call 3. It ends at 2 remembered, calls 1 and 4.](docs/images/rollback.png)

Calls 2 and 3 are undone: the machine forgot them at a rollback, but the provider had already answered them.

To check this run without a server, use `npm ci && npm run replay`, which compares the recording with the receipts of the test provider, a stand-in for the model service. [A public run on GitHub](https://github.com/Zen-cronic/forkex/actions/runs/52793411482) repeated the same test on a real Virtax host.

## The provider does not go back with the machine

[Virtax](https://github.com/boxd-sh/virtax) can save and copy a running machine, with its memory. A saved copy is a **point**. A **rollback** starts a new machine from a point, to take the place of the old one. Through Forkex, `run.rollback` starts the new machine. You then move the traffic and stop the old one.

![Three steps. Save a point: the machine remembers call 1 and the provider has answered call 1. Keep working: both have calls 1 and 2. Roll back: the new machine remembers only call 1, and the provider has still answered calls 1 and 2.](docs/images/steps.png)

A rollback does not reach the provider, so call 2 stays answered. The new machine doesn’t know about call 2 and may make it again.

## After a fork, the trace no longer shows how many calls were made

A **fork** starts copies of a running machine. A **trace** is the record a program sends of its work. Each entry in it is a **span**, with an ID. The copies send the same spans again, and their new spans get the same IDs.

![Three recorded runs. The trace shows 6 spans and 2 IDs in each. The calls really made were 6 when the machine was forked before both calls, 4 between the calls and 2 after both calls.](docs/images/trace.png)

One agent that makes 2 calls, forked into 3 machines. Each letter is a span ID. The trace reads the same each time, but the calls differ.

## How Forkex identifies each calling machine

A copy of a running machine still believes it is the original. Forkex asks Virtax which machine is really calling.

![A source machine and two copies each give Forkex the source’s ID as their own. Forkex asks Virtax whose address each request comes from and gets three different IDs. Only the source’s matches, so the other two are copies.](docs/images/machines.png)

A copy has its source’s memory, so it claims to be the source. But it has its own network address, and Forkex checks every request.

## Forkex names each undone call

`VERIFIED` means that every wrapped call is accounted for, apart from the cases listed under [Limits](#limits). To wrap a call is to make it [through Forkex](#count-the-calls). The command calls it an operation.

![Two commands and their output. forkex report answers VERIFIED, 4 operations. forkex undone lists 2 undone calls, each with its number, its kind, the machine that made it and the ID of the provider’s answer. They are calls 3 and 2 in the first picture.](docs/images/answer.png)

The run in the first picture, renamed, with the IDs shortened. After # is a call’s number on its own machine. Each new machine starts at 1.

[How to get these answers](#use-it)

## When Forkex can’t know the count, it says UNVERIFIED

![A source machine sends call 2 and gets an answer. It is forked in between, so two copies start with call 2 half sent, and for each the question is: did this one arrive? The verdict is UNVERIFIED: Forkex counts the source’s 2 calls and can’t be sure of the copies’ call 2.](docs/images/unsure.png)

Each copy starts in the middle of sending call 2. Its request failed, so it can’t tell whether the provider got it.

[Every reason for `UNVERIFIED`](docs/USING.md#what-the-verdict-means)

## 25 recorded runs with Forkex, checked against the provider’s receipts

![Recorded runs with Forkex: 19 VERIFIED and 6 UNVERIFIED. Forked, or left alone: 8 and 1. Reasons: call in flight at the fork (1). Rolled back, or put to sleep: 3 and 1. Reasons: machine killed during a call (1). A copy or Forkex killed: 6 and 4. Reasons: copy killed before its first report (1), machine killed during a call (2), calls made while Forkex was down (1). Agent on the OpenAI SDK: 2 and 0.](docs/images/runs.png)

All 19 VERIFIED counts match the test provider’s receipts, which Forkex never reads. UNVERIFIED means that it can’t be sure of the count.

There are 35 recorded runs in all. The other 10 used ordinary OpenTelemetry without Forkex, to compare. [All results, and how to repeat them](docs/RESULTS.md)

## Use it

Forkex runs beside the machines as a service, at `http://10.64.255.201:4318`. It does two things, and you can use one without the other.

- **It repairs traces.** After a fork, several calls can share one span, and one call can have several. Repair gives each call it can tell apart a span and an ID of its own. The agent’s code stays as it is: point its exporter, the part that sends the trace, at the address above. The exporter must send OTLP, OpenTelemetry’s own format, as JSON over HTTP.
- **It counts calls.** The count is kept in the **ledger**, a list outside the machines of the calls you wrap. This needs the package, which `npm pack` makes. The package needs Node 24, has no runtime dependencies and is not on npm.

### Count the calls

Wrap each call in the agent:

```ts
const forkex = new Forkex({ url: "http://10.64.255.201:4318", run: "nightly-review" });

const answer = await forkex.operation("chat", () => callModel(prompt), { responseId: (a) => a.id });

await forkex.close(); // this machine is done
```

### Fork the machine

A **worker** is a computer that runs the machines for Virtax. There, fork through the helper instead of calling Virtax directly. It captures the source, makes the forks and tells Forkex which machine came from which:

```ts
import { connect } from "virtax";
import { Run } from "forkex/virtax";

const client = await connect();
const run = new Run(client, { run: "nightly-review" });
// Create the source machine with run.labels. It can then write into this run only.
const { machines } = await run.fork(source, 2); // the forks may still be starting

// When the agents are done:
const { verdict, count, problems } = await run.report();
await run.forward("http://localhost:4318"); // repaired traces, to any OTLP/HTTP collector
```

The same answers on the command line. Inside this repository, the command is `node src/cli.ts`:

```sh
forkex report nightly-review                                # exits 0 for VERIFIED, 1 for UNVERIFIED, 2 for a failure
forkex traces nightly-review --to http://localhost:4318
forkex watch                                                # names the machine each new fork came from, as Virtax tells it
```

`watch` can't name machines made during a gap in Virtax's event stream. [What it needs and what it can't tell](docs/USING.md#ask-virtax-which-machine-came-from-which).

If a fork fails after it was announced, the run stays `UNVERIFIED`. See [what is removed and what can stay](docs/USING.md#when-a-fork-fails). You can also [do it over HTTP](docs/HTTP.md), without the helper.

### Roll back a machine

Save a point before a risky change. To go back, start a replacement from it, move the traffic, then stop the current machine, as in [Virtax's own guide](https://docs.virtax.dev/build/rollback.md):

```ts
const saved = await run.point(current, { name: "before-upgrade" }); // plain data: keep it as JSON if you like

// The change went wrong. `port` is the public port that sends to `current`.
const replacement = await run.rollback(current, saved, { name: "reviewer" });
await client.machine.until(replacement, "running");
await client.port.point(port, { machine: replacement, net: "eth0", port: 8080 });
await client.machine.stop(current, { wait: true }); // its agent calls forkex.close() before it exits
```

`rollback` never stops, removes or reroutes `current`, and it keeps the point. The run also counts what the old machine did, and stays `UNVERIFIED` until that machine has called `close()`. [More about rollbacks](docs/USING.md#rollbacks).

### List the undone calls

A replacement knows nothing of the calls made after the point. The provider has served them all the same, and the replacement may make them again. To list them:

```sh
forkex undone nightly-review            # in the whole run
forkex undone nightly-review mch_db98…  # by this replacement; add --json for the whole answer
```

```text
2 undone calls
  nightly-review/31e0…#1  chat  mch_db98…  msg_deda…
  nightly-review/339c…#2  chat  mch_00ca…  msg_fa24…
```

This is the run in [the first picture](#-forkex), with the IDs shortened and the run renamed. The first line is call 3 there, and the second is call 2. Each line has the call's id and name, the machine that made it, and the provider's answer id. In the repaired trace, their spans have `forkex.undone` set to `true`. There is no list while the run is `UNVERIFIED`. [How the list is made, and when it is not sure](docs/USING.md#undone-calls).

### Keep the spans a library writes

This agent calls the model through the OpenAI SDK, and [OpenTelemetry's instrumentation](https://www.npmjs.com/package/@opentelemetry/instrumentation-openai) writes a span for each call. These are the lines Forkex adds:

```ts
import { Forkex, forkSafeExport, ForkSafeIdGenerator } from "forkex";

const exporter = new OTLPTraceExporter({ url: "http://10.64.255.201:4318/v1/traces", ...forkSafeExport });
const provider = new TracerProvider({ idGenerator: new ForkSafeIdGenerator(), spanProcessors: [new BatchSpanProcessor({ exporter })] });
const forkex = new Forkex({ url: "http://10.64.255.201:4318", run: "nightly-review" });
const answer = await forkex.operation("chat", () => openai.chat.completions.create(request), { responseId: (a) => a.id });
await forkex.close(); // after the last call
```

Create the SDK client with `defaultHeaders: { connection: "close" }` and `maxRetries: 0`. [Why, and what was tried](docs/RESULTS.md#an-agent-whose-spans-a-library-writes).

## Try it

### Check the recorded runs, without a server

```sh
npm ci && npm run replay
```

The test provider writes a receipt for each call it serves. This checks all 35 recorded runs, the 25 with Forkex and the 10 without, against those receipts, then breaks copies of them to show that the check notices. It can't tell when someone has rewritten a recording so that all its files agree. For that, run it live.

### Run it live

You need a disposable x86-64 Linux machine with KVM, kernel 6.17 or later, Node 24, Python 3.11 or later, `sudo` without a password, a running SSH server and 24 GiB free on `/`. `scripts/one-host` installs Virtax on the machine it runs on. The installer works over SSH, so the script lets your user sign in to its own machine with a key, and makes one if there is none.

```sh
npm ci
scripts/one-host ~/virtax-one        # skip this if you have a cluster, and use its folder below
scripts/deploy ~/virtax-one          # adds the host service to cluster.toml
export PATH=~/.local/bin:$PATH        # where one-host puts vx
export VIRTAX_API=$(sed -n '/^\[cluster\]/,/^at/s/^at = "\(.*\)"/\1/p' ~/virtax-one/cluster.toml)
export VIRTAX_API_KEY=$(cat ~/virtax-one/.virtax-state/api-key)
node src/live/main.ts --matrix       # forked or left alone, 9 with Forkex and 9 without, about 100 seconds
node src/live/main.ts --rollbacks    # back to a point once, twice and after a kill, and a sleep
```

Each run removes the machines, points, disks and network it made. [The other runs, and how to clean up after an interrupted one](docs/RESULTS.md#repeat-the-runs).

## How it works

### How Forkex follows one model call

<picture>
  <source media="(max-width: 600px)" srcset="docs/images/architecture-phone.png">
  <img src="docs/images/architecture.png" width="830" alt="One model call in six steps. A new machine, started by a rollback, and Forkex stand side by side on a Virtax worker. The machine registers a call with Forkex. Forkex asks Virtax which machine called, writes the call in its ledger and sends back its number. The agent then calls the model provider directly, past Forkex, and the answer comes back to it. The machine sends Forkex the answer’s ID. Forkex reports 3 calls made: the second was undone, and the machine remembers the other 2. Forkex also repairs copied spans on their way to an OpenTelemetry collector.">
</picture>

Forkex writes each call in its ledger before it goes out, so it still counts a call undone by a rollback. Spans are the entries of a trace.

- **What the machine remembers** is what the agent has in its own memory after the rollback: the calls that finished before the saved point, and those the new machine has made since.
- **A copied span** is one entry that more than one machine holds and sends. Forkex keeps one of them.
- **Nothing goes to the collector by itself.** You send the repaired trace with a command, `forkex traces RUN --to URL`, or with `run.forward(URL)` in your code.
- **If Forkex can't be reached,** the agent's call still goes out, without being counted, and the report says `UNVERIFIED`. The cases that it can't notice are under [Limits](#limits).

### What Forkex uses of Virtax

| Virtax feature | What Forkex does with it | In the code |
|---|---|---|
| Host service | Keeps the ledger outside the machines, where no point can copy it. | [`src/service/main.ts`](src/service/main.ts) |
| `whoIs` | Asks which machine holds the address that a request came from. | [`src/service/server.ts`](src/service/server.ts) |
| Points | Saves a running machine once, as the start of its forks and replacements. | [`src/virtax.ts`](src/virtax.ts) |
| Forks | Starts copies from one point, and records which machine they came from. | [`src/virtax.ts`](src/virtax.ts) |
| Rollbacks | Starts a new machine from a saved point, to take the place of the old one. | [`src/virtax.ts`](src/virtax.ts) |
| Disks | Gives each fork and replacement its own copy of the boot disk. | [`src/virtax.ts`](src/virtax.ts) |
| Labels | Holds a labelled machine to its own run, and finds what a failed fork left. | [`src/service/server.ts`](src/service/server.ts), [`src/virtax.ts`](src/virtax.ts) |

### Repair, the ledger and the verdict

**Repair** can't bring back a span that never arrived. Spans with the same ID and different content, from different machines, are separate work, not copies: each gets its own ID, a link to the original, and its own machine's parent.

**The ledger** counts the calls you wrap, and does not depend on the trace arriving. When the client registers a call, it names the epoch it believes it is in. An epoch is the part of a run that one machine did, and the ledger gives each one an ID. A fork carries its source's memory, so it believes it is its source. If the worker says that epoch belongs to another machine, the caller gets a new epoch whose parent is the old one. Whoever makes the forks must declare them.

**The verdict** says whether you can rely on the count. `VERIFIED` means that every wrapped operation is accounted for, on every declared machine, apart from the cases listed under [Limits](#limits). [The reasons for `UNVERIFIED`, and the tests behind the verdict](docs/USING.md#what-the-verdict-means).

## Why the trace goes wrong

These are the three runs in [the picture above](#after-a-fork-the-trace-no-longer-shows-how-many-calls-were-made). One agent makes one model call in each of two tasks, and is forked into three machines. Only the instant of the capture changes.

| Capture | Spans delivered | Distinct span IDs | Calls the provider received | Forkex's count |
|---|---:|---:|---:|---:|
| before either call | 6 | 2 | **6** | 6 |
| between the calls | 6 | 2 | **4** | 4 |
| after both calls | 6 | 2 | **2** | 2 |

The first three number columns come from runs with stock OpenTelemetry JS, default settings and its own OTLP exporter. The last column comes from the same three cases, run again with Forkex. There are four causes, [measured on real forks](docs/FEASIBILITY.md):

1. **Every machine sends the finished spans.** One call looks like three. Flushing before the capture avoids this one.
2. **Every machine finishes the open spans, under one ID.** Three calls look like one. Flushing does not help.
3. **New spans get the same IDs.** Virtax gives the kernel new randomness as the fork starts, but generators inside the process go on from the copied state. `Math.random`, `crypto.randomUUID`, `crypto.randomBytes`, WebCrypto and OpenTelemetry's ID generator return the same values in every machine.
4. **Exports are lost.** A fork has a new address, so a connection its source kept open is dead. The stock exporter waits on it, times out and drops the batch.

Counting the provider's distinct answer IDs in the trace does better: it is right in 8 of 9 stock runs. In the ninth it says 2 where the provider served 4, because two machines' exports were lost, and nothing in the trace shows it.

## Results in numbers

35 live runs on Virtax 0.1.26, 25 with Forkex and 10 without:

| Kind of run | Runs | `VERIFIED` | `UNVERIFIED` |
|---|---:|---:|---:|
| Forked, or left alone, with Forkex | 9 | 8 | 1 |
| The same with stock OpenTelemetry | 9 | no ledger | no ledger |
| Rolled back, or put to sleep | 4 | 3 | 1 |
| A copy or Forkex killed | 10 | 6 | 4 |
| Agent on the OpenAI SDK, with Forkex | 2 | 2 | 0 |
| The same without Forkex | 1 | no ledger | no ledger |

Forkex answers `UNVERIFIED`, with the reason, when it can't know the count. In all 19 `VERIFIED` runs, the ledger matches the provider's receipts, answer ID by answer ID. The provider runs in its own machine, and Forkex never reads its receipts.

Each operation costs two durable writes, which added 12 to 18 ms at the median, measured on a laptop. [All tables, and the traces in Jaeger](docs/RESULTS.md).

The same 35 runs repeat on GitHub's own runners from [`prove.yml`](.github/workflows/prove.yml). All 35 were right [on Virtax 0.1.26](https://github.com/Zen-cronic/forkex/actions/runs/52793411482), in 17 minutes, and [on 0.1.27](https://github.com/Zen-cronic/forkex/actions/runs/52793416013). Right means that the count matches the receipts, or that Forkex says it can't know where that is so. A stock run has no count of its own, so there its repaired trace is checked against the receipts, allowing for the two cases that repair can't settle. There is no simulated fallback: without KVM, the workflow fails.

## Limits

- **Forkex counts calls, not money.** It never sees the provider's bill.
- **Only wrapped calls count, and one operation must be one request.** A retry inside the model SDK is not seen, so turn those off and retry around `operation`. The client is Node only for now.
- **A call in flight at the capture** is counted exactly only if each copy gets an answer with the provider's ID. If a copy's request fails, as in the recorded run, the run ends `UNVERIFIED` and names the call. Repair alone gets that case wrong.
- **A run must stay on one worker.** Each worker keeps its own ledger.
- **Forkex trusts any program on the worker** to declare the machines, without a password. Without a declaration, the run is `UNVERIFIED`.
- **Two kinds of work can go uncounted, and nothing shows it:** work after `close()` that never reached the ledger, and work of a process that died and was replaced in the same machine before it ever reached the ledger.
- **A restart from a point can hide a call.** If a machine dies after it starts or wakes from a point and before Virtax records that it runs, Virtax may start it again under the same id. This comes from reading Virtax's source, not from a run.
- **"Undone" is about memory only,** not about files or anything else the calls changed. It needs one agent process in each machine.
- **`rollback` copies the boot disk only,** and refuses a point that has a data disk.
- **Span repair reads OTLP as JSON,** not protobuf.

The [complete list](docs/LIMITS.md) has the size limits, the false alarms and the cases that repair can't settle.

## Contribute

Bug reports, ideas and changes are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) has the setup, the checks and what a good bug report holds.
