# Servers for Virtax and Forkex on AWS. With one worker, one server is the whole cluster and its own disk is the pool.
# With more, a small server is the control and ingress node, and the workers share an S3 bucket that they reach with
# their role.
#
# Built on examples/aws/main.tf of https://github.com/boxd-sh/terraform-provider-virtaxinstall, Apache-2.0. Changed:
# one server can be everything, only the caller is let in, every server ends by itself, and the cluster file is written
# in ../cluster.

terraform {
  required_version = ">= 1.6"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}

variable "id" {
  description = "What everything made here is labelled with."
  type        = string
}

variable "mark" {
  description = "Drawn at random by the `up` that makes this, and by no other. An id alone can be drawn twice."
  type        = string
}

variable "region" {
  type = string
}

variable "zone" {
  type = string
}

variable "image" {
  description = "The servers' AMI: Ubuntu with a kernel of 6.17 or later."
  type        = string
}

variable "workers" {
  type = number
}

variable "worker_type" {
  type = string
}

variable "nested" {
  description = "Whether nested virtualization has to be switched on. A metal server needs none."
  type        = bool
}

variable "control_type" {
  type = string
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
  labels = { forkex-cloud = var.id, forkex-cloud-mark = var.mark, Name = "forkex-cloud-${var.id}" }
  shared = var.workers > 1
  # A server that powers off is terminated, so this works with nobody watching. The time is fixed at the first start,
  # and a restart keeps it. A server that can't set it powers off at once.
  end = <<-T
    #!/bin/bash
    set -eu
    trap '[ $? = 0 ] || /usr/bin/systemctl poweroff --force --force' EXIT
    at=$(($(date +%s) + ${var.hours * 3600}))
    cat >/etc/systemd/system/forkex-end.service <<S
    [Unit]
    Description=End this server
    [Service]
    Type=oneshot
    ExecStart=/usr/bin/systemctl poweroff --force --force
    S
    cat >/etc/systemd/system/forkex-end.timer <<S
    [Unit]
    Description=End this server when its time is up
    [Timer]
    OnCalendar=@$at
    Persistent=true
    AccuracySec=1s
    [Install]
    WantedBy=timers.target
    S
    systemctl daemon-reload
    systemctl enable --now forkex-end.timer
    systemctl is-active --quiet forkex-end.timer
  T
}

provider "aws" {
  region = var.region
  default_tags {
    tags = local.labels
  }
}

resource "aws_vpc" "cluster" {
  cidr_block = "10.10.0.0/24"
}

resource "aws_internet_gateway" "cluster" {
  vpc_id = aws_vpc.cluster.id
}

resource "aws_subnet" "cluster" {
  vpc_id                  = aws_vpc.cluster.id
  cidr_block              = "10.10.0.0/24"
  availability_zone       = var.zone
  map_public_ip_on_launch = true
}

resource "aws_route_table" "cluster" {
  vpc_id = aws_vpc.cluster.id
  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.cluster.id
  }
}

resource "aws_route_table_association" "cluster" {
  subnet_id      = aws_subnet.cluster.id
  route_table_id = aws_route_table.cluster.id
}

resource "aws_security_group" "servers" {
  name        = local.name
  description = "SSH and the Virtax API from one address"
  vpc_id      = aws_vpc.cluster.id

  ingress {
    description = "the servers reach each other"
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    self        = true
  }
  dynamic "ingress" {
    for_each = { ssh = 22, api = 7400 }
    content {
      description = ingress.key
      from_port   = ingress.value
      to_port     = ingress.value
      protocol    = "tcp"
      cidr_blocks = [var.caller]
    }
  }
  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

resource "aws_key_pair" "caller" {
  key_name   = local.name
  public_key = var.ssh_public_key
}

resource "aws_instance" "worker" {
  count                                = var.workers
  ami                                  = var.image
  instance_type                        = var.worker_type
  subnet_id                            = aws_subnet.cluster.id
  private_ip                           = cidrhost(aws_subnet.cluster.cidr_block, 20 + count.index)
  vpc_security_group_ids               = [aws_security_group.servers.id]
  key_name                             = aws_key_pair.caller.key_name
  iam_instance_profile                 = local.shared ? aws_iam_instance_profile.worker[0].name : null
  user_data                            = local.end
  instance_initiated_shutdown_behavior = "terminate"
  tags                                 = { Name = "${local.name}-worker-${count.index}" }

  dynamic "cpu_options" {
    for_each = var.nested ? [true] : []
    content {
      nested_virtualization = "enabled"
    }
  }
  metadata_options {
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
  }
  root_block_device {
    volume_type           = "gp3"
    volume_size           = var.disk
    delete_on_termination = true
    tags                  = local.labels
  }
}

resource "aws_instance" "control" {
  count                                = local.shared ? 1 : 0
  ami                                  = var.image
  instance_type                        = var.control_type
  subnet_id                            = aws_subnet.cluster.id
  private_ip                           = cidrhost(aws_subnet.cluster.cidr_block, 10)
  secondary_private_ips                = [cidrhost(aws_subnet.cluster.cidr_block, 11)]
  vpc_security_group_ids               = [aws_security_group.servers.id]
  key_name                             = aws_key_pair.caller.key_name
  user_data                            = local.end
  instance_initiated_shutdown_behavior = "terminate"
  tags                                 = { Name = "${local.name}-control" }

  # Without it, a busy t3 is charged for more than its price.
  credit_specification {
    cpu_credits = "standard"
  }
  metadata_options {
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
  }
  root_block_device {
    volume_type           = "gp3"
    volume_size           = var.disk
    delete_on_termination = true
    tags                  = local.labels
  }
}

resource "aws_s3_bucket" "pool" {
  count         = local.shared ? 1 : 0
  bucket        = local.name
  force_destroy = true
}

resource "aws_s3_bucket_public_access_block" "pool" {
  count                   = local.shared ? 1 : 0
  bucket                  = aws_s3_bucket.pool[0].id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_iam_role" "worker" {
  count = local.shared ? 1 : 0
  name  = local.name
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = "sts:AssumeRole", Principal = { Service = "ec2.amazonaws.com" } }]
  })
}

resource "aws_iam_role_policy" "pool" {
  count = local.shared ? 1 : 0
  name  = "pool"
  role  = aws_iam_role.worker[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = "s3:ListBucket", Resource = "arn:aws:s3:::${local.name}" },
      { Effect = "Allow", Action = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"], Resource = "arn:aws:s3:::${local.name}/*" },
    ]
  })
}

resource "aws_iam_instance_profile" "worker" {
  count = local.shared ? 1 : 0
  name  = local.name
  role  = aws_iam_role.worker[0].name
}

output "servers" {
  value = concat(
    [for i, server in aws_instance.worker : { name = "worker-${i}", public = server.public_ip, private = server.private_ip, second = "" }],
    [for server in aws_instance.control : { name = "control", public = server.public_ip, private = server.private_ip, second = "${cidrhost(aws_subnet.cluster.cidr_block, 11)}/24" }],
  )
}

output "pool" {
  value = local.shared ? { store = "s3", endpoint = "https://s3.${var.region}.amazonaws.com", bucket = local.name, region = var.region, prefix = "cluster/data", size = "1TiB" } : null
}
