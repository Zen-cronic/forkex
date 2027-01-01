# <img src="site/public/logo.svg" alt="" width="36" height="36" align="absmiddle"> Forkex

Forkex shows which model calls your agent made, and which ones a Virtax rollback undid.

[Virtax](https://github.com/boxd-sh/virtax) runs programs in small virtual machines. It can save a **point**, a copy of a running machine with its memory. A **rollback** starts a new machine from a point, to take the place of the old one. After a rollback, an agent forgets its latest calls and may make them again, but the model provider has already answered them. Those calls are **undone**. A count kept inside the machine is then too low, and nothing there shows what the agent did before the rollback.

Forkex is a service that runs beside Virtax, and a package for Node or Go that you put around your model call. A call with the package around it is a wrapped call. Forkex keeps its own list of these calls, the **ledger**, outside the machines, where no rollback can change it. It runs as a Virtax host service: for every request from a machine, it asks Virtax which one sent it, because a copy believes it is the original.

This chart shows a recorded run of an AI agent, whose machine was rolled back twice. Time runs clockwise. Further out means more calls. Red is every call made. Blue is what the machine remembers. Where blue turns back inward, a rollback made the machine forget a call.

![Round chart of one run. A red line rises with each of 4 calls made. A blue line counts the calls the machine remembers. It falls back at two rollbacks, which undo call 2 and then call 3, and ends at 2: calls 1 and 4.](docs/images/rollback.png)

Calls 2 and 3 are undone: the machine forgot them at a rollback, but the provider had already answered them.

In one night, 6,759 runs with a test provider were copied, rolled back or put to sleep at random moments. 3,707 ended `VERIFIED`, and each of those matched the provider's receipts. The other 3,052 ended `UNVERIFIED`: Forkex wasn't sure, and said why. [See the night](docs/RESULTS.md#a-night-of-random-moments), [25 runs in detail](#25-recorded-runs-with-forkex-checked-against-the-providers-receipts) or [get started](#get-started)

## A rollback undoes calls in the machine, not at the provider

![Three steps. Save a point: the machine remembers call 1, and the provider has answered it. Keep working: both have calls 1 and 2. Roll back: the new machine remembers only call 1, but the provider has answered both.](docs/images/steps.png)

## After a fork, the trace no longer shows how many calls were made

A **fork** starts copies of a running machine. A **trace** is the record a program sends of its work. Each entry in it is a **span**, with an ID.

![Three recorded runs. The trace shows 6 spans and 2 IDs each time. The calls really made: 6 when forked before both calls, 4 between them, 2 after both.](docs/images/trace.png)

One agent that makes 2 calls, forked into 3 machines. Each letter is a span ID.

Spans still waiting in the source's memory are copied with it, so every copy sends them again. New spans get the same IDs, because the random number generators were copied too. A copy can also lose spans, because its open connections are dead. [What was measured](docs/FEASIBILITY.md)

Forkex repairs a trace on its way to your OpenTelemetry collector, the program that gathers traces. Each call it can tell apart gets one span with its own ID. [How to repair and send a trace](docs/USING.md#repaired-traces)

## How Forkex identifies each calling machine

![A source and two copies all give Forkex the source's ID. Forkex asks Virtax whose address each request comes from and gets three different IDs, so two are copies.](docs/images/machines.png)

A copy has its source's memory, so it claims to be the source. But it has its own network address, and Forkex checks every request.

To fork a running machine, call `const { machines } = await run.fork(source, 2);`. `npx forkex watch` prints [which machine each new one came from](docs/USING.md#ask-virtax-which-machine-came-from-which), as Virtax reports it. `node_modules/.bin/forkex watch --check RUN` also says, when you stop it, whether the run's machines are as Virtax saw them being made, and names copies that nobody declared.

## Forkex names each undone call

For the run in the first chart, `forkex undone` lists calls 2 and 3. The number after `#` counts one machine's calls, so call 3 of the run is `#1` of the second machine:

| Call in the chart | ID in the ledger | Name | Made by machine | ID of the provider's answer |
|---|---|---|---|---|
| 2 | `…/8352…#2` | `chat` | `mch_6285…` | `msg_5fbe…` |
| 3 | `…/c2f3…#1` | `chat` | `mch_1dd2…` | `msg_57bb…` |

## When Forkex can't know the count, it says UNVERIFIED

![A source is forked while its call 2 is on its way, so two copies start with call 2 half sent. UNVERIFIED: Forkex counts the source's 2 calls and can't be sure of the copies' call 2.](docs/images/unsure.png)

Each copy starts in the middle of sending call 2. Its request failed, so it can't tell whether the provider got it. To avoid this, `run.point` and `run.fork` can wait until no call is under way. [Quiet points](docs/USING.md#quiet-points)

In 100 more pairs of recorded runs, each point was asked for in the middle of a call on purpose. Without that wait all 100 runs ended `UNVERIFIED`. With it all 100 were `VERIFIED`, and new calls were held back for 2.6 s in the median and 6.5 s at the longest. [See these pairs](docs/RESULTS.md#points-asked-for-during-a-call)

[Every reason for `UNVERIFIED`](docs/USING.md#what-the-verdict-means)

## 25 recorded runs with Forkex, checked against the provider's receipts

In 25 runs with Forkex, 19 counts were `VERIFIED`, and each was right. The other 6 were `UNVERIFIED`.

Of 35 recorded runs on one worker, 25 used Forkex and 10 ran without it, to compare. All 35 called a test provider, not OpenAI. It stands in for the model service and keeps a receipt, its own record of each call.

![Runs with Forkex: 19 VERIFIED and 6 UNVERIFIED. Forked: 8 and 1. Rolled back: 3 and 1. A copy or Forkex killed: 6 and 4. OpenAI SDK, calling the test provider: 2 and 0.](docs/images/runs.png)

The control in the first row wasn't forked. The hibernated run was paused, with its memory on disk, and not rolled back.

When a copy was killed, the run was still `VERIFIED` if the copy had already called `close()`. When Forkex was killed, the run was still `VERIFIED` if Forkex came back with its ledger and had missed no call.

All these runs were on one worker, a computer that runs Virtax's machines.

Three more runs used three workers: copies on other workers, a move during a call, and a worker that lost its power. Two were `VERIFIED`. The third was `UNVERIFIED`, although it had all 8 calls, because one program never closed. [See these runs](docs/RESULTS.md#over-several-workers)

To check all 38 runs with Node 24, clone this repository and use `npm ci && npm run replay`. It compares the recordings with the test provider's receipts. The recordings are in five folders, so you see `0 wrong` five times. Then the command changes the recordings on purpose, to test the check itself. At the end it counts the night again, and it ends without an error.

All 35 runs were repeated on GitHub's runners on January 1, 2027, on Virtax [0.1.26](https://github.com/Zen-cronic/forkex/actions/runs/53178033440), [0.1.29](https://github.com/Zen-cronic/forkex/actions/runs/53178042355) and [0.1.30](https://github.com/Zen-cronic/forkex/actions/runs/53177763777). No `VERIFIED` count was wrong.

One more run called OpenAI itself. Forkex counted 8 calls, 2 of them undone, and the run was `VERIFIED`. OpenAI's own list has the same 8 calls, and a ninth that was sent past Forkex on purpose. `npm run replay` checks this too. [See this run](docs/RESULTS.md#compared-with-openais-own-list)

`forkex compare RUN --with FILE` does this for a run of yours: it sets the provider's own list of calls beside Forkex's, and names each call that only one of them has. It reads a file, and never needs the provider's key. [How to get the list](docs/USING.md#compare-with-the-providers-own-list)

A wrapped call took 14 to 18 ms longer at the median, and 26 to 36 ms when three machines called at once, on a laptop. [All results, and how to repeat them](docs/RESULTS.md)

## What is new

Virtax knows which machine came from which, but not which model calls each one made. OpenTelemetry sees the calls, but copies of a machine can give them the same IDs. Forkex joins the two: it keeps a list of model calls outside the machines, and shows which ones a rollback undid.

The hard part is that a machine can be copied in the middle of a call. Each copy then holds the same unfinished call. When Forkex can't tell what happened to it, it says `UNVERIFIED` instead of guessing. A point can also [wait until no call is under way](docs/USING.md#quiet-points).

You don't have to take Forkex's word for it. Two commands set its report beside a record that Forkex doesn't write:

- `forkex compare` checks the calls against the model provider's own list.
- `forkex watch --check` checks the machines against what Virtax tells of them. It doesn't look at calls.

We wrote this code since December 29, 2026. The server templates in `cloud` for AWS and Google Cloud are built on [boxd's open examples](https://github.com/boxd-sh/terraform-provider-virtaxinstall).

## How it works

### How Forkex follows one model call

<picture>
  <source media="(max-width: 600px)" srcset="docs/images/architecture-phone.png">
  <img src="docs/images/architecture.png" width="830" alt="The machine registers the call. Forkex asks Virtax which machine called, writes the call in its ledger and answers with its number. The agent calls the model provider directly. The machine sends Forkex the answer's ID. Forkex reports 3 calls made, 1 undone, 2 remembered. The trace goes separately, through Forkex to a collector.">
</picture>

This is another run than in the first picture.

### What Forkex uses of Virtax

| Virtax feature | What Forkex does with it | In the code |
|---|---|---|
| Host service, a program beside the machines | Keeps the ledger where no point can copy it. | [`main.ts`](src/service/main.ts) |
| `whoIs` | Asks which machine a request came from. | [`server.ts`](src/service/server.ts) |
| Points | Saves a running machine. | [`virtax.ts`](src/virtax.ts) |
| Forks | Starts copies, and records their source. | [`virtax.ts`](src/virtax.ts) |
| Rollbacks | Starts a new machine in place of the old one. | [`virtax.ts`](src/virtax.ts) |
| Disks | Copies the boot disk for each new machine. | [`virtax.ts`](src/virtax.ts) |
| Placement | Starts copies on other workers when you ask for it, and [joins what each worker recorded](docs/USING.md#several-workers). | [`virtax.ts`](src/virtax.ts) |
| Event stream | Tells `forkex watch` where new machines came from, as far as it saw them being made. With `--check RUN` it also names copies of the run's machines that nobody declared. | [`src/lineage`](src/lineage) |
| Labels | Lets a labelled machine write to its own run only, and finds the machines that a failed fork left behind. | [`server.ts`](src/service/server.ts), [`virtax.ts`](src/virtax.ts) |

## Get started

Here, an agent makes two calls. A rollback undoes the second, and the agent makes it again, so Forkex counts 3. Run every command on one computer.

### 1. Install Virtax and start Forkex

You need an x86-64 computer with KVM, running Ubuntu, Debian, Fedora or RHEL with kernel 6.17 or later, Node 24, Python 3.11 or later, `sudo` without a password, a running SSH server and 24 GiB free on `/`. The example used about 2 GB of memory. Use a spare computer: Virtax has no command that removes it, so undoing this means [reinstalling the operating system](https://docs.virtax.dev/setup/install/one-server.md). If you have none, [one command makes such a server on AWS or Google Cloud](cloud/README.md), and another removes it.

```sh
git clone https://github.com/Zen-cronic/forkex
cd forkex
npm ci
scripts/one-host ~/virtax-one   # installs Virtax on this computer
scripts/deploy ~/virtax-one     # starts Forkex beside Virtax
export VIRTAX_API=$(sed -n '/^\[cluster\]/,/^at/s/^at = "\(.*\)"/\1/p' ~/virtax-one/cluster.toml)
export VIRTAX_API_KEY=$(cat ~/virtax-one/.virtax-state/api-key)
~/.local/bin/vx node list && curl http://10.64.255.201:4318/healthz
```

The scripts took two to three minutes. The last line checks both: Virtax lists `worker-0`, this computer, as `serving` and `alive`, and Forkex answers `"ok":true`. If it says `drained`, an earlier `scripts/deploy` was interrupted: run `~/.local/bin/vx node undrain worker-0`. In a new terminal, run the two `export` lines again.

What the scripts change:

- `scripts/one-host` keeps Virtax's settings and keys in `~/virtax-one` and puts its command, `vx`, in `~/.local/bin`. If you can't sign in to this computer over SSH with a key, it adds one. Virtax's installer adds a kernel module, services, `/etc/virtax` and `/var/lib/virtax`, and takes ports 80, 443, 7400 and 30000 to 32767. If a program on this computer uses port 80 or 443, stop it first.
- `scripts/deploy` puts the program `crane` in `/usr/local/bin`, and serves Forkex's image from `~/registry` on port 5000.

If you have a Virtax cluster, one or more computers that run Virtax, skip `scripts/one-host` and use the folder of its `cluster.toml`.

### 2. Install the package in a new project

Forkex is not on npm, so pack it from the clone.

```sh
mkdir ../review
npm pack --pack-destination ../review
cd ../review
npm init -y
npm install ./forkex-0.1.0.tgz virtax@0.1.26
```

`npm ls` now lists `forkex@0.1.0` and `virtax@0.1.26`.

### 3. Wrap each model call

Save this as `agent.mjs`. It runs inside the machine. Its `callModel` is a stand-in that only makes up an answer's ID. [A real call, with the OpenAI SDK](docs/USING.md#a-real-model-call)

```js
import { setTimeout as pause } from "node:timers/promises";
import { Forkex } from "forkex";

// `id` is the ID of the provider's answer.
const callModel = async (prompt) => ({ id: `answer-${Date.now()}` });

const forkex = new Forkex({ url: "http://10.64.255.201:4318", run: "nightly-review" });
const ask = (prompt) =>
  forkex.operation("chat", () => callModel(prompt), { responseId: (a) => a.id });

await ask("Plan the review");
await pause(20_000); // the point is saved in this pause
await ask("Write the review");
await forkex.close(); // this machine is done
```

`url` is where Forkex answers, the same for every machine. `run` is a name you choose: Forkex counts all calls under one name together.

For a real call, give the machine your model SDK, and its key as a Virtax secret. **Every point you save then holds the key.**

### 4. Save a point and roll back

`run.rollback` starts the new machine and leaves the old one as it is. The old agent must also call `close()`. Here it does so and ends, and its machine stops too. An agent that keeps running calls it [when you stop its machine](docs/USING.md#stop-the-old-machine).

Save this as `rollback.mjs`, with the same run name. It saves a point after the first call and rolls back after the second.

```js
import { readFile } from "node:fs/promises";
import { setTimeout as pause } from "node:timers/promises";
import { connect } from "virtax";
import { Run } from "forkex/virtax";

const client = await connect(); // reads VIRTAX_API and VIRTAX_API_KEY
const { machine, network, image } = client;
const run = new Run(client, { run: "nightly-review" });
const { labels } = run; // a machine with these can write into this run only
const limit = { signal: AbortSignal.timeout(300_000) }; // at most 5 minutes

// Waits until the run has this many answers.
const answers = async (count, from) => {
  for (;; await pause(500)) {
    const silent = pause(30_000, { phase: "unknown" }, { ref: false });
    const { phase } = await Promise.race([machine.get(from), silent]);
    const { operations } = await run.report();
    const late = limit.signal.aborted;
    if (!late && operations.filter((call) => call.response).length >= count) return;
    const failed = operations.some((call) => call.outcome && !call.response);
    if (late || failed || phase === "stopped") throw new Error(
      `Call ${count} gave no answer ID, and ${from.id} is ${phase}.
See npx forkex report nightly-review.`);
  }
};

// The machine waits for the three files below, then starts the agent.
const start = "mkdir -p /app; cd /app; until [ -e ready ]; do sleep 0.1; done;"
  + " npm install --offline ./forkex.tgz && exec node agent.mjs";
const review = await network.create({ name: "review", labels });
const current = await machine.create({
  name: "reviewer", labels,
  from: await image.oci("docker.io/library/node:24-slim", { labels }),
  devices: [machine.device.net({ name: "eth0", network: review })],
  command: ["sh", "-c", start],
});
await run.expect(current); // so its silence is noticed
await machine.until(current, "running", limit);
await machine.fs.write(current, "/app/forkex.tgz", await readFile("forkex-0.1.0.tgz"));
await machine.fs.write(current, "/app/agent.mjs", await readFile("agent.mjs"));
await machine.fs.write(current, "/app/ready", "");

await answers(1, current);
const saved = await run.point(current, { name: "before-review" });
await machine.until(current, "stopped", limit); // after its second call

// A new machine starts from the point, and its agent makes the second call again.
const newMachine = await run.rollback(current, saved, { name: "reviewer-2" });
await machine.until(newMachine, "running", limit);
await machine.until(newMachine, "stopped", limit);
await client.close();
```

### 5. Run it and read the report

`node rollback.mjs` takes one to two minutes and prints nothing. [If the first call fails](docs/USING.md#when-the-first-call-fails), it ends with an error.

```sh
node rollback.mjs
npx forkex report nightly-review
npx forkex undone nightly-review
```

The last two print this, with longer IDs.

```text
VERIFIED: 3 calls
1 undone call
  Call       Name  Machine    Its call no.  ID of the answer
  …/79d5…#2  chat  mch_44fd…  2             answer-1798…
```

`VERIFIED` means that every wrapped call is counted, apart from [calls that nothing reports](#limits). `UNVERIFIED` means that Forkex isn't sure of the count, and says why. Then `forkex undone` prints `not sure: the run is UNVERIFIED`, and no list. If some calls are certain all the same, as after a crash, it names the command that lists them: `forkex undone RUN --at-least`. It lists calls without an answer ID apart from the certain ones. Either list can be incomplete, and some problems rule out both, such as a machine in place that hasn't closed. [What it lists, and what it leaves out](docs/USING.md#after-a-crash)

| What happened | What Forkex says | What you lose |
|---|---|---|
| A call isn't wrapped | Nothing. The run can still be `VERIFIED`. | The count is too low. |
| The SDK's retries are on | Nothing. The run can still be `VERIFIED`. | A call that the SDK sent twice counts as one. |
| A machine stops before `close()` | `UNVERIFIED`: it `has not said it is done`, or `was expected and never heard of` if it never reached Forkex | A sure count. |
| Forkex can't be reached for a while | If a call couldn't be registered, the run is `UNVERIFIED` once the machine reports it. If only an answer's ID wasn't delivered, it is sent again at `close()`, and the run can still be `VERIFIED`. | Unregistered calls aren't in the count. The report says how many. |
| The computer restarts | Virtax and Forkex start again by themselves. Finished runs keep their report. | A run under way wasn't tested on one computer. With several workers, it [ended `UNVERIFIED`](docs/RESULTS.md#over-several-workers). |

Forkex needs this from you:

- Wrap every model call.
- Turn off the retries of your model SDK, because Forkex can't see them. In the OpenAI SDK, set `maxRetries: 0`.
- Return the ID of the provider's answer, as `responseId` does above.
- Call `close()` in every machine after its last call, in the old machine too.
- Save points, and fork a machine into copies, between calls and not during one.
- Keep all machines of a run on one worker, the computer that runs them, or run `forkex collect`. [Several workers](docs/USING.md#several-workers)

**To try again,** choose another run name in `agent.mjs`, `rollback.mjs` and the commands. With the old name, the point is saved too early, and the calls of both runs are counted together. `node ../forkex/scripts/clean.ts nightly-review` removes the machines, points, disks and network of a run, but not its calls.

More: [forks, rollbacks and every command](docs/USING.md), [the Go client](go/README.md), and [HTTP](docs/HTTP.md) for other languages.

## Limits

- **Forkex counts calls, not money.** It never sees the provider's bill.
- **`VERIFIED` can miss a call that nothing reports to Forkex:**
  - a call made after `close()` while Forkex can't be reached
  - a call by a program that died and was replaced before it ever reached Forkex
  - a call by a machine that died just after it started from a point, if Virtax starts it again
  - with several workers, a call on one that never handed it over
- **Each worker keeps its own list of calls.** For a run on several, `forkex collect` joins the lists in one report. The Go client can't do this yet.
- **Forkex trusts any program on the worker** to say which machines belong to a run, without a password.
- **"Undone" is about memory only,** not about files or anything else the calls changed. It needs one agent process in each machine.
- **`run.rollback` copies the boot disk only,** and refuses a point of a machine with other disks.

[All limits](docs/LIMITS.md)

## Contribute

Bug reports, ideas and changes are welcome. [How to set up and check a change](CONTRIBUTING.md)
