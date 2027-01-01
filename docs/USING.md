# Using Forkex

The details behind [Get started](../README.md#get-started) in the README, which has a whole example. To do the same without the helper, see [HTTP.md](HTTP.md).

## A real model call

This changes the two files of [Get started](../README.md#3-wrap-each-model-call) so that the agent calls the OpenAI SDK. Any other SDK goes in the same way.

In `agent.mjs`, replace `callModel`:

```js
import OpenAI from "openai";

// Reads OPENAI_API_KEY. Without the header, a new machine waits on a connection that only the old one had.
const openai = new OpenAI({ maxRetries: 0, defaultHeaders: { connection: "close" } });
const callModel = (prompt) => openai.chat.completions.create({
  model: "gpt-4o-mini", // or any other model
  messages: [{ role: "user", content: prompt }],
});
```

In `rollback.mjs`, install the SDK in the machine as well. It comes from npm now, so `--offline` goes:

```js
  + " npm install ./forkex.tgz openai@6.49.0 && exec node agent.mjs";
```

Then give the machine the key. Put these lines before `machine.create`, and the `env` line into it:

```js
const store = await client.secret.createStore({
  name: "review", secrets: { OPENAI_API_KEY: process.env.OPENAI_API_KEY },
});
```

```js
  env: { OPENAI_API_KEY: client.secret.ref(store, "OPENAI_API_KEY") },
```

Run it with `OPENAI_API_KEY` set in your shell.

- **The network.** A machine may send anything out unless its network device has [egress rules](https://docs.virtax.dev/concepts/networks.md#egress-rules). With rules, allow the model provider and npm. A new machine gets the rules of the point.
- **Every point holds the key.** The key is a variable in the machine's memory, and a point is a copy of that memory. Whoever can start a machine from the point can read the key in it, [as Virtax's guide says](https://docs.virtax.dev/build/secrets.md). Use a key that you made for this alone.
- **Revoke the key when you are done.** Removing the points is not enough. Virtax frees the disk space of a point and doesn't wipe it. After one run with a real key, every point was removed and Virtax listed none, and the key was still on the cluster's disk.
- **`scripts/clean.ts` leaves the secret.** Remove it after the machines with `await client.secret.removeStore(store)`, or with `vx secret store remove` and the store's ID.

These changes follow Virtax's documentation. [One recorded run](RESULTS.md#compared-with-openais-own-list) called OpenAI, with its key given to the machine in this way. The other recorded runs with the OpenAI SDK used a test provider, and no real key.

### When the first call fails

`rollback.mjs` then ends with an error that says whether the agent's machine still runs. It gives up after about 5 minutes in any case. `npx forkex report nightly-review` says what became of the call:

- **A line with `failed`:** `callModel` threw an error. Check the key, the model's name and the network's egress rules.
- **A line with `was registered, and nobody said what came of it`:** the call was still under way. While the machine runs, `~/.local/bin/vx machine logs` with its ID shows what the agent has printed.
- **`0 calls`:** no call was registered. Check `agent.mjs`, the `npm install` in `rollback.mjs`, and the address in `url`.
- **None of these:** the provider answered, but `responseId` found no ID in the answer.

Then [try again](../README.md#5-run-it-and-read-the-report) with another run name.

## Stop the old machine

After a rollback the old machine is still there, and the run stays `UNVERIFIED` until its agent has called `close()`. How that happens depends on the agent:

- **It ends by itself,** as in Get started. It calls `close()` after its last call, its program ends, and Virtax stops the machine.
- **It keeps running.** Virtax sends the program `TERM` when you stop the machine, so close there:

  ```js
  process.once("SIGTERM", async () => {
    await forkex.close({ within: 25_000 }); // waits for calls under way
    process.exit(0);
  });
  ```

  Then stop it with `await client.machine.stop(current, { grace: 30, wait: true })`. Without `grace`, Virtax ends the machine after 10 seconds. This agent doesn't end by itself, so change the two lines of `rollback.mjs` that wait for `"stopped"`. Before the rollback, wait for the second answer, and after it for the third, which the new machine gets:

  ```js
  await answers(2, current); // in place of the first line
  await answers(3, newMachine); // in place of the second
  ```

  Then stop the new machine in the same way.
- **It crashed, or it was killed.** Nothing can close it any more. The report says `UNVERIFIED`, and there is no complete list of undone calls. [Those that are certain](#after-a-crash) can still be listed. The line about the machine ends in `has not said it is done`, or in `was expected and never heard of` if it never reached Forkex.

## What the verdict means

`VERIFIED` means that every wrapped call is accounted for, on every machine the run declared, apart from the cases under [Calls that can go uncounted](LIMITS.md#calls-that-can-go-uncounted) and, for a run on several workers, under [Several workers](LIMITS.md#several-workers). It counts requests only if one wrapped call makes one request: a retry hidden inside the model SDK is not seen.

When Forkex cannot know, it says so. A run is `UNVERIFIED` when it has any of these:

- A call that was under way at a fork or when a point was saved, if a copy's request failed or its answer had no ID. It may or may not have reached the provider twice. Repair alone gets that case wrong. The ledger names the call.
- A call whose end nobody reported.
- A call that couldn't be registered because the ledger was out of reach, once the machine reports it. If only an answer ID couldn't be delivered, `close()` sends it again, and the run can still be `VERIFIED`.
- A machine that never said it was done, or that was declared and never heard of.
- A fork whose process died and began anew.
- Two calls with the same answer ID.
- A fork that was announced and never declared.
- Machines that were never declared.
- A worker the run was on that is behind, or that was not heard after the run ended.
- A machine that lived twice under one ID.

Nothing in the machine has to notice the fork when it happens, and no guest hook is needed. For a `VERIFIED` run, whoever makes the forks must still declare them. The helper does.

### How that is tested

Two tests run the real client through random histories, 3,000 each and one fixed one each. Both copy the process at any `await`, also while an answer has arrived and is still unread.

- In `test/model.test.ts` nothing is lost, and every run must be `VERIFIED`.
- `test/model-harsh.test.ts` also loses, repeats and delays messages, and kills and restarts the process.

Every `VERIFIED` is compared with what the provider really received, apart from two losses that [Limits](LIMITS.md#calls-that-can-go-uncounted) names: work after `close()` that never reached the ledger, and a process that was replaced before it ever did.

## How the ledger tells machines apart

The ledger counts the calls you wrap, and does not depend on the trace arriving. When the client registers a call, it names the epoch it believes it is in. An epoch is the part of a run that one machine did, and the ledger gives each one an ID. A copy carries its source's memory, so it believes it is its source. If Virtax says that the epoch belongs to another machine, the caller gets a new epoch whose parent is the old one. Whoever makes the copies must declare them, and the helper does.

## Forks

```ts
import { connect } from "virtax";
import { Run } from "forkex/virtax";

const client = await connect();
const run = new Run(client, { run: "nightly-review" });
const { machines } = await run.fork(source, 2); // `source` is a running machine that was made with run.labels

// When the agents are done:
const { verdict, count, problems } = await run.report();
```

`run.fork` saves a point of the source, gives each copy its own copy of the disk and its source's network rules, and tells Forkex that a fork is coming and then which machine came from which. The copies start on the source's worker, unless [`on` names others](#in-your-own-program). The forks may still be starting when it returns.

Create the source machine with `run.labels`. It can then write into this run only.

### When a fork fails

If anything fails half way, `fork` removes what it made and throws the first error. It asks Virtax for everything with the label `forkex.fork` and this fork's id, so it also finds a machine whose creation was never confirmed. One that Virtax makes only after that stays, with the run's label.

When Virtax refuses or fails, `point`, `fork` and `rollback` throw a `VirtaxFailure`. Its message names the step and the kind, such as `making the machine failed: exhausted, no-room`. What Virtax said is left out, because it can repeat your key. To tell failures apart, use `kind` and `code`, which are the `class` and `code` of Virtax's own failures. Either is missing when Virtax gave none that is known.

```ts
import { VirtaxFailure } from "forkex/virtax";

try {
  await run.fork(source, 2);
} catch (error) {
  if (error instanceof VirtaxFailure && error.kind === "exhausted") console.error("no room for the copies");
  else throw error;
}
```

An announcement or a declaration that gets no answer, or a server error, is sent up to three times first.

Once the fork is announced, a failure leaves the run `UNVERIFIED` for good, because a fork may have worked before it was removed. The one exception is a declaration that arrived and whose replies were lost, if every fork had already said it was done. If only the replies to the announcement were lost, that is a false alarm.

## Quiet points

When a point is saved in the middle of a call, each copy starts with that call half done, and the run can end `UNVERIFIED`. A **quiet point** is saved only when none of the machine's calls is under way. New calls wait until it is saved.

In the agent, make the client with `waits: true`:

```js
const forkex = new Forkex({ url: "http://10.64.255.201:4318", run: "nightly-review", waits: true });
```

Then add `quiet` where you save a point or fork:

```js
const saved = await run.point(current, { name: "before-review", quiet: { within: 60_000 } });
const { machines } = await run.fork(source, 2, { quiet: { within: 60_000 } });
```

`within` says how long to wait for the calls that are under way, in milliseconds, from 1,000 to 600,000. Choose more than your longest call takes.

- **The agent stands still meanwhile.** It starts no new call until the calls under way have ended and the point is saved. After a fork's point is saved, its calls go on before the copies are made. In 100 recorded runs, whose calls were made to take 0.5 to 5 seconds, new calls were held back for 2.6 s in the median and 6.5 s at the longest. A quiet point can't be faster than the call it waits for, so with longer calls it takes longer.
- **Don't make a wrapped call inside another one.** The inner call waits for the point, and the point waits for the outer call, until `within` is over.
- **If a call is still under way after `within`,** no point is saved, and the error says how many there are.
- **If Forkex hears of a call while the point is saved,** or its service is started again just then, the point is removed and `run.point` throws. If the point can't be removed, the error names it, so that you can remove it yourself.
- **If your program stops half way,** the agent's calls go on by themselves, at most a minute after `within` is over.

A quiet point has `quiet: true` in what `run.point` returns. `run.fork` returns only if its point was quiet.

It removes one reason for `UNVERIFIED`, a call that was under way at the point. [The others](#what-the-verdict-means) stay, such as a machine that is stopped before its agent has called `close()`. [Which machines can't have a quiet point](LIMITS.md#quiet-points)

[100 pairs of runs, with and without it](RESULTS.md#points-asked-for-during-a-call)

## Rollbacks

Start the new machine beside the old one, send requests to the new one, then stop the old one, as in [Virtax's own guide](https://docs.virtax.dev/build/rollback.md). If a public port sends to the old machine, `client.port.point` makes it send to the new one:

```ts
const saved = await run.point(current, { name: "before-upgrade" });
const newMachine = await run.rollback(current, saved, { name: "reviewer-2" });
await client.machine.until(newMachine, "running");
await client.port.point(port, { machine: newMachine, net: "eth0", port: 8080 }); // `port` is what client.port.allocate gave
await client.machine.stop(current, { wait: true }); // its agent calls forkex.close() before it exits
```

The new machine has a new id and a new address. `rollback` never stops, removes or reroutes `current`, and it keeps the point, so you can go back to it again. The saved point is plain data, so you can keep it as JSON.

It copies the boot disk only, and refuses a point that has a data disk or that was saved in another run.

Rolling back does not take back calls that were made. The run counts what the old machine did as well, and stays `UNVERIFIED` until that machine has said it is done. If it is stopped before its agent has called `close()`, the run stays `UNVERIFIED`.

The report's `machines` lists each declared machine, the one it came `from` and the one it `replaces`.

## Undone calls

A new machine starts with the memory of the point, so it knows nothing of the calls the old machine made after it. The provider has answered those all the same, and the new machine may make them again.

- **For a whole run,** a call is undone when no machine that is still in place remembers it. The work of a fork that nobody replaced is never listed.
- **For one new machine,** after several rollbacks, the list goes back through every machine that was replaced.

In code, `await run.undone()` answers for the run, and `await run.memory(newMachine)` answers `remembered` and `undone` for a machine.

### After a crash

A machine that crashed can't close, so its run stays `UNVERIFIED`. `forkex undone RUN --at-least` still lists the calls that are certainly undone: the provider answered them, and no machine in place remembers them.

After them it lists the calls without an answer ID that no machine in place remembers. The provider may have answered those, so check there before you repeat them.

- A call may be missing from both lists: one that never reached Forkex, and one that a machine in place may remember. After a crash in a chain of rollbacks, that can be every call from before the machine that crashed.
- The list is of the moment you ask. A machine made later, from a point that was saved after a call, remembers that call again. The same holds for plain `undone`.
- There is a list only when every machine in place has closed, and each machine that was replaced has one in place that follows it.
- The reasons in the report may only be `unclosed`, `silent`, `unsettled` and `uncertain`. With any other, such as `missed` or `repeated`, there is no list, because a machine might remember a call that the report doesn't show. The command says which reason it was.

In code, `await run.undoneAtLeast()` answers `{ sure: true, undone, open }`, or `{ sure: false, why }` when there is no list.

### In the repaired trace

The span of an undone call has the attribute `forkex.undone`, set to `true`. The span must carry the provider's answer id as `gen_ai.response.id`, whichever library made it. Nothing is marked while the list is not sure, or when you ask for the traces of named machines.

### When the list is not sure

- There is no complete list while the run is `UNVERIFIED`, for instance when the old machine was killed in the middle of a call. [`--at-least`](#after-a-crash) lists the calls that are certain.
- It needs one agent process in each machine. With more, it says it is not sure.
- When one machine gave two different answers to the same call it inherited, the list of undone calls is not sure.
- It is about the memory each machine had when it closed, not about files or anything else the calls changed.

## Compare with the provider's own list

`forkex compare` sets the model provider's own list of calls beside Forkex's, and names each call that only one of them has. It works with OpenAI's Chat Completions, which OpenAI lists when they were sent with `store: true`. Forkex never asks OpenAI and never gets the key for it: it reads a file.

**With `store: true`, OpenAI keeps the prompt, the answer and the metadata of each call.** Use it only for runs whose texts may stay there. `openai.chat.completions.delete(ID)` deletes one.

1. Send the run's name and the call's key along. In `agent.mjs`, with the OpenAI SDK as in [A real model call](#a-real-model-call), replace `callModel` and `ask`:

   ```js
   const callModel = (prompt, key) => openai.chat.completions.create({
     model: "gpt-4o-mini",
     messages: [{ role: "user", content: prompt }],
     store: true,
     metadata: { run: "nightly-review", forkex: key },
   });
   const ask = (prompt) =>
     forkex.operation("chat", ({ key }) => callModel(prompt, key), { responseId: (a) => a.id });
   ```

   `key` is another one for each call, and says which call of the run it is. It is no secret.

2. After the run, fetch the list with every page. Save this as `list.mjs` in a project with the `openai` package:

   ```js
   // list.mjs
   import OpenAI from "openai";

   const openai = new OpenAI(); // reads OPENAI_API_KEY
   const first = await openai.chat.completions.list({ metadata: { run: process.argv[2] }, limit: 100 });
   for await (const { data, has_more } of first.iterPages()) {
     const calls = data.map(({ id, metadata }) => ({ id, metadata })); // no prompt and no answer
     console.log(JSON.stringify({ data: calls, has_more }));
   }
   ```

   It sends `GET /v1/chat/completions?metadata[run]=nightly-review&limit=100`, and for each further page the same with `&after=` and the last ID. A file with OpenAI's whole answers works too. `compare` prints nothing of the prompts and answers in it.

3. Compare:

   ```sh
   node list.mjs nightly-review > list.jsonl
   npx forkex compare nightly-review --with list.jsonl
   ```

When both have the same calls, it ends with `Both lists have the same 3 calls.` Otherwise there is a line for each call that differs:

| It says | What it means |
|---|---|
| `outside` | The provider's list has a call that Forkex doesn't know, for instance one that isn't wrapped |
| `twice` | The provider's list has another answer to a call than Forkex has, for instance because the SDK sent it again |
| `unreported` | The provider answered a call, and nobody told Forkex |
| `unlisted` | Forkex has a call that isn't in the provider's list: it wasn't stored, or isn't listed yet |
| `open` | Nobody said what came of a call, and the provider's list has nothing of it either |

- A call that failed without an answer ID is counted in the first line. If the provider's list doesn't have it either, that is no difference.
- It doesn't change the verdict, which is printed in the first line. An `UNVERIFIED` run can have the same calls in both lists.
- It doesn't say that the lists are the same when one may lack calls: when the last page says that there are more, when Forkex couldn't register a call, or when a worker hasn't told everything yet. Just after a run over several workers, ask again a few seconds later.

[What it can't see](LIMITS.md#comparing-with-the-providers-list)

## Several workers

A machine that forks, moves or wakes on another worker reaches that worker's own service. Each service answers its machines by itself and hands what it was told to one collector, which puts the run together.

### Set it up

These steps go from a Virtax cluster without Forkex to a `VERIFIED` run. Type all of them on one computer: the one with your `cluster.toml`, from which Virtax was installed. The collector runs there too, so every worker must reach it. It is better not a worker, because a collector stops with its worker. You need Node 24, Python 3.11 or later, `git`, `openssl`, `vx` and `sudo` without a password.

1. Get Forkex. The first two lines are yours to change: the folder of `cluster.toml`, and this computer's address as the workers reach it. If your control node is another computer, put its address in `VIRTAX_API`.

   ```sh
   cluster=~/cluster
   address=10.0.0.10
   git clone https://github.com/Zen-cronic/forkex
   cd forkex
   npm ci
   export PATH=~/.local/bin:$PATH VIRTAX_API=$address VIRTAX_API_KEY=$(cat $cluster/.virtax-state/api-key)
   vx node list
   ```

   The last line must list your workers as `serving` and `alive`.

2. Make a token that the workers and the collector share, in a file that only you can read, and give it to Virtax as a secret.

   ```sh
   (umask 077; echo "FORKEX_COLLECT_TOKEN=$(openssl rand -hex 32)" > ~/forkex-collect.env)
   vx secret store create --name forkex --env-file ~/forkex-collect.env
   ```

   It prints the ID of the new store, which begins with `sto_`.

3. Start the collector, here as a systemd service, so that it comes back after a restart. It speaks plain HTTP, so use a private address, or put a proxy with TLS before it.

   ```sh
   sudo tee /etc/systemd/system/forkex-collect.service >/dev/null <<END
   [Unit]
   Description=The collector of Forkex
   Wants=network-online.target
   After=network-online.target
   StartLimitIntervalSec=0

   [Service]
   User=$USER
   UMask=0077
   EnvironmentFile=$HOME/forkex-collect.env
   ExecStart=$(node -p process.execPath) $PWD/src/cli.ts collect --listen $address:7411 --database $HOME/forkex-collect.sqlite
   Restart=always
   RestartSec=2

   [Install]
   WantedBy=multi-user.target
   END
   sudo systemctl enable --now forkex-collect
   ```

4. Deploy Forkex to every worker. Put the store's ID from step 2 in place of `sto_…`. This takes about a minute with three workers, because Virtax restarts them one at a time.

   ```sh
   scripts/deploy $cluster --collect http://$address:7411 --secret sto_…/FORKEX_COLLECT_TOKEN
   ```

   It ends with one line for each worker, with `"ok":true`. `cluster.toml` now has the collector's address and the names of the store and the secret, never the token. Later deployments keep them, so they need only `scripts/deploy $cluster`.

5. See that every worker reaches the collector.

   ```sh
   export FORKEX_SERVICE=http://$address:7411 $(cat ~/forkex-collect.env)
   node src/cli.ts workers
   ```

   Each worker calls about every two seconds, so this lists all of them:

   ```
   worker-0 (99085867): heard 0.6 s ago
   worker-1 (01193362): heard 1.2 s ago
   worker-2 (a865562a): heard 0.1 s ago
   ```

   It exits 1 when one has been silent for more than 10 seconds. A worker that never called is not listed. On such a worker, look at `/var/lib/virtax/services/host/forkex/log`: the service says there why it can't hand over.

6. Play two runs with the example agent. In the first, its copies start on other workers, and one is rolled back. In the second, it moves to another worker during a call. This needs three workers.

   ```sh
   node src/live/main.ts --workers --database ~/forkex-collect.sqlite
   ```

   It ends with a table that says `VERIFIED` for both, and removes the machines it made. The names of the runs are the folders in `runs/live`. Ask for the report of one:

   ```sh
   node src/cli.ts report $(ls runs/live | grep spread | tail -1)
   ```

Keep the workers' clocks within 2 seconds of each other, for instance with NTP.

### In your own program

Give `Run` the collector instead of the host service. In the machines nothing changes.

```ts
const run = new Run(client, { run: "nightly-review", collect: { url: process.env.FORKEX_SERVICE!, token: process.env.FORKEX_COLLECT_TOKEN! } });
const { machines } = await run.fork(source, 2, { on: ["worker-1", "worker-2"] }); // one name for each copy, or one for all
const newMachine = await run.rollback(current, saved, { on: "worker-2" });
```

Without `on`, copies start on their source's worker, and the new machine of a rollback on the worker of the machine it replaces. A name that is not a worker, or one that is drained or dead, is refused before anything is made.

### When a report is complete

A worker hands over a moment after it has answered, so **right after a call, a report can be of a part**. Mostly it is `UNVERIFIED` then, with a count that is too low or 0. But an agent can close, go on and call again, and then the run is `VERIFIED` for a while, without the calls that have not arrived yet. The verdict alone does not say that a run is over.

The report says up to when it speaks, in `until`. So first wait until your program knows that every agent has closed, for instance because the machines have stopped. Then ask until the report is `VERIFIED` and speaks of a later moment:

```ts
const closed = Date.now(); // every agent has closed by now
let report = await run.report();
const isComplete = () => report.verdict === "VERIFIED" && (report.until ?? 0) > closed + 2_000; // clocks may differ by 2 s
while (!isComplete() && Date.now() < closed + 30_000) {
  await new Promise((resolve) => setTimeout(resolve, 500));
  report = await run.report();
}
console.log(isComplete() ? "complete" : "not complete", report.verdict, report.count, report.problems);
```

This needs the clock of the computer it runs on to be within 2 seconds of the workers' clocks as well. If the report is `UNVERIFIED` in the end, its problems say why. `absent` or `unheard` name a worker that the report still waits for, for instance one that lost its power. Any other problem stays, such as a machine that was stopped before its agent closed.

A run can be `VERIFIED` about 5 seconds after its last machine closed: every worker it was on must first say that it has nothing more. The report says up to when it speaks, and has a line for each worker of the run that tells whether a part of its ledger is missing. A worker that the run shows nothing of, and that was not heard since, is named too. It does not change the verdict.

A worker is named by its host name, or by `worker` in the service's `config`. If the collector's computer restarts, the workers go on by themselves and hand over what is missing. A version of the collector that keeps other tables refuses an older file and says so. Give it a new file and declare the machines again, and the workers hand over all they have. [What a collector cannot know](LIMITS.md#several-workers).

## Repaired traces

After a fork, several calls can share one span ID, and one call can have several spans. Repair gives each call it can tell apart one span with an ID of its own. Spans with the same ID and different content, from different machines, are separate work, not copies: each gets its own ID, a link to the original, and its own machine's parent. Repair can't bring back a span that never arrived.

Repair works without the package, and the agent's code stays as it is. Point the agent's exporter at `http://10.64.255.201:4318`. It must send OTLP, OpenTelemetry's own format, as JSON over HTTP.

Forkex keeps each trace under the machine that sent it, so the run needs its machines declared. `run.point`, `run.fork` and `run.rollback` declare the machines they work with. Declare any other machine with `await run.expect(machine)`, or on the worker with its ID:

```sh
curl -d '[{"machine": "mch_a…", "from": null}]' "http://10.64.255.201:4318/forkex/expect?run=nightly-review"
```

A copy that you made without the helper [needs its source as well](HTTP.md#declare-a-fork). You can declare a machine before or after it sends its trace. In a run without any, `forkex traces` fails with `name a run with declared machines`.

Then send the repaired trace to your collector with `forkex traces RUN --to URL`, or with `await run.forward(URL)`.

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

Create the SDK client with `defaultHeaders: { connection: "close" }` and `maxRetries: 0`. [Why, and what was tried](RESULTS.md#an-agent-whose-spans-a-library-writes).

## Command line

In a project with the package, the command is `npx forkex`. Inside this repository it is `node src/cli.ts`. It answers on the worker only, unless you give it the address of a [collector](#several-workers).

| Command | What it does | Exit code |
|---|---|---|
| `forkex report RUN` | Says whether the run's count can be relied on | 0 for `VERIFIED`, 1 for `UNVERIFIED`, 2 for a failure |
| `forkex undone RUN` | Lists the calls undone in the whole run | 0 when it is sure, also when nothing was undone, 1 when it is not sure, with the reason, 2 for a failure |
| `forkex undone RUN --at-least` | Lists the calls that are certainly undone, also after a crash | The same |
| `forkex undone RUN MACHINE` | Lists the calls undone when this machine took another's place | The same |
| `forkex traces RUN` | Prints the repaired traces as OTLP JSON. With `--to URL`, sends them to an OTLP/HTTP collector instead | 0, or 2 for a failure |
| `forkex compare RUN --with FILE` | Sets the [provider's own list of calls](#compare-with-the-providers-own-list), which is in `FILE`, beside Forkex's | 0 when both have the same calls, 1 when they differ or one may lack some, 2 for a failure or a file it can't use |
| `forkex collect --listen ADDRESS:PORT --database FILE` | Runs the [collector](#several-workers) until it is stopped | 2 when it cannot start, for instance without `FORKEX_COLLECT_TOKEN` |
| `forkex workers [--json]` | Lists the workers that the [collector](#set-it-up) knows, with the time since each called | 1 when one has been silent for more than 10 seconds or has not called since the collector started, or when there is none, 2 when it cannot ask |
| `forkex watch` | Says which machine each new one came from, as Virtax tells it, until you stop it | 0 when stopped, 2 when a variable or the `virtax` package is missing, Virtax can't be reached within about 10 seconds, it refuses the key, or its event numbers are too large to follow exactly |
| `forkex watch --check RUN` | Watches like `forkex watch`. When you stop it, it compares what Virtax told with the machines the run declared | 0 when every machine is as declared and no other copy was seen, 1 when one isn't, or when that can't be known, 2 when Virtax or Forkex can't be asked, or at a second signal |

Add `--json` to `report`, `undone` or `compare` for the whole answer.

`report`, `undone`, `traces`, `compare` and `workers` take the address of the service from `--service` or `FORKEX_SERVICE`. For a collector, give its address there and its token in `FORKEX_COLLECT_TOKEN`.

### Ask Virtax which machine came from which

Forkex trusts whoever forks the machines to declare them. `forkex watch` asks Virtax itself. It follows the cluster's event stream and prints one line for each machine made after it started:

```text
mch_a… made anew
mch_b… came from mch_a… at pnt_1…
mch_c… unknown: asked too late, Virtax no longer says what it started from
```

It needs the `virtax` package, and the cluster's address and an API key in `VIRTAX_API` and `VIRTAX_API_KEY`. Virtax has no scopes for API keys, so this one can do anything in the cluster. Give it to this command only, and never to the host service or a machine. `watch` never prints it.

- Start it before the point is taken. A machine that starts from an older point is `unknown`.
- Virtax says which point a machine starts from only until it has recorded that the machine runs. `watch` asks as soon as the machine is made. That can be a twentieth of a second, so run it on the cluster's own network. When the answer comes too late, the machine is `unknown`, never a guess.
- After a lost connection it keeps trying, and goes on where it was. Machines made during a gap in the stream can't be named, and `watch` says on stderr when it may have missed events.
- It covers the whole cluster, not one run, and it doesn't change a run's report.
- It keeps the IDs of the machines and points it has seen in memory for as long as it runs. For 100,000 machines that is about 10 MiB, or 23 MiB when each has a point of its own.

To hold a run's declarations against that, add `--check` and the run's name:

```sh
node_modules/.bin/forkex watch --check my-run
```

Start it on the cluster's own network, before the run's first machine, and stop it with Ctrl-C or `SIGTERM` when the run is over. It then watches for 2 more seconds and asks Virtax for its events once more, to know whether it missed any. That takes at most 30 seconds. This is how it ends when a copy was made that nobody declared:

```text
mch_a… same: made anew
mch_b… same: came from mch_a… at pnt_1…
mch_c… undeclared: came from mch_a… at pnt_2…, and nobody declared it
1 of 3 machines doesn't agree or is not known, see above.
```

Each machine is `same`, `differs`, `undeclared` or `unknown`. Only when all are `same` and Virtax's events have no gap is the exit code 0.

- Call it as `node_modules/.bin/forkex`. Through `npx` its exit code is lost, and a `SIGTERM` doesn't reach it.
- It takes Forkex's address like `forkex report`, and the `virtax` package and the two variables like `forkex watch`.
- It looks at where machines came from, not at their calls, and it doesn't change the run's verdict. A run can be `VERIFIED` while the check names a copy that never called Forkex.
