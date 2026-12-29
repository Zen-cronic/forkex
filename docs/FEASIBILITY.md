# Feasibility: GO

Started 2026-12-29 14:04 EST. First live fork with counted evidence at 14:09, full matrix at 14:10, entropy finding reproduced by 14:14.

| Route | Status |
|---|---|
| Local nested VM (KVM, AMD-V) | Produced all evidence below |
| GitHub Actions `ubuntu-26.04` | Not run yet |
| AWS EC2 nested virtualization | Not needed, not tried |

Versions: Virtax 0.1.26 (server, `vx`, npm SDK), Ubuntu 26.04.1 with kernel 7.0.0-48, Node 24.13.1 on the host, `node:24-slim` in guests, OpenTelemetry JS API 1.10.0 and SDK 3.2.0.

## Observed

The workload starts two sibling spans, `plan` and `review`, and makes one model call for each. "Deliveries" counts those two spans as they arrived at the receiver. "Provider calls" counts receipts the mock provider wrote before it answered.

| Capture point | Machines | Export | Deliveries | Distinct IDs | Provider calls | Predicted calls |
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

The kernel reseeds itself after a fork, and generators inside the process do not. So starting new spans after a fork is not a fix by itself: the new spans collide too.

## Other findings

- A guest cannot reach its host's own addresses. The recorder therefore runs in a second machine that is never captured.
- Each run boots 2 to 4 machines and takes 8 to 12 seconds, cleanup included.

## Reproduce

On a host with Virtax, with `VIRTAX_API` and `VIRTAX_API_KEY` set:

```sh
npm ci
npm run live -- --checkpoint between --children 2
```
