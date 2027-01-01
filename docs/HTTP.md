# Using Forkex over HTTP

For orchestrators that don't use the [fork helper](USING.md#forks), and for clients of your own. The service listens at `http://10.64.255.201:4318`. It takes declarations and gives reports only on the worker itself. Machines may only send evidence.

## Declare a fork

1. Declare the source machine too, or the run stays `UNVERIFIED`.
2. Announce the fork after the capture and before you make its machines, with an `id` of your own. The service confirms with `{"forking": ID}`. Make no machine on any other answer.
3. Make the machines.
4. Declare exactly that many machines, and name the `id`. Until then the run is `UNVERIFIED`. The service confirms with `{"expected": [ID, …]}`, the machines you sent, in your order. Take any other answer for a failure.

In a declaration, `from` is the point's `of`, and `at` is when the point was ready, by the clock that `/healthz` tells.

```sh
curl -d '[{"machine": "mch_a…", "from": null}]' "http://10.64.255.201:4318/forkex/expect?run=nightly-review"
curl -d '{"id": "fork-1", "source": "mch_a…", "count": 1}' "http://10.64.255.201:4318/forkex/forking?run=nightly-review"
curl -d '[{"machine": "mch_b…", "from": "mch_a…", "at": 1798574400000}]' \
  "http://10.64.255.201:4318/forkex/expect?run=nightly-review&forking=fork-1"
curl "http://10.64.255.201:4318/forkex/report?run=nightly-review"
```

## Declare a rollback

Announce one machine, and add `"replaces": "mch_…"` to its declaration, naming a machine the run has declared.

## Save a quiet point

A [quiet point](USING.md#quiet-points) is saved while none of the machine's calls is under way. For that, Forkex closes a gate: until you open it, the machine's new calls wait. Only a program on the worker itself can ask for it, and only for a run without a collector.

1. Close the gate. `id` is a name of your own, a new one each time. `for` says after how many milliseconds the gate opens by itself, from 1,000 to 660,000, so leave enough time to save the point.
2. Ask how it is, until `open` is 0. That is how many of the machine's calls are still under way. If `held` is `false`, stop: a call got through, or the time is over.
3. Save the point, and wait until it is ready.
4. Open the gate, also after a failure. The point is quiet only if this answer has `"held": true`. Otherwise remove it. `request` is a random text of your own. If no answer comes, send the same one again: with any other, or without one, a gate that is already open is never `held`.

```sh
gate="http://10.64.255.201:4318/forkex/gate?run=nightly-review"
curl -d '{"machine": "mch_a…", "id": "gate-1", "for": 120000}' "$gate"   # {"gate": "gate-1", "open": 1}
curl "$gate&id=gate-1"                                                   # {"gate": "gate-1", "open": 0, "held": true}
curl -X DELETE "$gate&id=gate-1&request=7c1f"                            # {"gate": "gate-1", "held": true}
```

A gate that is open again can be asked about for one more minute. After that, and after a restart of the service, it is a 404. An older service answers a 404 to the first request.

A 409 means that the machine can't have a gate, and `error` says why: its last claim didn't say that it waits, it has begun no call, it has a gate already, the `id` was used before, its calls [aren't all known or are too many](LIMITS.md#quiet-points), it had one number for two calls and was given another one, the service hands over to a collector, or it was started with `FORKEX_QUIET=0`.

A client of your own that can wait sends the header `forkex-waits: 1` with every claim. While the gate is closed, a new claim is answered with `{"wait": 100}`, and nothing of it is kept. Send the same claim again after that many milliseconds, with the same `nonce` and the same `attempt`. Before that, send each settlement again that got no answer, because the gate may be waiting for it. A claim without the header is granted, and then the gate is no longer `held`.

## Close a machine

A client of your own closes its machine with `POST /forkex/present`, which must have `came`. It is `null`, or `{"epoch": …, "last": …}`: the epoch and the highest operation number its memory had when it learned that it is in a copy.

A close speaks only for the machine that began it. A fork that sends its source's close again isn't closed by it. When a close was sent more than once, and its answer names another epoch than your client had, begin another close with a new `nonce`. A close whose `epoch`, `granted`, `settling`, `unanswered` or `closes` has changed also needs a new one: two that differ under one `nonce` are a conflict.

A claim and a close name the operations in `open` that the machine has not settled, 10,000 at most. Count those you cannot name in `missed`, from then on in every claim and close. A settlement needs neither.

## A client on several workers

A client of your own that may be on several workers says in every claim, settlement and close what follows. Without these fields, a run that is on more than one worker is `UNVERIFIED`.

| Field | In | What it says |
|---|---|---|
| `seen` | All | For each `journal`, the highest `n` that an answer's `at` had, such as `{"3f2a…": 17}`. A fork inherits it |
| `attempt` | All | How often this request was sent, from 1, this time included. Its `nonce` stays the same |
| `claim` | Settlement | The nonce of the claim it settles. Two workers can give the same number to two claims |
| `granted` | Close | For each epoch, how many operations were granted to this memory. If the ledger has more that were claimed before this close, there were two of this machine |
| `unanswered` | Close | The nonces of claims that got no answer. They count as `missed` |
| `settling` | Close | For each operation in `open` that has a settlement, that settlement's nonce |
| `closes` | Claim, close | How many closes this memory has begun, this one included. Two closes with one number are of two lives of the machine, with or without `granted` |
| `first` | Any without an epoch | The nonce of the first request this process sent, so that all of them mean one epoch |
| `had` | Claim | The highest number in the epoch that this memory was given, or that a claim it gave up may have been given. The next number is above it. `last` stays as it was when the claim was written |
| `taken` | Claim | The number that this claim was given, if the memory has it for another operation. The service gives another one |

`seen` and `attempt` are needed in all three, and `granted` in every close. The others keep a run `VERIFIED` that has lost answers.

Every answer to these has `at`, with the `journal` and the entry's number `n`. A settlement may be answered `deferred`: this worker cannot say what it means, the collector will, and the client is done with it.

A claim is answered with a 400 only if it was never counted. 413 means that the request is too large, and 507 that the machine has no more room on this worker. A claim, settlement or close that is refused at a [limit](LIMITS.md#sizes) leaves the run `UNVERIFIED`. Don't send one again that was answered with a 4xx.

A text with half of a letter in it, such as `"\ud800"`, or with a NUL makes a claim, settlement, close, declaration or announcement malformed, and nothing of it is counted. The same is true of a body that is not UTF-8.

## The collector

The [collector](USING.md#several-workers) takes the same declarations, announcements and questions as a service, from anywhere, with `Authorization: Bearer TOKEN`. Without the token every route is a 401, apart from `/healthz`. It takes no claims.

Its report also has these:

- `workers`: for each worker of the run its `journal`, its name, the entries it `has` received and `needs`, and when it was last `heard`
- `quiet`: workers it knows that the run shows nothing of, and that were not heard since the run ended
- `until`: up to when the report speaks, by the workers' clocks, in milliseconds. It is `null` while a worker of the run has not said that it has nothing more

`GET /forkex/workers` lists every worker that the collector's file knows, by name: `{"now": …, "workers": [{"journal": "3f2a…", "worker": "worker-1", "heard": …}]}`. The `journal` is the one of that worker that called last, at `heard`. A worker that has not called since the collector started also has `started`, the time when that was. All times are milliseconds by the collector's clock. A worker that you took out of the cluster stays in the list until the collector gets a new file.

Services hand over with `POST /forkex/journal`:

```json
{"journal": "3f2a…", "worker": "worker-1", "entries": [{"n": 1, "at": 1798574400000, "machine": "mch_a…", "path": "/forkex/claim", "body": "{…}", "granted": 1}], "upto": 1798574401000, "last": 1}
```

The answer is `{"through": N}`: every entry up to `N` is on the collector's disk. `upto` is the service's clock when `last` was its last entry. Requests may arrive in any order: `upto` counts once every entry up to `last` is there, but of more than 100 that wait for a missing `last` some are forgotten, so a service says the latest one again about every 2 seconds. A request has at most 24 MiB.

`granted` is the number a claim was given. It is `null` for a request that was refused and counted against the run, and absent otherwise. An entry that arrives again must be the same in all of this, or the run is `UNVERIFIED`.

An entry with the path `/forkex/refused` says that a limit refused a request that is not in the journal. Its body has `why`, and the `run`, or a `prefix` for all runs whose names begin with it, when that is known.
