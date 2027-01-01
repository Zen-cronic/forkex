# Limits

The complete list. The ones that matter most for deciding are also in the [README](../README.md#limits).

## What is counted

- Forkex counts calls, not money. It never sees the provider's bill.
- The ledger counts calls that go through the wrapper, and one wrapped call must be one request. Turn off the model SDK's own retries (`maxRetries: 0` in the OpenAI SDK), and retry around `operation` instead. There are clients for Node and for Go, and everything else uses [HTTP](HTTP.md).
- A call under way at a fork, or when a point is saved, is counted exactly only if each copy gets an answer with the provider's ID. If a copy's request fails or has no ID, the run ends `UNVERIFIED` and names the call. A [quiet point](USING.md#quiet-points) waits for such calls.

## Calls that can go uncounted

- `VERIFIED` can miss a call made after `close()` while Forkex can't be reached. A call after `close()` opens the machine again, and the run is `UNVERIFIED` until the next `close()`. But if that call can't reach Forkex, nothing shows it until the machine's next wrapped call or `close()` does. So call `close()` last. It asks a ledger that doesn't answer for 30 seconds, or for the `within` you give it.
- A process that never reached the ledger, did work and died, and was replaced in the same machine, leaves no trace. Use one client per machine and run.
- If a machine dies after it starts or wakes from a point and before Virtax records that it runs, Virtax may start it from that point again under the same id. This comes from reading the source of Virtax 0.1.26 and 0.1.27, not from a run. Forkex sees most such second lives by what they send, and then the run is `UNVERIFIED`. One call can still go uncounted: one that the point holds granted and not yet sent. Both lives send it, and nothing shows it while the first has told nobody, or only a worker that the next section says nobody can know of. What the first life sends of other work that was already on its way when the point was saved doesn't show it either: a single machine that lost an answer sends the same again.

- An outage of Forkex before `close()` isn't one of these cases. If a call couldn't be registered, the run is `UNVERIFIED` once the machine reports it. If only an answer's ID wasn't delivered, it is sent again at `close()`, and the run can still be `VERIFIED`.

## Several workers

- A run on several workers needs a [collector](USING.md#several-workers). Without one, a worker that sees that a machine of the run was elsewhere too reports the run as `UNVERIFIED`.
- Nobody can know of work on a worker of which nothing about the run ever reached the collector. `forkex report` lists that worker as not heard since the run, if the collector knows it at all.
- Nor can anybody know of work that a machine, or a second life of it, does after its worker was last heard, if that worker is then lost for good. If the worker comes back, its next hand-over shows the work. So a report says up to when it speaks.
- The clocks of the workers must agree within 2 seconds. A clock that was far ahead and is set back leaves runs on that worker `UNVERIFIED` until the time it had shown is reached.
- There is one collector, and it speaks plain HTTP. Keep it in a private network, or put a proxy with TLS before it. Whoever has the token may declare machines and read every run.
- While the collector is away, the workers go on by themselves and hand over later. If its file is lost, the workers hand over all they have again, but the declarations must be made again.
- If a worker's file is replaced by an older copy of it, that worker can no longer hand over. Start it with a new file.
- A collector cannot vouch for a run that began before its workers had this version of the service. On one worker, such a run goes on as before.
- A run has at most 256 journals. A journal is one worker's file, so a worker that starts with a new file has a second one.
- A client from before the collector cannot say which workers it was on. A run that such a client takes to several workers is `UNVERIFIED`. The Go client is one of these for now: keep its runs on one worker.
- A process that moves to another worker while two or more of its claims are on their way may leave the run `UNVERIFIED`, although nothing was lost.

## Counts that can be wrong in an `UNVERIFIED` run

- If Virtax runs one machine twice from the same point, both lives can report the same call with different answers. The run is `UNVERIFIED`, and its count can then be too low.
- If the service is replaced by a newer version while the reply to an agent's first call is lost, the agent sends that call again, and it is counted twice. The run is `UNVERIFIED`.

## False alarms

- A machine can be copied in the moment when the ledger's answer to its last report of a call, or to its `close()`, has arrived and is still unread. The copy then reads that answer as its own and sends no report itself. The run can stay `UNVERIFIED` although nothing was lost. That is a false alarm, never a wrong `VERIFIED`.
- If a machine is copied just before its first call, that call can reach Forkex while the point is still being saved. Forkex then takes the copy for a program that was started again, and the run is `UNVERIFIED` although the count is right.
- If only the replies to a fork's announcement were lost, the run stays `UNVERIFIED` although no fork was made. See [when a fork fails](USING.md#when-a-fork-fails).

## Declarations

- A run is declared by whoever forks the machines, and Forkex trusts that declaration. A machine cannot be declared twice with different facts.
- `forkex watch` can't name machines made during a gap in Virtax's event stream, for instance when a control node restarted while the connection was lost. It says that it may have missed events, but not which machines were made. On a quiet cluster it may say so only with the next event. A fork made in the seconds after such a restart, before `watch` is connected again, can be `unknown` too.
- `forkex watch` says `unknown` for a machine that ran before Virtax could be asked, one whose start was called off, one from a point taken before `watch` started, and one from a point taken of a hibernated machine.
- On one host with Virtax 0.1.26, `forkex watch` named all 200 forks of two measurements. With each question held back 75 ms, it named 25 of 50 forks made one after another. On two servers at AWS, it named all 100 forks and the 2 machines they came from.
- `forkex watch --check` exits 0 only when it knows the origin of every declared machine. A machine that ran before Virtax could be asked is `unknown`, and then it exits 1. That also holds for somebody else's machine, because it may be a copy of the run's.
- `forkex watch --check` checks copies only. A machine that was made anew and not declared is left out.
- Virtax keeps its last 50,000 events in the control node's memory. When `forkex watch --check` has heard more events than that, or when the control node was started again meanwhile, it says that there is a gap and exits 1. On a cluster where something happens all the time, it asks Virtax up to 100 times within 10 seconds, and if it can't catch up it says the same.
- Exit code 0 of the check is about what Virtax told. Virtax compares two states of the cluster to tell what happened, so a copy that was made and removed between the two has no event, and nobody hears of it. With several control nodes, the one that is asked may be behind, and a copy that it doesn't know of yet may be missing from the check. A copy that had run, stopped and been started again by then can look as if it was made anew.
- `forkex watch --check` was tried in four runs on one local cluster with one control node and three workers, Virtax 0.1.26. It exited 0 for a run as declared, and 1 for a copy that nobody declared, for a copy declared with the wrong origin, and after a restart of the control service. These four aren't among the recorded runs.
- `forkex watch` needs event numbers that JavaScript can hold exactly, which are those below 2^53. Virtax counts them up from the cluster's first change, and a busy test cluster was at 49,400. At a larger number `watch` ends with exit code 2.
- An API key has no scopes in Virtax. The key for `forkex watch` can do anything in the cluster, so keep it with that command.
- The host service asks for no password. It goes by the caller's address: a machine may only send evidence, and any program on the worker itself may declare forks and read reports.
- Two machines' work is told apart by the worker, but only a machine that carries `run.labels` is held to its own run. Any other may write into any run by its name, and one that nobody declared makes that run `UNVERIFIED`.

## Span repair

- Repair is exact when each call has its own span and no call is under way at the fork. If two machines finish one open span with the very same end time and content, repair takes it for a copy.
- If a machine's own copy of a parent span is lost, its child spans hang under its source's copy.
- Span repair reads OTLP as JSON, not protobuf.
- Traces go through Forkex's service. If it is down while a machine sends its spans, they are lost, unless the machine's exporter sends them again. The count doesn't depend on them. It comes from what the client tells the ledger, which the client sends again when no answer comes. If a call couldn't be registered even so, the run becomes `UNVERIFIED` once Forkex hears of it. [Some calls it never hears of](#calls-that-can-go-uncounted).
- Clocks in a fork can disagree with the source's, so Forkex never orders events by guest time.

## Rollbacks and undone calls

- `rollback` copies the boot disk only, and refuses a point that has a data disk or that was saved in another run.
- The list of undone calls has [limits of its own](USING.md#when-the-list-is-not-sure).

## Quiet points

- While a quiet point is saved, the agent starts no new call. That lasts as long as the longest call under way, and then until the point is saved. [How long it was in 100 runs](RESULTS.md#points-asked-for-during-a-call)
- Only `run.point` and `run.fork` can wait for calls. A point saved with `vx` or with Virtax's own client doesn't.
- The agent must use the Node client, made with `waits: true`, and must have begun a call in the run before. The Go client can't wait yet.
- It is for a run on one worker. With a collector, Forkex refuses it.
- After a restart of Forkex's service, a machine that made calls before it can't have a quiet point. Neither can a copy that had only said what came of its source's call, because the ledger's report doesn't tell the two apart. A copy made afterwards can. Forkex follows 10,000 machines at a time, and one that it had to forget is refused in the same way.
- A quiet point counts the calls that the machine's processes have told Forkex of. Use one agent process in each machine.
- A machine that had one number for two calls, and was given another one, can't have a quiet point in that run any more. Nobody can say then which of its calls are open. The Node client never asks for that on one worker.
- A call that couldn't be registered isn't waited for. The run is `UNVERIFIED` then, as it is without a quiet point.
- A machine that has more than 20,000 open calls from the machines it was copied from can't have a quiet point, and neither can one whose finished calls leave more than 20,000 gaps in their numbers.

## Comparing with the provider's list

`forkex compare` can show a call that one of the two lists lacks. It is no proof that nothing was missed.

- It sees only what was stored: OpenAI's Chat Completions that were sent with `store: true`. OpenAI then keeps their prompts and answers.
- A call outside Forkex that doesn't have the run's name in its metadata isn't in a list that was asked for by that name.
- The provider's list can lag behind the calls. An `unlisted` call may be there a little later.
- It can't tell that an earlier page is missing in the file. It sees only whether the last page says that there are more.
- A call that Forkex couldn't register has no ID in its ledger. `compare` can't name it, but says that there were such calls, and doesn't exit 0.
- The file may have at most 64 MiB.

## Sizes

- One machine may open 1,000 epochs and store, over all its runs, 64 MiB of traces on each worker. One epoch may hold 100,000 calls, and one report lists 1,000 problems. At a limit the service refuses, and the run is `UNVERIFIED`. Its count isn't sure then. Over several workers, each refuses by itself, and the collector counts what they took together.
- One machine may send one worker 1 GiB of claims, settlements and closes. One request may have 16 MiB. With a collector, a request that would have more than 24 MiB on its way there is refused.
- A claim, settlement or close that is refused at a limit leaves its run `UNVERIFIED`. The service notes 100 runs by name for each machine. After that a note stands for all runs whose names begin alike, and makes them all `UNVERIFIED`. So can a request that is too large for its run to be found.
- One machine may have 10,000 calls under way. With more, all still run and are counted, and the run is `UNVERIFIED`.
- A collector works on one report at a time. While it makes a large one, hand-overs and other reports wait.
- One run may announce 10,000 forks, and `fork` makes no machine for one more.
- One fork makes at most 1,000 machines.
- Reading the traces of a whole run stops at 64 MiB too.

## What the recorded runs can show

- The replay finds faults and damage in recorded runs, but it can't tell when someone has rewritten a recording so that all its files agree. For that, [repeat the runs](RESULTS.md#repeat-the-runs).
- Only one recorded run called OpenAI itself. The others called a test provider.
- In the [100 pairs with and without a quiet point](RESULTS.md#points-asked-for-during-a-call), each point was asked for in the middle of a call on purpose. They don't show how often that happens in everyday use. All their machines were on one worker, and they called a test provider.
- The OpenAI SDK's default settings were not tried on a real fork. See [what was tried](RESULTS.md#an-agent-whose-spans-a-library-writes).
