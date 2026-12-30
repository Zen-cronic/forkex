# Limits

The complete list. The ones that matter most for deciding are also in the [README](../README.md#limits).

## What is counted

- Forkex counts calls, not money. It never sees the provider's bill.
- The ledger counts operations that go through the wrapper, and one operation must be one request. Turn off the model SDK's own retries (`maxRetries: 0` in the OpenAI SDK), and retry around `operation` instead. There are clients for Node and for Go, and everything else uses [HTTP](HTTP.md).
- A call under way at a fork, or when a point is saved, is counted exactly only if each copy gets an answer with the provider's ID. If a copy's request fails or has no ID, the run ends `UNVERIFIED` and names the call.

## Calls that can go uncounted

- `VERIFIED` can miss a call made after `close()` while Forkex can't be reached. A call after `close()` opens the machine again, and the run is `UNVERIFIED` until the next `close()`. But if that call can't reach Forkex, nothing shows it until the machine's next wrapped call or `close()` does. So call `close()` last. It asks a ledger that doesn't answer for 30 seconds, or for the `within` you give it.
- A process that never reached the ledger, did work and died, and was replaced in the same machine, leaves no trace. Use one client per machine and run.
- If a machine dies after it starts or wakes from a point and before Virtax records that it runs, Virtax may start it from that point again under the same id. A call made in that time can go uncounted. This comes from reading the source of Virtax 0.1.26 and 0.1.27, not from a run.

## False alarms

- A machine can be copied in the moment when the ledger's answer to its last report of a call, or to its `close()`, has arrived and is still unread. The copy then reads that answer as its own and sends no report itself. The run can stay `UNVERIFIED` although nothing was lost. That is a false alarm, never a wrong `VERIFIED`.
- If only the replies to a fork's announcement were lost, the run stays `UNVERIFIED` although no fork was made. See [when a fork fails](USING.md#when-a-fork-fails).

## Declarations and workers

- A run is declared by whoever forks the machines, and Forkex trusts that declaration. A machine cannot be declared twice with different facts.
- `forkex watch` can't name machines made during a gap in Virtax's event stream, for instance when a control node restarted while the connection was lost. It says that it may have missed events, but not which machines were made. On a quiet cluster it may say so only with the next event. A fork made in the seconds after such a restart, before `watch` is connected again, can be `unknown` too.
- `forkex watch` says `unknown` for a machine that ran before Virtax could be asked, one whose start was called off, one from a point taken before `watch` started, and one from a point taken of a hibernated machine. It doesn't yet compare what it learns with what a run declared.
- On one host with Virtax 0.1.26, `forkex watch` named all 200 forks of two measurements. With each question held back 75 ms, it named 25 of 50 forks made one after another. On two servers at AWS, it named all 100 forks and the 2 machines they came from.
- `forkex watch` needs event numbers that JavaScript can hold exactly, which are those below 2^53. Virtax counts them up from the cluster's first change, and a busy test cluster was at 49,400. At a larger number `watch` ends with exit code 2.
- An API key has no scopes in Virtax. The key for `forkex watch` can do anything in the cluster, so keep it with that command.
- The host service asks for no password. It goes by the caller's address: a machine may only send evidence, and any program on the worker itself may declare forks and read reports.
- Two machines' work is told apart by the worker, but only a machine that carries `run.labels` is held to its own run. Any other may write into any run by its name, and one that nobody declared makes that run `UNVERIFIED`.
- The host service keeps its ledger on one worker. A machine that is placed on another worker, or moves to one, reaches that worker's own copy, so a run must stay on one worker today.

## Span repair

- Repair is exact when each call has its own span and no call is under way at the fork. If two machines finish one open span with the very same end time and content, repair takes it for a copy.
- If a machine's own copy of a parent span is lost, its child spans hang under its source's copy.
- Span repair reads OTLP as JSON, not protobuf.
- Clocks in a fork can disagree with the source's, so Forkex never orders events by guest time.

## Rollbacks and undone calls

- `rollback` copies the boot disk only, and refuses a point that has a data disk or that was saved in another run.
- The list of undone calls has [limits of its own](USING.md#when-the-list-is-not-sure).

## Sizes

- One machine may open 1,000 epochs and store, over all its runs, 64 MiB of traces. One epoch may hold 100,000 operations, and one report lists 1,000 problems. At a limit the service refuses, and the run is `UNVERIFIED`.
- One run may announce 10,000 forks, and `fork` makes no machine for one more.
- One fork makes at most 1,000 machines.
- Reading the traces of a whole run stops at 64 MiB too.

## What the recorded runs can show

- The replay finds faults and damage in recorded runs, but it can't tell when someone has rewritten a recording so that all its files agree. For that, [repeat the runs](RESULTS.md#repeat-the-runs).
- The OpenAI SDK's default settings were not tried on a real fork. See [what was tried](RESULTS.md#an-agent-whose-spans-a-library-writes).
