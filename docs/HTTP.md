# Using Forkallie over HTTP

For orchestrators that don't use the [fork helper](USING.md#forks), and for clients of your own. The service listens at `http://10.64.255.201:4318`. It takes declarations and gives reports only on the worker itself. Machines may only send evidence.

## Declare a fork

1. Declare the source machine too, or the run stays `UNVERIFIED`.
2. Announce the fork after the capture and before you make its machines, with an `id` of your own. The service confirms with `{"forking": ID}`. Make no machine on any other answer.
3. Make the machines.
4. Declare exactly that many machines, and name the `id`. Until then the run is `UNVERIFIED`. The service confirms with `{"expected": [ID, …]}`, the machines you sent, in your order. Take any other answer for a failure.

In a declaration, `from` is the point's `of`, and `at` is when the point was ready, by the clock that `/healthz` tells.

```sh
curl -d '[{"machine": "mch_a…", "from": null}]' "http://10.64.255.201:4318/forkallie/expect?run=nightly-review"
curl -d '{"id": "fork-1", "source": "mch_a…", "count": 1}' "http://10.64.255.201:4318/forkallie/forking?run=nightly-review"
curl -d '[{"machine": "mch_b…", "from": "mch_a…", "at": 1798574400000}]' \
  "http://10.64.255.201:4318/forkallie/expect?run=nightly-review&forking=fork-1"
curl "http://10.64.255.201:4318/forkallie/report?run=nightly-review"
```

## Declare a rollback

Announce one machine, and add `"replaces": "mch_…"` to its declaration, naming a machine the run has declared.

## Close a machine

A client of your own closes its machine with `POST /forkallie/present`, which must have `came`. It is `null`, or `{"epoch": …, "last": …}`: the epoch and the highest operation number its memory had when it learned that it is in a copy.
