# What a Virtax fork does to an agent's telemetry

Measured on 2026-12-29 from 14:04 EST: the first live fork with counted evidence at 14:09, the full matrix at 14:10, and the entropy finding reproduced by 14:14.

| Route | Status |
|---|---|
| Local nested VM (KVM, AMD-V) | Produced all evidence below |
| GitHub Actions `ubuntu-26.04` | Passed on [0.1.26](https://github.com/Zen-cronic/forkex/actions/runs/53178033440), [0.1.29](https://github.com/Zen-cronic/forkex/actions/runs/53178042355) and [0.1.30](https://github.com/Zen-cronic/forkex/actions/runs/53177763777), 2027-01-01: 35 runs each, all as expected, in 8 to 11 minutes from an empty runner |
| AWS EC2 nested virtualization | Not used for these measurements. [Tried later](../cloud/README.md#where-it-was-tried) |

Versions: Virtax 0.1.26 (server, `vx`, npm SDK), Ubuntu 26.04.1 with kernel 7.0.0-48, Node 24.13.1 on the host, `node:24-slim` in guests, OpenTelemetry JS API 1.10.0 and SDK 3.2.0.

## Observed

The workload starts two sibling spans, `plan` and `review`, and makes one model call for each. "Deliveries" counts those two spans as they arrived at the receiver. "Provider calls" counts receipts the mock provider wrote before it answered.

| Point saved | Machines | Export | Deliveries | Distinct IDs | Provider calls | Predicted calls |
|---|---:|---|---:|---:|---:|---:|
| before either call | 3 | held | 6 | 2 | 6 | 6 |
| between the calls | 3 | held | 6 | 2 | 4 | 4 |
| after both calls | 3 | held | 6 | 2 | 2 | 2 |
| between the calls | 2 | held | 4 | 2 | 3 | 3 |
| no fork | 1 | held | 2 | 2 | 2 | 2 |
| between the calls | 2 | flushed before capture | 3 | 2 | 3 | 3 |
| after both calls | 3 | flushed before capture | 2 | 2 | 2 | 2 |

One run per row. "Held" is a deliberately delayed exporter.

**Memory was forked, not rebuilt.** In the two-machine run both machines were PID 1 with the same in-memory marker and process start time, and their counters diverged (23 to 37 on the source, 16 to 27 on the child) before either was released.

## What flushing fixes

Flushing before the capture removes the overcount: a span that has left the machine can't be copied. It does not remove the undercount. A span still open at the capture is finished separately by each machine under one ID, so `review` shows one ID for two real calls.

## Randomness repeats after a fork

The source and two children each drew values after release, in 4 of 4 runs:

| Source | Same on all three machines |
|---|---|
| `Math.random`, OpenTelemetry's `RandomIdGenerator` | yes |
| `crypto.randomUUID`, with and without its cache | yes |
| `crypto.randomBytes`, `crypto.randomInt`, WebCrypto | yes |
| `/dev/urandom` | no |

Virtax gives a fork's kernel new randomness, on 0.1.26 a moment after the start, and generators inside the process go on from the copied state. So starting new spans after a fork is not a fix by itself: the new spans collide too.

The kernel's values differ almost at once. Up to Virtax 0.1.26, the very first one after a wake could repeat: [an issue](https://github.com/boxd-sh/virtax/issues/2980) reported it in 2 of 48 copies on 0.1.20, and 0.1.27 fixes it for points taken from then on. A probe read `/dev/urandom` without pause across the capture, on a source and two children. In 6 runs they drew 1,556,102 values that were certainly made after it, and none repeated. Up to the capture the machines' clock readings agree to the nanosecond, which marks where it fell to within one draw. That one draw was shared in 5 of the 6 runs. The probe spends most of its time waiting after a draw, so most of those were probably made before the capture, but it cannot tell them from the repeat in that issue. `npm run random` repeats both measurements on a cluster, and `evidence/2026-12-30-random` holds these results.

## Kept-alive connections die in a fork

A connection opened before the capture was reused after it, in 2 of 2 runs: it answered in about 23 ms on the source and timed out after 6 s on the child. A new connection from the same child took about 20 ms. In the matrix, the stock exporter hit this after a flush and lost both children's spans.

## Spans open across a capture end too early

In the eight recorded runs of the matrix where a call was made after the capture, inside a span that was open across it, that span's recorded end came before the end of the call: by 84 to 132 ms on the source and 0.6 to 0.9 s on the children. The SDK measures duration with a monotonic clock. On the children, it likely stood still between the capture and their start. We have not found the cause on the source. Forkex leaves these times as they were recorded.

## Docker Hub refuses, and a run hangs

After about 90 machines in an hour, every new machine stopped at its image. Virtax 0.1.26 asked the registry for a tag each time a machine was made from one, Docker Hub refused with `429 Too Many Requests`, and Virtax went on asking without failing the call. The disk's `waiting` field was the only place that said why. The experiment now makes one disk from an image pinned by digest, boots every machine from a copy of it, and gives every wait a deadline.

## Other findings

- A guest cannot reach its host's own addresses, apart from a host service's. The recorder therefore runs in a second machine that is never captured.
- Each run of the matrix boots 2 to 5 machines, the recorder's included. From its start until its last machine was done, a recorded run took 8 to 20 seconds, with three runs at once. Cleanup comes on top.

## Reproduce

The first table came from commit `506c127`. The current experiment replaced its held exporter with the stock one. On a host with Virtax, with `VIRTAX_API` and `VIRTAX_API_KEY` set:

```sh
npm ci
npm run live -- --checkpoint between --children 2
```
