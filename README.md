# <img src="site/public/logo.svg" alt="" width="36" height="36" align="absmiddle"> Forkex

Forkex shows which model calls your agent made, and which ones a Virtax rollback undid.

[Virtax](https://github.com/boxd-sh/virtax) runs programs in small virtual machines. It can save a **point**, a copy of a running machine with its memory. A **rollback** starts a new machine from a point, to take the place of the old one. After a rollback, an agent forgets its latest calls and may make them again, but the model provider has already answered them. Those calls are **undone**.

Forkex is a service that runs beside Virtax, and a package for Node or Go that you put around your model call. A call with the package around it is a wrapped call. Forkex keeps its own list of these calls, the **ledger**, outside the machines.

This chart shows one recorded run of an AI agent, whose machine was rolled back twice. Time runs clockwise. Further out means more calls. Red is every call made. Blue is what the machine remembers.

![Round chart of one recorded run. A red line rises with each of 4 calls made and never falls. A blue line counts the calls the machine remembers and falls back at two rollbacks, which undo call 2 and then call 3. It ends at 2 remembered, calls 1 and 4.](docs/images/rollback.png)

Calls 2 and 3 are undone: the machine forgot them at a rollback, but the provider had already answered them.

To check this run on any computer, clone this repository and use `npm ci && npm run replay`. It compares the recording with the receipts of the test provider, a stand-in for the model service. A receipt is the provider's own record of a call.

## A rollback undoes calls in the machine, not at the provider

![Three steps. Save a point: the machine remembers call 1 and the provider has answered call 1. Keep working: both have calls 1 and 2. Roll back: the new machine remembers only call 1, and the provider has still answered calls 1 and 2.](docs/images/steps.png)

A rollback does not reach the provider, so call 2 stays answered. The new machine doesn’t know about call 2 and may make it again.

## Get started

In this example, an agent makes two calls. A rollback undoes the second, and the agent makes it again, so Forkex counts 3. Run every command on the same computer, in this order.

### 1. Install Virtax and start Forkex

You need an x86-64 Linux computer with KVM, kernel 6.17 or later, Node 24, Python 3.11 or later, `sudo` without a password, a running SSH server and 24 GiB free on `/`. Use a spare one: Virtax has no command that removes it, so to undo this step you [reinstall the operating system](https://docs.virtax.dev/setup/install/one-server.md).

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

The two scripts took about two minutes on GitHub's runners. The last line checks both: Virtax lists `worker-0` as `alive`, and Forkex answers `"ok":true`.

What they change on the computer:

- `scripts/one-host` keeps Virtax's settings and keys in `~/virtax-one` and puts its command, `vx`, in `~/.local/bin`. If you can't sign in to this computer over SSH with a key, it adds one. Virtax's installer adds a kernel module, services, `/etc/virtax` and `/var/lib/virtax`, and takes ports 7400 and 30000 to 32767.
- `scripts/deploy` puts the program `crane` in `/usr/local/bin`, and serves Forkex's image from `~/registry` on port 5000.

If you have a Virtax cluster, skip `scripts/one-host` and use the folder of its `cluster.toml`.

### 2. Install the package in a new project

Forkex is not on npm, so pack it from the clone.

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

`http://10.64.255.201:4318` is where Forkex answers, the same for every machine.

For a real call, the machine also needs your model SDK and its key. Give it the key as a Virtax secret. **Every point you save then holds the key.** [How to do it with the OpenAI SDK](docs/USING.md#a-real-model-call)

### 4. Save a point and roll back

The old machine has to finish too: its agent calls `close()`, and then the machine can stop. Here, the agent ends by itself and its machine stops with it. An agent that keeps running has to call `close()` [when you stop its machine](docs/USING.md#stop-the-old-machine). If a machine stops without it, the run stays `UNVERIFIED`. `run.rollback` starts the new machine and leaves the old one as it is.

Save this as `rollback.mjs`. It starts a machine with the agent, saves a point after the first call and rolls back after the second.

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

### 5. Run it and read the report

```sh
node rollback.mjs
npx forkex report nightly-review
npx forkex undone nightly-review
```

The last two commands print this, with longer IDs. An operation is a wrapped call.

```text
VERIFIED: 3 operation(s)
1 undone call
  nightly-review/0a47…#2  chat  mch_myaf…  answer-1798…
```

`VERIFIED` means that every wrapped call is accounted for, apart from the cases under [Limits](#limits). Forkex needs this from you:

- Wrap every model call.
- Turn off the retries of your model SDK, because Forkex can't see them. In the OpenAI SDK, set `maxRetries: 0`.
- Return the ID of the provider's answer, as `responseId` does above.
- Call `close()` in every machine after its last call, in the old machine too.
- Save points and fork between calls, not during one.
- Keep all machines of a run on one worker, the computer that runs them.

`UNVERIFIED` means that Forkex isn't sure of the count, and says why. Then there is no sure list either, and `forkex undone` prints only `not sure: the run is UNVERIFIED`.

**To try again,** choose another name for the run in `agent.mjs`, `rollback.mjs` and the commands, because Forkex keeps the calls of the old one. The machines can keep their names. `node ../forkex/scripts/clean.ts nightly-review` removes the machines, points, disks and network that a run left, but not its calls.

An agent in Go uses [the Go client](go/README.md) in step 3.

More: [forks, rollbacks and every command](docs/USING.md), or [the same over HTTP](docs/HTTP.md) from any other language.

## After a fork, the trace no longer shows how many calls were made

A **fork** starts copies of a running machine. A **trace** is the record a program sends of its work. Each entry in it is a **span**, with an ID.

![Three recorded runs. The trace shows 6 spans and 2 IDs in each. The calls really made were 6 when the machine was forked before both calls, 4 between the calls and 2 after both calls.](docs/images/trace.png)

One agent that makes 2 calls, forked into 3 machines. Each letter is a span ID. The trace reads the same each time, but the calls differ.

The copies send the same spans again, and their new spans get the same IDs, because the random number generators were copied too. Spans can also be lost: a connection that was open at the fork is dead in a copy. [What was measured](docs/FEASIBILITY.md)

Forkex repairs a trace on its way to an OpenTelemetry collector: each call it can tell apart gets one span with its own ID. [How to repair and send a trace](docs/USING.md#repaired-traces)

## How Forkex identifies each calling machine

A copy of a running machine still believes it is the original. Forkex asks Virtax which machine is really calling.

![A source machine and two copies each give Forkex the source’s ID as their own. Forkex asks Virtax whose address each request comes from and gets three different IDs. Only the source’s matches, so the other two are copies.](docs/images/machines.png)

A copy has its source’s memory, so it claims to be the source. But it has its own network address, and Forkex checks every request.

To fork a machine, call `const { machines } = await run.fork(source, 2);`, where `source` is a running machine like `current` above.

## Forkex names each undone call

For the run in the first chart, `forkex undone` lists calls 2 and 3:

| Call in the chart | ID in the ledger | Kind | Made by machine | ID of the provider's answer |
|---|---|---|---|---|
| 2 | `…/339c…#2` | `chat` | `mch_00ca…` | `msg_fa24…` |
| 3 | `…/31e0…#1` | `chat` | `mch_db98…` | `msg_deda…` |

The number after `#` counts one machine's calls. Call 3 in the chart was the second machine's first call, so its ID ends in `#1`.

## When Forkex can’t know the count, it says UNVERIFIED

![A source machine sends call 2 and gets an answer. It is forked in between, so two copies start with call 2 half sent. The verdict is UNVERIFIED: Forkex counts the source’s 2 calls and can’t be sure of the copies’ call 2.](docs/images/unsure.png)

Each copy starts in the middle of sending call 2. Its request failed, so it can’t tell whether the provider got it.

[Every reason for `UNVERIFIED`](docs/USING.md#what-the-verdict-means)

## 25 recorded runs with Forkex, checked against the provider’s receipts

There are 35 recorded runs. The other 10 ran without Forkex, to compare. All of them called the test provider, also where the agent uses the OpenAI SDK. None called OpenAI.

![Recorded runs with Forkex: 19 VERIFIED and 6 UNVERIFIED. Forked, or left alone: 8 and 1. Rolled back, or hibernated: 3 and 1. A copy or Forkex killed: 6 and 4. OpenAI SDK, calling the test provider: 2 and 0. The picture gives a reason for each UNVERIFIED run.](docs/images/runs.png)

None of the 19 VERIFIED counts was wrong: each matches the provider’s receipts. In the other 6 runs, Forkex couldn’t be sure and said why.

All 35 runs were repeated on GitHub's runners, [on Virtax 0.1.26](https://github.com/Zen-cronic/forkex/actions/runs/52793411482) and [on 0.1.27](https://github.com/Zen-cronic/forkex/actions/runs/52793416013), and no `VERIFIED` count was wrong there either.

A wrapped call took 12 to 18 ms longer at the median, measured on a laptop. [All results, and how to repeat them](docs/RESULTS.md)

## How it works

### How Forkex follows one model call

<picture>
  <source media="(max-width: 600px)" srcset="docs/images/architecture-phone.png">
  <img src="docs/images/architecture.png" width="830" alt="One model call in six steps. The machine registers the call with Forkex. Forkex asks Virtax which machine called, writes the call in its ledger and sends back its number. The agent calls the model provider directly and gets the answer. The machine sends Forkex the answer’s ID. Forkex reports 3 calls made, 1 undone, 2 remembered. The trace goes separately, through Forkex to an OpenTelemetry collector.">
</picture>

This run was rolled back once, so it is not the one in the first picture. Forkex writes each call in its ledger before the call goes out, and a rollback doesn't change the ledger.

If Forkex can't be reached, the agent's call still goes out, and the machine reports it as missed when it reaches Forkex again. The run is then `UNVERIFIED`.

### What Forkex uses of Virtax

| Virtax feature | What Forkex does with it | In the code |
|---|---|---|
| Host service | Keeps the ledger outside the machines, where no point can copy it. | [`main.ts`](src/service/main.ts) |
| `whoIs` | Asks which machine holds the address that a request came from. | [`server.ts`](src/service/server.ts) |
| Points | Saves a running machine, to start others from it. | [`virtax.ts`](src/virtax.ts) |
| Forks | Starts copies from one point, and records their source. | [`virtax.ts`](src/virtax.ts) |
| Rollbacks | Starts a new machine from a point, in place of the old one. | [`virtax.ts`](src/virtax.ts) |
| Disks | Gives each new machine its own copy of the boot disk. | [`virtax.ts`](src/virtax.ts) |
| Labels | Holds a labelled machine to its own run, and finds what a failed fork left. | [`server.ts`](src/service/server.ts), [`virtax.ts`](src/virtax.ts) |

## Limits

- **Forkex counts calls, not money.** It never sees the provider's bill.
- **A fork during a call can end `UNVERIFIED`.** The count is sure only if each copy gets its own answer with an ID. The same holds for a point saved during a call.
- **`VERIFIED` can miss a call that nothing reports to Forkex.** This can be a call made after `close()` while Forkex can't be reached, one by a process that died and was replaced before it ever reached Forkex, or one made just before Virtax restarts a machine from a point.
- **There are clients for Node and Go.** Agents in other languages use [HTTP](docs/HTTP.md).
- **Forkex trusts any program on the worker** to say which machines belong to a run, without a password.
- **"Undone" is about memory only,** not about files or anything else the calls changed. It needs one agent process in each machine.
- **`run.rollback` copies the boot disk only,** and refuses a point that has a data disk.

[All limits](docs/LIMITS.md)

## Contribute

Bug reports, ideas and changes are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) has the setup and the checks.
