# Virtax and Forkex on AWS or Google Cloud

One command makes a server on your account, installs Virtax and Forkex on it, and shows that a fork and a rollback end `VERIFIED`. Another removes everything. The server is set to end by itself after two hours, also when your computer is off. On AWS there is [one gap in that](#what-ends-by-itself-and-what-stays).

```sh
# What it would cost. Reaches nothing
cloud/forkex-cloud price gcp
# Says what it makes and the price, then asks
cloud/forkex-cloud up gcp
# What there is
cloud/forkex-cloud status
# Removes it, and shows that nothing is left
cloud/forkex-cloud down
```

You need Linux or macOS with Node 24, `git`, `ssh` and [OpenTofu](https://opentofu.org/docs/intro/install/), and `aws` or `gcloud` signed in to the account that pays. It uses `AWS_PROFILE`, or the project that `gcloud` is set to. In a new Google Cloud project, turn on the Compute Engine API first. `up` says so when it is off.

## What it costs

Prices listed on 2026-12-30, with a 60 GB disk and a public address for each server:

| Layout | Servers | An hour | Two hours |
|---|---|---:|---:|
| `up gcp` | one spot `n2-standard-4` | $0.127 | $0.25 |
| `up gcp --on-demand` | one `n2-standard-4` | $0.207 | $0.42 |
| `up gcp --workers 2` | two spot `n2-standard-4`, one spot `e2-standard-2` | $0.305 | $0.61 |
| `up aws` | one `c8i.2xlarge` | $0.386 | $0.77 |
| `up aws --workers 2` | two `c8i.2xlarge`, one `t3.medium` | $0.826 | $1.65 |
| `up aws --metal` | one `m5zn.metal` | $3.98 | $7.95 |

They are for `us-central1` and `us-east-1`, the regions it uses. Traffic out of the cloud is charged on top, and with more than one worker so are the bucket's requests and what it holds. [`prices.json`](prices.json) has each price and where it was read. A server without a price there is not made.

`--hours H` sets another end, from 1 to 12 hours. `--workers N` takes 1 to 4.

## The kinds of server

- **On AWS, the default is a layout that Virtax does not list as supported.** `c8i.2xlarge` runs Virtax's machines inside a virtual server. [Virtax's guide](https://docs.virtax.dev/setup/install/aws) calls metal "the supported kind of instance for a worker". It warns that on Intel servers that aren't metal, machines can stop by themselves within minutes.
- **`--metal` is the kind that Virtax supports on AWS.** It has 48 vCPUs, and an account may be limited to fewer, so `up` reads your limit first, and stops before it makes anything.
- **On Google Cloud, Virtax tests nested virtualization every night,** on the same `n2` family with twice the size. Google may take a spot server back at any time, and everything on it is then gone. `--on-demand` avoids that.

With one worker, the server is Virtax's control node, worker and ingress node, and the pool is a file on its disk. With more, a small server is the control and ingress node, and the workers share a private bucket. They reach it with the role or service account of their server, so no cloud access key is written anywhere. Each worker keeps its own list of calls, so the runs that `up` makes are held to the first. For a run on several, [start a collector and give the workers its token](../docs/USING.md#several-workers), which `up` doesn't do. The servers reach each other's private addresses.

## Where it was tried

- **AWS, on 2026-12-30:** `up aws` took 3 min 49 s, and `up aws --workers 2` took 4 min 21 s. On both, the fork and the rollback ended `VERIFIED`. The removal of the second took 95 s, and nothing was left.
- **Google Cloud, on 2026-12-30:** `up gcp` took 4 min 15 s on a spot `n2-standard-4` in a new project. The fork and the rollback ended `VERIFIED`. The removal took 1 min 48 s, and nothing was left. More than one server there is only rendered and checked by the tests.
- **`--metal`, and more than two workers:** not on a real account yet.

## What ends by itself, and what stays

| | Ends after `--hours` | Stays until `down` | Costs while it stays |
|---|---|---|---|
| Servers, their disks and addresses | yes | | |
| Network, firewall, SSH public key | | yes | nothing |
| Bucket, with more than one worker | | yes | $0.023 (AWS) or $0.110 (Google Cloud) for each GB in a month |
| Role or service account, with more than one worker | | yes | nothing |

Google Cloud deletes a server at its time whatever runs on it. On AWS a timer on the server powers it off, and AWS then removes it. A server that can't set its timer at its first start powers off at once. **On AWS, a server whose first start never runs that script has no end, and costs money until `up` or `down` removes it.**

`up` asks for the end of every server before it installs anything, and removes a server at once that names none, if it still carries the labels that this very `up` gave it. If one stays, it says so, with the server's id and its price. After that check, only the server's own system keeps the time on AWS, so run `down` when you are done. EC2 has an end of its own only through a fleet or an alarm, and both need a further role in your account.

You can stop `up` with Ctrl-C. The step under way finishes, and it then says what is there, what it costs and how to remove it. `up` and `down` don't work on the same deployment at the same time.

`up` takes the credentials once, after your answer, and checks that they are for the account it showed you by its number. It keeps them in memory only, so a profile that you change meanwhile changes nothing.

`down` removes what `up` made and nothing else. Everything carries two labels: `forkex-cloud=<id>`, and `forkex-cloud-mark` with 128 random bits that only this one `up` drew and keeps in its folder. Another computer could draw the same id, but not the same mark. Google has no labels on networks, firewall rules and service accounts, so there the id is in the name and the mark in the description. What has no label on either cloud, such as a role's policy, has to be part of something that has both.

If anything in the removal lacks one of the two, `down` removes nothing and says what it is. It looks again right before it removes anything. It then asks the cloud what is left, by the labels and by the servers that it made, and fails if there is anything, or if one question can't be answered. AWS goes on listing the labels of things for a while after they are gone, so `down` asks for each thing itself, and takes it as gone only when AWS says that there is none. On AWS the question what is left goes to every bucket and instance profile in the account, so whoever runs it needs to be allowed to read their tags. `up` asks the same before it makes anything, and stops if its id is in use already.

## What it does to the servers

- It lets in SSH and the Virtax API from your address only. Virtax's public ports stay closed to the outside.
- It holds off Ubuntu's automatic updates for good. They restart services within minutes of a start, Virtax's worker among them. The servers get no security updates in the meantime.
- It sets `net.ipv4.conf.all.rp_filter` to 2. Google's image has 1, and Virtax's machines then reach nothing outside.
- It gives the ingress node its second address where a restart keeps it.
- With one worker, it may make an SSH key on the server, with which the server reaches only itself. Virtax's installer works over SSH. With more, your computer's key answers through an SSH agent while the installation runs, and stays with you.
- It installs with [`scripts/one-host`](../scripts/one-host) and [`scripts/deploy`](../scripts/deploy), from the last commit of this repository.

Keys and state are in `~/.forkex-cloud`, which only you can read. `down` removes them. The API answers your computer without TLS, so use the SSH tunnel that `up` prints. The API is gRPC, which a browser or `curl` gets no page from. The `virtax` package and `vx` always use port 7400, so the tunnel has to end on that port here.

## Use it from your computer

`up` prints the line that opens the tunnel, and the one that sets the address and the key. In the same terminal as the second, in this repository after `npm ci`, this lists the cluster's nodes:

```js
import { connect } from "virtax";

const client = await connect();
for (const { kind, name, at } of await client.node.list()) console.log(kind, name, at);
await client.close();
process.exit();
```

**End a program of your own with `process.exit()` too.** The `virtax` package also tries the control node's own address, which only the cloud's network reaches. Your network may refuse that at once, or never answer. Node then waits for about two minutes after `client.close()` before it ends by itself, although every call worked.

## Check it without a cloud

```sh
node --test test/cloud.test.ts
# Also renders every layout with OpenTofu
FORKEX_CLOUD_HOME=~/.forkex-cloud node --test test/cloud.test.ts
```

The second needs `tofu` on the PATH, and a folder that `up` has used once, as that holds Virtax's provider.

`aws/main.tf` and `gcp/main.tf` are built on the examples of [terraform-provider-virtaxinstall](https://github.com/boxd-sh/terraform-provider-virtaxinstall), Apache-2.0. OpenTofu's registry doesn't have that provider, so `up` takes it from its GitHub releases and checks its checksum.
