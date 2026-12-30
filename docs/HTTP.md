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

## Close a machine

A client of your own closes its machine with `POST /forkex/present`, which must have `came`. It is `null`, or `{"epoch": …, "last": …}`: the epoch and the highest operation number its memory had when it learned that it is in a copy.

A claim and a close name the operations in `open` that the machine has not settled, 10,000 at most. Count those you cannot name in `missed`, from then on in every claim and close. A settlement needs neither.

## A client on several workers

A client of your own that may be on several workers says in every claim, settlement and close what follows. Without these fields, a run that is on more than one worker is `UNVERIFIED`.

| Field | In | What it says |
|---|---|---|
| `seen` | All | For each `journal`, the highest `n` that an answer's `at` had, such as `{"3f2a…": 17}`. A fork inherits it |
| `attempt` | All | How often this request was sent, from 1, this time included. Its `nonce` stays the same |
| `claim` | Settlement | The nonce of the claim it settles. Two workers can give the same number to two claims |
| `granted` | Close | For each epoch, how many operations were granted to this memory |
| `unanswered` | Close | The nonces of claims that got no answer. They count as `missed` |
| `settling` | Close | For each operation in `open` that has a settlement, that settlement's nonce |
| `closes` | Claim, close | How many closes this memory has begun, this one included |
| `first` | Any without an epoch | The nonce of the first request this process sent, so that all of them mean one epoch |
| `had` | Claim | The highest number this memory has in the epoch now. `last` stays as it was when the claim was written |
| `taken` | Claim | The number that this claim was given, if the memory has it for another operation. The service gives another one |

Only `seen`, `attempt` and `granted` are needed. The others keep a run `VERIFIED` that has lost answers.

Every answer to these has `at`, with the `journal` and the entry's number `n`. A settlement may be answered `deferred`: this worker cannot say what it means, the collector will, and the client is done with it.

A claim is answered with a 400 only if it was never counted. 413 means that the request is too large, and 507 that the machine has no more room on this worker.

## The collector

The [collector](USING.md#several-workers) takes the same declarations, announcements and questions as a service, from anywhere, with `Authorization: Bearer TOKEN`. Without the token every route is a 401, apart from `/healthz`. It takes no claims.

Its report also has these:

- `workers`: for each worker of the run its `journal`, its name, the entries it `has` received and `needs`, and when it was last `heard`
- `quiet`: workers it knows that the run shows nothing of, and that were not heard since the run ended
- `until`: up to when the report speaks, by the workers' clocks, in milliseconds. It is `null` while a worker of the run has not said that it has nothing more

Services hand over with `POST /forkex/journal`:

```json
{"journal": "3f2a…", "worker": "worker-1", "entries": [{"n": 1, "at": 1798574400000, "machine": "mch_a…", "path": "/forkex/claim", "body": "{…}", "granted": 1}], "upto": 1798574401000, "last": 1}
```

The answer is `{"through": N}`: every entry up to `N` is on the collector's disk. `upto` is the service's clock when `last` was its last entry. A request has at most 24 MiB.
