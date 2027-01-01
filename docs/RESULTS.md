# Results on Virtax 0.1.26

39 live runs, recorded in `evidence`: 36 on one worker and 3 on three workers. One of them [called OpenAI](#compared-with-openais-own-list), and the other 38 a stand-in. [100 more pairs of runs](#points-asked-for-during-a-call), with and without a quiet point, and [6,759 runs in one night](#a-night-of-random-moments) called the stand-in too. Each run's `manifest.json` names the commit it was recorded from, and for the night `plan.json` does. `npm run replay` checks them all again, without a server.

In all but the run on OpenAI, the provider is a stand-in for a model service. It runs in its own machine, which is never copied, and writes a receipt before it answers. Forkex never reads the receipts. Only the checker does, after Forkex's answer is on disk.

## Forks before, between and after the calls

18 runs, one run per row. With 1 machine, the agent was left alone, to compare. "Match" compares the provider's answer IDs one by one, not just the totals. The stock agent is OpenTelemetry JS with default settings, sending through its own OTLP exporter.

| Agent | Point saved | Machines | Spans delivered | Distinct ids | Distinct answers | Repaired | Ledger | Provider receipts | Repaired vs receipts | Ledger vs receipts | Ledger verdict |
|---|---|---:|---:|---:|---:|---:|---:|---:|---|---|---|
| forkex | after | 3 | 6 | 2 | 2 | 2 | 2 | 2 | match | match | VERIFIED |
| forkex | before | 3 | 6 | 6 | 6 | 6 | 6 | 6 | match | match | VERIFIED |
| forkex | between | 1 | 2 | 2 | 2 | 2 | 2 | 2 | match | match | VERIFIED |
| forkex | between | 3 | 6 | 4 | 4 | 4 | 4 | 4 | match | match | VERIFIED |
| forkex | between + flush | 3 | 4 | 4 | 4 | 4 | 4 | 4 | match | match | VERIFIED |
| forkex | between, fork of a fork | 4 | 8 | 5 | 5 | 5 | 5 | 5 | match | match | VERIFIED |
| forkex | inflight | 3 | 6 | 2 | 2 | 4 | 2 | 2 | NO MATCH | match | UNVERIFIED |
| forkex | open | 3 | 6 | 2 | 2 | 2 | 2 | 2 | match | match | VERIFIED |
| forkex | open, fork of a fork | 4 | 8 | 2 | 2 | 2 | 2 | 2 | match | match | VERIFIED |
| stock | after | 3 | 6 | 2 | 2 | 2 |  | 2 | match |  |  |
| stock | before | 3 | 6 | 2 | 6 | 6 |  | 6 | match |  |  |
| stock | between | 1 | 2 | 2 | 2 | 2 |  | 2 | match |  |  |
| stock | between | 3 | 6 | 2 | 4 | 4 |  | 4 | match |  |  |
| stock | between + flush | 3 | 2 | 2 | 2 | 2 |  | 4 | NO MATCH |  |  |
| stock | between, fork of a fork | 4 | 8 | 2 | 5 | 5 |  | 5 | match |  |  |
| stock | inflight | 3 | 6 | 2 | 2 | 4 |  | 2 | NO MATCH |  |  |
| stock | open | 3 | 6 | 2 | 2 | 2 |  | 2 | match |  |  |
| stock | open, fork of a fork | 4 | 8 | 2 | 2 | 2 |  | 2 | match |  |  |

The three mismatches are expected. In two, the point was saved during a call, which repair cannot settle. One is the stock exporter losing two machines' spans to dead connections.

Counting the provider's distinct answer IDs in the trace is right in 8 of the 9 stock runs. In the ninth, "between + flush", it says 2 where the provider served 4, because two machines' exports were lost, and nothing in the trace shows it.

### The same traces in Jaeger

The stock run whose point was saved before either call, as delivered. Three machines' calls sit under one `plan`, and Jaeger warns of duplicate span IDs:

![Jaeger, raw: one tree holding all three machines' calls, with orphaned plan, review and invoke_agent spans](jaeger-raw.png)

The same deliveries, repaired. One agent per machine, each with its own two calls:

![Jaeger, repaired: three separate agent trees, each with plan, review and one call under each](jaeger-repaired.png)

## Rolled back to a point

4 runs. The point is saved between the calls, so the replacement remembers the first call and makes the second again. "Undone" counts the calls that no machine still in place remembers.

| Run | Machines | Provider receipts | Ledger | Undone | Ledger verdict |
|---|---:|---:|---:|---:|---|
| rolled back once | 2 | 3 | 3 | 1 | VERIFIED |
| rolled back twice to one point | 3 | 4 | 4 | 2 | VERIFIED |
| killed in its second call, then rolled back | 2 | 3 | 3 | not sure | UNVERIFIED |
| hibernated and woken, to compare | 1 | 2 | 2 | 0 | VERIFIED |

In the killed run, the ledger names the call whose end nobody reported. The provider had served it, and its answer never reached the machine.

## An agent whose spans a library writes

3 runs. The agent calls the model through the OpenAI SDK, and OpenTelemetry's instrumentation writes a span for each call. [Using Forkex](USING.md#keep-the-spans-a-library-writes) has the lines Forkex adds.

| Agent | Point saved | Machines | Spans delivered | Distinct ids | Repaired | Provider receipts | Ledger | Undone |
|---|---|---:|---:|---:|---:|---:|---|---:|
| openai | between | 3 | 6 | 2 | 4 | 4 | | |
| openai-forkex | between | 3 | 6 | 4 | 4 | 4 | VERIFIED 4 | 0 |
| openai-forkex | between, rolled back once | 2 | 4 | 3 | 3 | 3 | VERIFIED 3 | 1 |

Every repaired call matches a receipt by its answer ID, and the mark on the undone call is on a span the library wrote.

Both agents create the SDK client with `defaultHeaders: { connection: "close" }`, because a connection kept open is dead in a fork, and `maxRetries: 0`, because the ledger can't see a retry inside the SDK. The SDK's defaults were not tried on a real fork.

Tried with `openai` 6.49.0 and `@opentelemetry/instrumentation-openai` 0.25.0 only, with chat completions that aren't streamed, against the stand-in provider.

## Something killed under way

10 runs, with the point saved between the calls and with each later call made to take 2.5 seconds. At a set time after the machines were released, one fork or Forkex's own service was killed. The provider served 4 calls in each run, or 3 where the fork died before its call.

| Killed | at 0 ms | at 750 ms | at 1,500 ms | at 2,750 ms | at 4,000 ms |
|---|---|---|---|---|---|
| a fork | UNVERIFIED | UNVERIFIED | UNVERIFIED | VERIFIED | VERIFIED |
| the service | UNVERIFIED | VERIFIED | VERIFIED | VERIFIED | VERIFIED |

`VERIFIED` always came with the right count: 4.

- **A fork killed at 2,750 or 4,000 ms** had already finished.
- **The service killed at 0 ms** gave the one `UNVERIFIED` service run. The machines got no answer from the ledger and went on working. Its count was 2 of 4, and it said that 3 machines had each made a call without it. The ledger has one of those three calls all the same.
- **The service killed at 2,750 ms** left only three of the four answers in the trace. The ledger still had all four, as the receipts do.

The kills land at fixed times, and the machines are not always equally far along, so a verdict can differ from run to run. On GitHub's runner, the fork killed at 2,750 ms ended `UNVERIFIED` [on Virtax 0.1.26](https://github.com/Zen-cronic/forkex/actions/runs/52793411482) and [on 0.1.27](https://github.com/Zen-cronic/forkex/actions/runs/52793416013). The service killed at 750 ms ended `UNVERIFIED` on 0.1.27 only.

In one repeat on GitHub, on Virtax 0.1.29, the service killed at 2,750 ms was down while all three machines sent their spans, so [every trace was lost](https://github.com/Zen-cronic/forkex/actions/runs/53106330642). The count was right all the same: 4 calls, 4 receipts, `VERIFIED`. That workflow run is red, because the check asks for spans in every run.

## Over several workers

Three runs of one agent on three workers. A worker is a computer that runs Virtax's machines. Each has its own Forkex, and a [collector](USING.md#several-workers) joins their lists:

- **Copies on other workers.** The agent is forked, and each copy starts on another worker. One copy is rolled back, and its new machine starts on a third worker.
- **Moved during a call.** The agent's machine moves to another worker while the provider still works on a call. Its answer arrives there.
- **A worker loses its power.** Copies work on three workers when one of those is cut off, in the middle of a call. The others go on and close. The report is recorded before the cut, while the worker has no power and after it is back.

| Run | Machines | Provider receipts | Ledger | Undone | Ledger verdict |
|---|---:|---:|---:|---:|---|
| copies on other workers | 4 | 5 | 5 | 1 | VERIFIED |
| moved during a call | 1 | 3 | 3 | 0 | VERIFIED |
| a worker lost its power | 4 | 8 | 8 | not sure | UNVERIFIED |

In the third run, 4.7 seconds after the cut, the report said that it was waiting only for the worker without power. That worker rejoined the cluster 14 seconds after its power was switched on again.

The third run ends `UNVERIFIED`, and that is right. When the worker came back, Virtax started its machine again and the agent in it began anew. The agent that had been running before the cut never called `close()`, so Forkex can't know whether it made more calls. That 8 is the right count is known only from the provider's receipts, which Forkex doesn't see.

## Compared with OpenAI's own list

One run that called OpenAI itself, on December 31, 2026 at 23:21 EST (January 1, 2027, 04:21 UTC). Each call was sent with `store: true`, so that OpenAI lists it. After the run, that list was set beside Forkex's.

The agent makes a call, a point is saved, and it makes two more. A rollback undoes those two, and the new machine makes them again. Then it is forked into two copies, and each of the three machines makes one call. One last call is sent past Forkex on purpose.

| Run | Machines | Ledger | Undone | Ledger verdict | OpenAI's list | In both | Only in OpenAI's list |
|---|---:|---:|---:|---|---:|---:|---:|
| rolled back once, then forked into two copies | 4 | 8 | 2 | VERIFIED | 9 | 8 | 1 |

The one call that only OpenAI's list has is the one that was sent past Forkex.

It ran on Virtax 0.1.26, with `openai` 6.49.0 and the model `gpt-4o-mini`. The agent ran in the image `node:24-slim`, and the program that led the run on Node 24.13.1. The recording has the IDs, times, model and metadata of OpenAI's list, and no prompt or answer. To check it again, without a network:

```sh
node scripts/compare-recorded.ts evidence/2026-12-31-openai
```

This uses the code of [`forkex compare`](USING.md#compare-with-the-providers-own-list), and is part of `npm run replay`. It also takes out the call that went past Forkex, and then both lists have the same calls. With the first page of OpenAI's list only, or with any other call taken out, they don't.

It is one run, with one model and short answers that weren't streamed. The program that made it isn't in this repository, so the commands below don't repeat it.

## Points asked for during a call

100 more pairs of runs, on January 1, 2027, from 00:46 to 01:19 EST. Both runs of a pair have the same agent and the same calls. One saves its point as soon as it is asked for, the other saves a [quiet point](USING.md#quiet-points), which waits until no call is under way.

**Each point was asked for in the middle of a call on purpose.** So 100 of 100 is no rate for everyday use. It shows what becomes of a run when that happens.

| Point | Runs | VERIFIED | UNVERIFIED | Count as in the receipts | Saved during a call |
|---|---:|---:|---:|---:|---:|
| saved at once | 100 | 0 | 100 | 100 | 100 |
| quiet | 100 | 100 | 0 | 100 | 0 |

Without `quiet`, each run was `UNVERIFIED` for the same reason: `uncertain`, a call that the new machine had only half done. The count was right all the same, but only the receipts show that, and Forkex doesn't see them.

Half of the pairs made a copy from the point, and half a rollback. No run failed, and each quiet point was saved in time. In one more run, Forkex's service was started with `FORKEX_QUIET=0`. It refused every quiet point, and nothing was saved or made.

| With a quiet point | Median | Longest |
|---|---:|---:|
| Until no call was under way | 1.33 s | 4.80 s |
| New calls held back, until the point was saved | 2.60 s | 6.49 s |

The second row is how long the agent stood still. Each call was made to take 0.5 to 5 seconds, and a quiet point can't be faster than the call it waits for.

The runs were on Virtax 0.1.26, in a local cluster with one control node and three workers. All machines were on one worker, with three runs at once. To check the recordings again, without a server:

```sh
node src/live/quiet-check.ts evidence/2027-01-01-quiet
```

It prints a row for each pair, and is part of `npm run replay`. The recordings are in one file for each kind of run, with a run on each line.

## A night of random moments

6,759 runs in one Ubuntu VM on a laptop, three at a time, from 19:36 EST on December 31, 2026 to 03:26 EST. In each, an agent made up to 8 calls of its own and was copied, rolled back or put to sleep. The moment was drawn at random, so nobody chose it. In 1,880 runs the plan also stopped a machine.

| What was done | VERIFIED, matching the receipts | VERIFIED, not matching | UNVERIFIED |
|---|---:|---:|---:|
| A fork or a rollback | 2,517 | 0 | 2,918 |
| Sleep and wake | 1,190 | 0 | 134 |
| All | 3,707 | 0 | 3,052 |

"Matching" means the same answer IDs, not just the same total, and the right list of undone calls. In 3 of the `VERIFIED` runs a machine never told what it remembers, so that list could be compared only in part.

**45 in every 100 runs ended `UNVERIFIED`.** In 2,226 of them the machine was saved or put to sleep during a call, somewhere between the agent asking Forkex for the call's number and telling it how the call ended. That is what the agent's own program noted, so at the edges of a call it can be off by one step. 2,147 of these were forks or rollbacks. A [quiet point](USING.md#quiet-points) waits for the calls that Forkex knows to be under way, and holds new ones back. None of these runs used one. In 3,025 of the 3,052 the count was right all the same, and in the other 27 it wasn't. Forkex can't tell which, so it doesn't claim either.

Two simpler ways to count, over the same runs:

- What the last machine remembers was another number than the provider's in 4,882 runs.
- The spans of the trace, before Forkex repairs it, gave another number in 1,308 runs.

The night was planned until 08:30 EST. It ended early because the laptop was shut down. The files don't show that: `end.json` only says that the program broke off. Runs that were under way then have no line and aren't counted.

To count the night again from its lines, with Node 24 and nothing installed:

```sh
node scripts/recount.ts evidence/2027-01-01-night
```

It draws each plan again from the seed, looks for missing numbers and compares the answer IDs itself. The lines hold what was compared. Full recordings of 135 runs are beside them. The rest isn't in the repository.

## What it costs

Each wrapped call costs two durable writes. Measured inside the machines, on a laptop with Virtax itself inside a VM, in three runs:

| 500 calls in a row by | Added at the median | At the 95th percentile |
|---|---:|---:|
| one machine | 14 to 18 ms | 23 to 32 ms |
| each of three machines at once | 26 to 36 ms | 38 to 77 ms |

## Repeat the runs

Set up the computer as in [Install Virtax and start Forkex](../README.md#1-install-virtax-and-start-forkex), then run these in the clone. `scripts/one-host` checks KVM, the kernel, `sudo` and the free space first, and stops if one is not enough.

| Command | What it runs |
|---|---|
| `node src/live/main.ts --matrix` | All 18 runs of the first table, in about 100 seconds |
| `node src/live/main.ts --rollbacks` | Rolled back once, twice and after a kill, and hibernated |
| `node src/live/main.ts --rollback once` | One of those: `once`, `twice`, `killed` or `sleep` |
| `node src/live/main.ts --library` | An agent built on the OpenAI SDK, forked and rolled back |
| `node src/live/main.ts --kills` | The runs with something killed |
| `node src/live/quiet.ts --pairs 100 --seed quiet --out FOLDER` | The 100 pairs with and without a quiet point, in about half an hour. `FOLDER` is a new one. With `--refused` in place of `--pairs 100`, the run for a service with `FORKEX_QUIET=0` |
| `node src/live/main.ts --workers --database FILE` | Copies on other workers, and a move, on [a cluster with a collector](USING.md#set-it-up). `FILE` is the collector's. With `--cut` and `--restore`, two programs of yours that take a worker's power away and give it back, also the third run |
| `node src/live/main.ts --agent forkex --checkpoint between --children 2` | One run |

The 35 runs on one worker that called the stand-in repeat on GitHub's own runners from [`prove.yml`](../.github/workflows/prove.yml), in 8 to 17 minutes. There is no simulated fallback: without KVM, the workflow fails.

Each run removes the machines, points, disks and network it made. A run that was interrupted cannot: `node scripts/clean.ts` lists what such runs left, and `node scripts/clean.ts RUN` removes it, going only by that run's label. One disk stays, `forkex-node24`: the Node image is pulled once per cluster, and machines boot from copies of it.
