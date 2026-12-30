# <img src="site/public/logo.svg" alt="" width="36" height="36" align="absmiddle"> Forkex

Forkex shows which model calls your agent made, and which ones a Virtax rollback undid.

[Virtax](https://github.com/boxd-sh/virtax) runs programs in small virtual machines. It can save a **point**, a copy of a running machine with its memory. A **rollback** starts a new machine from a point, to take the place of the old one. After a rollback, an agent forgets its latest calls, but the model provider has already answered them. Those calls are **undone**. Forkex keeps its own list of calls, the **ledger**, outside the machines.

This chart shows one recorded run of an AI agent, whose machine was rolled back twice. Time runs clockwise. Further out means more calls. Red is every call made. Blue is what the machine remembers.

![Round chart of one recorded run. A red line rises with each of 4 calls made and never falls. A blue line counts the calls the machine remembers and falls back at two rollbacks, which undo call 2 and then call 3. It ends at 2 remembered, calls 1 and 4.](docs/images/rollback.png)

Calls 2 and 3 are undone: the machine forgot them at a rollback, but the provider had already answered them.

To check this run on any computer, clone this repository and use `npm ci && npm run replay`. It compares the recording with the receipts of the test provider, a stand-in for the model service. A receipt is the provider's own record of a call. [A public run on GitHub](https://github.com/Zen-cronic/forkex/actions/runs/52793411482) repeated the same test on a real Virtax host.

## Get started

In this example, an agent makes two calls. A rollback undoes the second, and the agent makes it again, so Forkex counts 3. Run every command on the same computer, in this order.

### 1. Install Virtax and start Forkex

You need an x86-64 Linux computer with KVM, kernel 6.17 or later, Node 24, Python 3.11 or later, `sudo` without a password, a running SSH server and 24 GiB free on `/`. `scripts/one-host` installs Virtax on the computer it runs on, so use a spare one. It works over SSH and lets your user sign in to that computer with a key.

```sh
git clone https://github.com/Zen-cronic/forkex
cd forkex
npm ci
scripts/one-host ~/virtax-one   # keeps the settings of Virtax in this new folder
scripts/deploy ~/virtax-one     # starts Forkex beside Virtax
export VIRTAX_API=$(sed -n '/^\[cluster\]/,/^at/s/^at = "\(.*\)"/\1/p' ~/virtax-one/cluster.toml)
export VIRTAX_API_KEY=$(cat ~/virtax-one/.virtax-state/api-key)
```

If you have a Virtax cluster, skip `scripts/one-host` and use the folder of its `cluster.toml`.

### 2. Install the package in a new project

Forkex is not on npm, so pack it from the clone. It has no runtime dependencies.

```sh
mkdir ../review
npm pack --pack-destination ../review
cd ../review
npm init -y
npm install ./forkex-0.1.0.tgz virtax@0.1.26
```

### 3. Wrap each model call

Save this as `agent.mjs`. It runs inside the machine.

```js
import { setTimeout as pause } from "node:timers/promises";
import { Forkex } from "forkex";

// Put your own model call here. `id` is the ID that the provider gave its answer.
const callModel = async (prompt) => ({ id: `answer-${Date.now()}` });

const forkex = new Forkex({ url: "http://10.64.255.201:4318", run: "nightly-review" });
const ask = (prompt) =>
  forkex.operation("chat", () => callModel(prompt), { responseId: (a) => a.id });

await ask("Plan the review");
await pause(20_000); // the point is saved in this pause
await ask("Write the review");
await forkex.close(); // this machine is done
```

Turn off the retries of your model SDK, because Forkex can't see them. In the OpenAI SDK, set `maxRetries: 0`.

### 4. Save a point and roll back

Save this as `rollback.mjs`. It starts a machine, puts the package and the agent in it, saves a point after the first call and rolls back to it after the second.

```js
import { readFile } from "node:fs/promises";
import { setTimeout as pause } from "node:timers/promises";
import { connect } from "virtax";
import { Run } from "forkex/virtax";

const client = await connect(); // reads VIRTAX_API and VIRTAX_API_KEY
const { machine, network, image } = client;
const run = new Run(client, { run: "nightly-review" });
const { labels } = run; // a machine with these can write into this run only

// The machine waits for the three files below, installs the package and starts the agent.
const start = "mkdir -p /app; cd /app; until [ -e ready ]; do sleep 0.1; done;"
  + " npm install --offline ./forkex.tgz && exec node agent.mjs";
const review = await network.create({ name: "review", labels });
const current = await machine.create({
  name: "reviewer", labels,
  from: await image.oci("docker.io/library/node:24-slim", { labels }),
  devices: [machine.device.net({ name: "eth0", network: review })],
  command: ["sh", "-c", start],
});
await machine.until(current, "running");
await machine.fs.write(current, "/app/forkex.tgz", await readFile("forkex-0.1.0.tgz"));
await machine.fs.write(current, "/app/agent.mjs", await readFile("agent.mjs"));
await machine.fs.write(current, "/app/ready", "");

// Wait for the first answer, then save a point.
while (!(await run.report()).operations[0]?.response) await pause(500);
const saved = await run.point(current, { name: "before-review" });
await machine.until(current, "stopped"); // the agent made its second call and ended

// A new machine starts from the point, and its agent makes the second call again.
const newMachine = await run.rollback(current, saved, { name: "reviewer-2" });
await machine.until(newMachine, "running");
await machine.until(newMachine, "stopped");
await client.close();
```

`run.rollback` starts the new machine and leaves the old one as it is. If the old one still runs, stop it after its agent has called `close()`.

### 5. Run it and read the report

```sh
node rollback.mjs
npx forkex report nightly-review         # VERIFIED: 3 operation(s)
npx forkex undone nightly-review         # 1 undone call, with its IDs
node ../forkex/scripts/clean.ts nightly-review   # removes the machines and disks
```

`VERIFIED` means that every wrapped call is accounted for, apart from the cases under [Limits](#limits). The command says operation for call. To try again, choose another run name in both files.

After a crash there is no sure list. A machine that never called `close()` keeps the run `UNVERIFIED`, and then `forkex undone` prints only this:

```text
not sure: the run is UNVERIFIED
```

More: [forks, rollbacks and every command](docs/USING.md), or [the same over HTTP](docs/HTTP.md).

## A rollback undoes calls in the machine, not at the provider

![Three steps. Save a point: the machine remembers call 1 and the provider has answered call 1. Keep working: both have calls 1 and 2. Roll back: the new machine remembers only call 1, and the provider has still answered calls 1 and 2.](docs/images/steps.png)

A rollback does not reach the provider, so call 2 stays answered. The new machine doesn’t know about call 2 and may make it again.

## After a fork, the trace no longer shows how many calls were made

A **fork** starts copies of a running machine. A **trace** is the record a program sends of its work. Each entry in it is a **span**, with an ID.

![Three recorded runs. The trace shows 6 spans and 2 IDs in each. The calls really made were 6 when the machine was forked before both calls, 4 between the calls and 2 after both calls.](docs/images/trace.png)

One agent that makes 2 calls, forked into 3 machines. Each letter is a span ID. The trace reads the same each time, but the calls differ.

The copies send the same spans again, and their new spans get the same IDs, because the random number generators were copied too. Spans can also be lost: a connection that was open at the fork is dead in a copy. [What was measured](docs/FEASIBILITY.md)

Forkex repairs a trace on its way to an OpenTelemetry collector: each call it can tell apart gets one span with its own ID. This works without the package. Point the agent's exporter, the part that sends the trace, at `http://10.64.255.201:4318`, as OTLP JSON. [How to repair and send a trace](docs/USING.md#repaired-traces)

## How Forkex identifies each calling machine

A copy of a running machine still believes it is the original. Forkex asks Virtax which machine is really calling.

![A source machine and two copies each give Forkex the source’s ID as their own. Forkex asks Virtax whose address each request comes from and gets three different IDs. Only the source’s matches, so the other two are copies.](docs/images/machines.png)

A copy has its source’s memory, so it claims to be the source. But it has its own network address, and Forkex checks every request.

To fork a machine, call `const { machines } = await run.fork(source, 2);`, where `source` is a running machine like `current` above.

## Forkex names each undone call

![Two commands and their output. forkex report answers VERIFIED, 4 operations. forkex undone lists 2 undone calls, each with its number, its kind, the machine that made it and the ID of the provider’s answer. They are calls 3 and 2 in the first picture.](docs/images/answer.png)

The run in the first picture, renamed, with the IDs shortened. After # is a call’s number on its own machine. Each new machine starts at 1.

## When Forkex can’t know the count, it says UNVERIFIED

![A source machine sends call 2 and gets an answer. It is forked in between, so two copies start with call 2 half sent, and for each the question is: did this one arrive? The verdict is UNVERIFIED: Forkex counts the source’s 2 calls and can’t be sure of the copies’ call 2.](docs/images/unsure.png)

Each copy starts in the middle of sending call 2. Its request failed, so it can’t tell whether the provider got it.

[Every reason for `UNVERIFIED`](docs/USING.md#what-the-verdict-means)

## 25 recorded runs with Forkex, checked against the provider’s receipts

There are 35 recorded runs. The other 10 ran without Forkex, to compare. All of them called the test provider, also where the agent uses the OpenAI SDK. None called OpenAI.

![Recorded runs with Forkex: 19 VERIFIED and 6 UNVERIFIED. Forked, or left alone: 8 and 1. Reasons: forked during a call (1). Rolled back, or hibernated: 3 and 1. Reasons: machine killed during a call (1). A copy or Forkex killed: 6 and 4. Reasons: copy killed before its first report (1), machine killed during a call (2), calls made while Forkex was down (1). OpenAI SDK, calling the test provider: 2 and 0.](docs/images/runs.png)

None of the 19 VERIFIED counts was wrong: each matches the provider’s receipts. In the other 6 runs, Forkex couldn’t be sure and said why.

All 35 runs were repeated on GitHub's runners, [on Virtax 0.1.26](https://github.com/Zen-cronic/forkex/actions/runs/52793411482) and [on 0.1.27](https://github.com/Zen-cronic/forkex/actions/runs/52793416013), and no `VERIFIED` count was wrong there either.

A wrapped call took 12 to 18 ms longer at the median, measured on a laptop. [All results, and how to repeat them](docs/RESULTS.md)

## How it works

### How Forkex follows one model call

<picture>
  <source media="(max-width: 600px)" srcset="docs/images/architecture-phone.png">
  <img src="docs/images/architecture.png" width="830" alt="One model call in six steps. A new machine, started by a rollback, and Forkex stand side by side on a Virtax worker. The machine registers a call with Forkex. Forkex asks Virtax which machine called, writes the call in its ledger and sends back its number. The agent then calls the model provider directly, past Forkex, and the answer comes back to it. The machine sends Forkex the answer’s ID. Forkex reports 3 calls made: the second was undone, and the machine remembers the other 2. Forkex also repairs copied spans on their way to an OpenTelemetry collector.">
</picture>

This run was rolled back once, so it is not the one in the first picture. Forkex writes each call in its ledger before the call goes out, and a rollback doesn't change the ledger.

- **What the machine remembers** is what the agent has in its own memory: the calls before the saved point, and those the new machine has made since.
- **A trace is sent on only when you ask,** with `forkex traces RUN --to URL`, or with `run.forward(URL)` in your code.
- **If Forkex can't be reached,** the agent's call still goes out, and the machine reports it as missed when it reaches Forkex again. That makes the run `UNVERIFIED`.

### What Forkex uses of Virtax

| Virtax feature | What Forkex does with it | In the code |
|---|---|---|
| Host service | Keeps the ledger outside the machines, where no point can copy it. | [`main.ts`](src/service/main.ts) |
| `whoIs` | Asks which machine holds the address that a request came from. | [`server.ts`](src/service/server.ts) |
| Points | Saves a running machine once, as the start of copies and new machines. | [`virtax.ts`](src/virtax.ts) |
| Forks | Starts copies from one point, and records which machine they came from. | [`virtax.ts`](src/virtax.ts) |
| Rollbacks | Starts a new machine from a saved point, to take the place of the old one. | [`virtax.ts`](src/virtax.ts) |
| Disks | Gives each copy and each new machine its own copy of the boot disk. | [`virtax.ts`](src/virtax.ts) |
| Labels | Holds a labelled machine to its own run, and finds what a failed fork left. | [`server.ts`](src/service/server.ts), [`virtax.ts`](src/virtax.ts) |

## Limits

- **Forkex counts calls, not money.** It never sees the provider's bill.
- **Only wrapped calls count,** and a retry inside the model SDK is not seen. The package needs Node.
- **A fork during a call** can end `UNVERIFIED`. The count is sure only if each copy gets its own answer with an ID. The same holds for a point saved during a call.
- **`VERIFIED` can miss a call that nothing reports to Forkex:** one made after `close()` while Forkex can't be reached, one by a process that died and was replaced before it ever reached Forkex, or one made just before Virtax restarts a machine from a point.
- **A run must stay on one worker,** the computer that runs the machines. Each worker keeps its own ledger.
- **Forkex trusts any program on the worker** to say which machines belong to a run, without a password.
- **"Undone" is about memory only,** not about files or anything else the calls changed. It needs one agent process in each machine.
- **`run.rollback` copies the boot disk only,** and refuses a point that has a data disk.

[All limits](docs/LIMITS.md)

## Contribute

Bug reports, ideas and changes are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) has the setup, the checks and what a good bug report holds.
