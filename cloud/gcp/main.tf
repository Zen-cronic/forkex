# Servers for Virtax and Forkex on Google Cloud. With one worker, one server is the whole cluster and its own disk is
# the pool. With more, a small server is the control and ingress node, and the workers share a zonal bucket that they
# reach with their service account.
#
# Built on examples/gcp/main.tf of https://github.com/boxd-sh/terraform-provider-virtaxinstall, Apache-2.0. Changed:
# one server can be everything, only the caller is let in, every server ends by itself, and the cluster file is written
# in ../cluster.

terraform {
  required_version = ">= 1.6"
  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 7.0"
    }
  }
}

variable "id" {
  description = "What everything made here is labelled with. Google has no labels on networks, firewall rules and service accounts, so there it is in the name."
  type        = string
}

variable "mark" {
  description = "Drawn at random by the `up` that makes this, and by no other. An id alone can be drawn twice. What has no labels has it as its description."
  type        = string
}

variable "project" {
  type = string
}

variable "region" {
  type = string
}

variable "zone" {
  type = string
}

variable "image" {
  description = "The servers' image: Ubuntu with a kernel of 6.17 or later."
  type        = string
}

variable "workers" {
  type = number
}

variable "worker_type" {
  type = string
}

variable "control_type" {
  type = string
}

variable "spot" {
  description = "Whether the servers are spot: cheaper, and Google may take them back."
  type        = bool
}

variable "disk" {
  description = "Each server's disk, in GB."
  type        = number
}

variable "hours" {
  description = "How long a server lives."
  type        = number
}

variable "caller" {
  description = "The one address that is let in, as a block."
  type        = string
}

variable "ssh_public_key" {
  type = string
}

locals {
  name   = "forkex-cloud-${var.id}"
  labels = { forkex-cloud = var.id, forkex-cloud-mark = var.mark }
  marked = "forkex-cloud-mark=${var.mark}"
  shared = var.workers > 1
  servers = merge(
    { for i in range(var.workers) : "worker-${i}" => { type = var.worker_type, host = 20 + i, second = "" } },
    local.shared ? { control = { type = var.control_type, host = 10, second = "${cidrhost("10.10.0.0/24", 11)}/32" } } : {},
  )
}

provider "google" {
  project        = var.project
  region         = var.region
  zone           = var.zone
  default_labels = local.labels
}

resource "google_compute_network" "cluster" {
  name                    = local.name
  description             = local.marked
  auto_create_subnetworks = false
}

resource "google_compute_subnetwork" "cluster" {
  name          = local.name
  description   = local.marked
  network       = google_compute_network.cluster.id
  ip_cidr_range = "10.10.0.0/24"
}

resource "google_compute_firewall" "servers" {
  name          = "${local.name}-servers"
  description   = local.marked
  network       = google_compute_network.cluster.id
  direction     = "INGRESS"
  source_ranges = ["10.10.0.0/24"]
  allow {
    protocol = "all"
  }
}

resource "google_compute_firewall" "caller" {
  name          = "${local.name}-caller"
  description   = local.marked
  network       = google_compute_network.cluster.id
  direction     = "INGRESS"
  source_ranges = [var.caller]
  allow {
    protocol = "tcp"
    ports    = ["22", "7400"]
  }
}

resource "google_compute_instance" "server" {
  for_each       = local.servers
  name           = "${local.name}-${each.key}"
  machine_type   = each.value.type
  zone           = var.zone
  can_ip_forward = true
  labels         = local.labels

  dynamic "advanced_machine_features" {
    for_each = each.key == "control" ? [] : [true]
    content {
      enable_nested_virtualization = true
    }
  }
  boot_disk {
    auto_delete = true
    initialize_params {
      image  = var.image
      size   = var.disk
      type   = "pd-balanced"
      labels = local.labels
    }
  }
  network_interface {
    subnetwork = google_compute_subnetwork.cluster.id
    network_ip = cidrhost("10.10.0.0/24", each.value.host)
    access_config {}
    dynamic "alias_ip_range" {
      for_each = each.value.second == "" ? [] : [each.value.second]
      content {
        ip_cidr_range = alias_ip_range.value
      }
    }
  }
  # Google deletes the server at the end of its time, whatever runs on it and whoever watches.
  scheduling {
    provisioning_model          = var.spot ? "SPOT" : "STANDARD"
    preemptible                 = var.spot
    automatic_restart           = false
    on_host_maintenance         = "TERMINATE"
    instance_termination_action = "DELETE"
    max_run_duration {
      seconds = var.hours * 3600
    }
  }
  dynamic "service_account" {
    for_each = local.shared && each.key != "control" ? [google_service_account.pool[0].email] : []
    content {
      email  = service_account.value
      scopes = ["https://www.googleapis.com/auth/devstorage.read_write"]
    }
  }
  metadata = {
    ssh-keys               = "ubuntu:${var.ssh_public_key}"
    block-project-ssh-keys = "true"
    enable-oslogin         = "FALSE"
  }
}

resource "google_storage_bucket" "pool" {
  count                       = local.shared ? 1 : 0
  name                        = local.name
  location                    = upper(var.region)
  storage_class               = "RAPID"
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  force_destroy               = true
  custom_placement_config {
    data_locations = [upper(var.zone)]
  }
  hierarchical_namespace {
    enabled = true
  }
  # Google would keep what is deleted for seven days, and charge for it.
  soft_delete_policy {
    retention_duration_seconds = 0
  }
}

resource "google_service_account" "pool" {
  count        = local.shared ? 1 : 0
  account_id   = local.name
  display_name = "Virtax workers"
  description  = local.marked
}

resource "google_storage_bucket_iam_member" "pool" {
  for_each = local.shared ? toset(["roles/storage.objectUser", "roles/storage.legacyBucketReader"]) : []
  bucket   = google_storage_bucket.pool[0].name
  role     = each.value
  member   = "serviceAccount:${google_service_account.pool[0].email}"
}

output "servers" {
  value = [for name, server in google_compute_instance.server : {
    name    = name
    public  = server.network_interface[0].access_config[0].nat_ip
    private = server.network_interface[0].network_ip
    second  = local.servers[name].second
  }]
}

output "pool" {
  value = local.shared ? { store = "gcs", bucket = local.name, prefix = "cluster/data", size = "1TiB" } : null
}
