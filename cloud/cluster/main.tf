# The cluster file for the servers that ../aws or ../gcp made, written by Virtax's own provider. It reaches nothing.

terraform {
  required_version = ">= 1.6"
  required_providers {
    virtaxinstall = {
      source = "boxd-sh/virtaxinstall"
    }
  }
}

variable "release" {
  description = "The Virtax release."
  type        = string
}

variable "servers" {
  description = "Each server, its network card, and the second address that the ingress node takes beside a control node."
  type        = list(object({ name = string, private = string, second = string, card = string }))
}

variable "pool" {
  description = "The bucket, or null for a file on the one server."
  type        = any
}

locals {
  workers = [for server in var.servers : server if server.name != "control"]
  # Virtax is installed from the first worker, and scripts/deploy serves Forkex's image there. It looks for the address
  # under [cluster].
  first = local.workers[0]
  # With one server, the control and ingress nodes are on it too, and share its address.
  front   = one(concat([for server in var.servers : server if server.name == "control"], length(local.workers) == 1 ? local.workers : []))
  second  = split("/", local.front.second)[0]
  alone   = length(local.workers) == 1
  form    = local.alone ? 0 : 1
  pools   = [{ local = { file = "/var/lib/virtax/pool.img", size = "24GiB" } }, { data = var.pool }][local.form]
  control = [{ name = "ctl-0" }, { name = "ctl-0", ssh = "ubuntu@${local.front.private}", at = local.front.private }][local.form]
  worker = [
    [{ name = "worker-0", outside = local.first.card, storage = { pools = local.pools } }],
    [for server in local.workers : { name = server.name, ssh = "ubuntu@${server.private}", at = server.private, outside = server.card, storage = { pools = local.pools } }],
  ][local.form]
  ingress = [
    { name = "ingress-0", addresses = [local.front.private] },
    { name = "ingress-0", ssh = "ubuntu@${local.front.private}", at = local.second, addresses = [local.front.private], edge = [local.front.card] },
  ][local.form]
}

data "virtaxinstall_cluster_config" "this" {
  release = { url = "https://storage.googleapis.com/virtax-releases", version = var.release }
  cluster = {
    name_servers = ["1.1.1.1", "8.8.8.8"]
    ssh          = "ubuntu@${local.first.private}"
    at           = local.first.private
    ranges       = [{ name = "ports", use = "ports", blocks = ["${local.front.private}/32"], only = [{ from = 30000, to = 32767 }] }]
  }
  control = [local.control]
  worker  = local.worker
  ingress = [local.ingress]
}

# A cluster file may hold a key, so the provider keeps it out of what is printed.
output "file" {
  value     = data.virtaxinstall_cluster_config.this.rendered
  sensitive = true
}
