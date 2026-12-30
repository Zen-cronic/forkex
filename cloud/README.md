# Virtax and Forkex on AWS or Google Cloud

One command makes a server on your account, installs Virtax and Forkex on it, and shows that a fork and a rollback end `VERIFIED`. Another removes everything. The server ends by itself after two hours, also when your computer is off.

```sh
cloud/forkex-cloud price gcp    # what it would cost. Reaches nothing
cloud/forkex-cloud up gcp       # says what it makes and the price, then asks
cloud/forkex-cloud status
cloud/forkex-cloud down         # removes it, and shows that nothing is left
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

- **On AWS, the default is a layout that Virtax does not test.** `c8i.2xlarge` runs Virtax's machines inside a virtual server. AWS offers this, and [Virtax's guide](https://docs.virtax.dev/setup/install/aws) calls it "not a setup we test".
- **`--metal` is the kind that Virtax tests on AWS.** It has 48 vCPUs, and an account may be limited to fewer, so `up` reads your limit first, and stops before it makes anything.
- **On Google Cloud, Virtax tests nested virtualization every night,** on the same `n2` family with twice the size. Google may take a spot server back at any time, and everything on it is then gone. `--on-demand` avoids that.

With one worker, the server is Virtax's control node, worker and ingress node, and the pool is a file on its disk. With more, a small server is the control and ingress node, and the workers share a private bucket. They reach it with the role or service account of their server, so no key is written anywhere. **A run must stay on one worker**, as each worker keeps its own ledger. The runs that `up` makes are held to the first.

## What ends by itself, and what stays

| | Ends after `--hours` | Stays until `down` | Costs while it stays |
|---|---|---|---|
| Servers, their disks and addresses | yes | | |
| Network, firewall, SSH public key | | yes | nothing |
| Bucket, with more than one worker | | yes | $0.023 (AWS) or $0.110 (Google Cloud) for each GB in a month |
| Role or service account, with more than one worker | | yes | nothing |

Google Cloud deletes a server at its time whatever runs on it. On AWS a timer on the server powers it off, and AWS then removes it. `up` stops if that timer doesn't run. If the server's own system breaks down, the timer can't act, so on AWS run `down` when you are done.

`down` removes what `up` made and nothing else: it stops if anything in the removal doesn't carry the label `forkex-cloud=<id>`. Google has no labels on networks, firewall rules and service accounts, so there the id is in the name. It then asks the cloud what carries the id, and fails if there is anything, or if the question can't be answered.

## What it does to the servers

- It lets in SSH and the Virtax API from your address only. Virtax's public ports stay closed to the outside.
- It holds off Ubuntu's automatic updates for good. They restart services within minutes of a start, Virtax's worker among them. The servers get no security updates in the meantime.
- It sets `net.ipv4.conf.all.rp_filter` to 2. Google's image has 1, and Virtax's machines then reach nothing outside.
- It gives the ingress node its second address where a restart keeps it.
- It installs with [`scripts/one-host`](../scripts/one-host) and [`scripts/deploy`](../scripts/deploy), from the last commit of this repository.

Keys and state are in `~/.forkex-cloud`, which only you can read. `down` removes them. The API answers your computer without TLS, so use the SSH tunnel that `up` prints.

## Check it without a cloud

```sh
node --test test/cloud.test.ts
FORKEX_CLOUD_HOME=~/.forkex-cloud node --test test/cloud.test.ts   # also renders every layout with OpenTofu
```

The second needs `tofu` on the PATH, and a folder that `up` has used once, as that holds Virtax's provider.

`aws/main.tf` and `gcp/main.tf` are built on the examples of [terraform-provider-virtaxinstall](https://github.com/boxd-sh/terraform-provider-virtaxinstall), Apache-2.0. OpenTofu's registry doesn't have that provider, so `up` takes it from its GitHub releases and checks its checksum.
