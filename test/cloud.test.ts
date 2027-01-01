// The installer for AWS and Google Cloud, without either. Errors that cost money or open a door come first: each plan
// is broken in one way at a time, and has to be refused. With OpenTofu at hand, the plans are the real ones, rendered
// against stand-in values:
//   FORKEX_CLOUD_HOME=~/.forkex-cloud node --test test/cloud.test.ts
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { connect as connectTo, createServer as createForward, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { control } from "virtax/testing";
import type {} from "../cloud/main.ts"; // it runs as a program, and this has it type-checked
import { type Change, disk, hourly, perHour, type Plan, problems, servers, type Wish, wrongRemovals } from "../cloud/plan.ts";

const root = join(import.meta.dirname, ".."), scratch = mkdtempSync(join(tmpdir(), "forkex-cloud-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
const id = "a1b2c3d4", caller = "203.0.113.7/32", publicKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIqLP0nVGPbDtu8Z0G1h1XQfYx6p6zJ8b1hT5i5d3r8q stand-in";
const name = `forkex-cloud-${id}`, mark = "0123456789abcdef0123456789abcdef", tags_all = { "forkex-cloud": id, "forkex-cloud-mark": mark }, description = `forkex-cloud-mark=${mark}`;
const wish = (over: Partial<Wish> & Pick<Wish, "cloud">): Wish => ({ workers: 1, hours: 2, metal: false, spot: over.cloud === "gcp", ...over });
const layouts: Record<string, Wish> = {
  "one server on AWS": wish({ cloud: "aws" }), "two workers on AWS": wish({ cloud: "aws", workers: 2 }), "one metal server on AWS": wish({ cloud: "aws", metal: true, hours: 1 }),
  "one spot server on Google Cloud": wish({ cloud: "gcp" }), "one server on demand on Google Cloud": wish({ cloud: "gcp", spot: false }), "two workers on Google Cloud": wish({ cloud: "gcp", workers: 2, hours: 3 }),
};

// Plans by hand: only what is judged
const created = (type: string, name: string, after: Record<string, unknown>): Change => ({ type, address: `${type}.${name}`, change: { actions: ["create"], after } });
function byHand(wish: Wish): Plan {
  const tags_all = { "forkex-cloud": id, "forkex-cloud-mark": mark }, all: Change[] = []; // its own, as a test changes them
  for (const { type, count } of servers(wish)) for (let i = 0; i < count; i++) all.push(wish.cloud === "aws"
    ? created("aws_instance", `${type}-${i}`, {
      tags_all, instance_type: type, instance_initiated_shutdown_behavior: "terminate", root_block_device: [{ delete_on_termination: true, volume_size: disk }],
      user_data: `at=$(($(date +%s) + ${wish.hours * 3600}))\nsystemctl enable --now forkex-end.timer\n`, cpu_options: [{ nested_virtualization: "enabled" }],
    })
    : created("google_compute_instance", `${type}-${i}`, {
      effective_labels: tags_all, machine_type: type, boot_disk: [{ auto_delete: true, initialize_params: [{ size: disk }] }], advanced_machine_features: [{ enable_nested_virtualization: true }],
      scheduling: [{ provisioning_model: wish.spot ? "SPOT" : "STANDARD", instance_termination_action: "DELETE", max_run_duration: [{ seconds: wish.hours * 3600 }] }],
    }));
  const door = (port: number): object => ({ protocol: "tcp", from_port: port, to_port: port, cidr_blocks: [caller], self: false });
  all.push(...wish.cloud === "aws"
    ? [created("aws_vpc", "cluster", { tags_all }), created("aws_security_group", "servers", { tags_all, ingress: [door(22), door(7400), { protocol: "-1", from_port: 0, to_port: 0, self: true, cidr_blocks: [] }] })]
    : [created("google_compute_network", "cluster", { name, description }), created("google_compute_firewall", "caller", { name: `${name}-caller`, description, direction: "INGRESS", source_ranges: [caller], allow: [{ protocol: "tcp", ports: ["22", "7400"] }] })]);
  return { resource_changes: all, output_changes: { servers: { after_sensitive: false } } };
}

// Plans by OpenTofu
const given = process.env["FORKEX_CLOUD_HOME"], hasTofu = given !== undefined && spawnSync("tofu", ["version"]).status === 0;
const skip = hasTofu ? false : "needs OpenTofu on the PATH, and FORKEX_CLOUD_HOME";
/** What the programs here get of this computer's environment. Anything else in it could be a secret, and a test that fails prints what a program said. */
const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(PATH|HOME|USER|TMPDIR|LANG)$/.test(name)));
const env = { ...clean, TF_PLUGIN_CACHE_DIR: join(given ?? scratch, "plugins"), AWS_EC2_METADATA_DISABLED: "true", AWS_CONFIG_FILE: "/dev/null", AWS_SHARED_CREDENTIALS_FILE: "/dev/null" };
const tofu = (cwd: string, ...args: string[]): string => {
  const { status, stdout, stderr } = spawnSync("tofu", args, { cwd, env, encoding: "utf8", maxBuffer: 1 << 28 });
  assert.equal(status, 0, stderr);
  return stdout;
};
const modules = new Map<string, string>();
function module(name: string, ...init: string[]): string {
  const known = modules.get(name);
  if (known) return known;
  const at = join(scratch, name);
  cpSync(join(root, "cloud", name), at, { recursive: true });
  if (name === "aws") writeFileSync(join(at, "offline_override.tf"), 'provider "aws" {\n  access_key = "stand-in"\n  secret_key = "stand-in"\n  skip_credentials_validation = true\n  skip_requesting_account_id = true\n  skip_metadata_api_check = true\n}\n');
  if (name === "gcp") writeFileSync(join(at, "offline_override.tf"), 'provider "google" {\n  access_token = "stand-in"\n}\n');
  mkdirSync(env.TF_PLUGIN_CACHE_DIR, { recursive: true });
  tofu(at, "init", ...init);
  modules.set(name, at);
  return at;
}
const rendered = new Map<Wish, string>();
function byTofu(wish: Wish): Plan {
  if (!rendered.has(wish)) {
    const at = module(wish.cloud), [worker, control] = servers(wish), aws = wish.cloud === "aws";
    writeFileSync(join(at, "terraform.tfvars.json"), JSON.stringify({
      id, mark, workers: wish.workers, worker_type: worker!.type, control_type: control?.type ?? "", disk, hours: wish.hours, caller, ssh_public_key: publicKey,
      ...(aws ? { region: "us-east-1", zone: "us-east-1a", image: "ami-0123456789abcdef0", nested: !wish.metal } : { project: "stand-in", region: "us-central1", zone: "us-central1-a", image: "ubuntu-os-cloud/ubuntu-2604-lts-amd64", spot: wish.spot }),
    }));
    tofu(at, "plan", "-out=plan");
    rendered.set(wish, tofu(at, "show", "-json", "plan"));
  }
  return JSON.parse(rendered.get(wish)!) as Plan;
}

type Row = Record<string, any>;
const first = (plan: Plan, ...types: string[]): Row => plan.resource_changes!.find(({ type }) => types.includes(type))!.change.after!;
const server = (plan: Plan): Row => first(plan, "aws_instance", "google_compute_instance");
/** One fault each, and what has to be said of it. */
const faults: Record<string, { only?: "aws" | "gcp"; spoil: (plan: Plan) => void; said: RegExp }> = {
  "SSH open to everyone": { only: "aws", spoil: (plan) => { first(plan, "aws_security_group")["ingress"].find((rule: Row) => rule["from_port"] === 22).cidr_blocks = ["0.0.0.0/0"]; }, said: /lets in ports 22 to 22 from 0\.0\.0\.0\/0/ },
  "everyone beside the caller": { only: "aws", spoil: (plan) => { first(plan, "aws_security_group")["ingress"].find((rule: Row) => rule["from_port"] === 7400).cidr_blocks.push("0.0.0.0/0"); }, said: /lets in ports 7400 to 7400 from 203\.0\.113\.7\/32, 0\.0\.0\.0\/0/ },
  "open over IPv6": { only: "aws", spoil: (plan) => { first(plan, "aws_security_group")["ingress"].find((rule: Row) => rule["from_port"] === 22).ipv6_cidr_blocks = ["::/0"]; }, said: /from 203\.0\.113\.7\/32, ::\/0/ },
  "a span of ports": { only: "aws", spoil: (plan) => { first(plan, "aws_security_group")["ingress"].find((rule: Row) => rule["from_port"] === 22).to_port = 65535; }, said: /lets in ports 22 to 65535/ },
  "rules known only later": { only: "aws", spoil: (plan) => { delete first(plan, "aws_security_group")["ingress"]; }, said: /doesn't say what it lets in/ },
  "a firewall open to everyone": { only: "gcp", spoil: (plan) => { plan.resource_changes!.filter(({ type }) => type === "google_compute_firewall").forEach(({ change }) => { change.after!["source_ranges"] = ["0.0.0.0/0"]; }); }, said: /lets in .* from 0\.0\.0\.0\/0/ },
  "a firewall that says nothing of where from": { only: "gcp", spoil: (plan) => { plan.resource_changes!.filter(({ type }) => type === "google_compute_firewall").forEach(({ change }) => { delete change.after!["source_ranges"]; }); }, said: /from somewhere unknown/ },
  "a further port for the caller": { only: "gcp", spoil: (plan) => { const rule = plan.resource_changes!.find(({ change }) => change.after?.["source_ranges"]?.[0] === caller)!; rule.change.after!["allow"][0].ports.push("5000"); }, said: /lets in .*5000/ },
  "a server without the label": { spoil: (plan) => { const row = server(plan); (row["tags_all"] ?? row["effective_labels"])["forkex-cloud"] = "another"; }, said: /doesn't carry the label forkex-cloud=a1b2c3d4/ },
  "a network without the label": { spoil: (plan) => { const row = first(plan, "aws_vpc", "google_compute_network"); row["tags_all"] = {}; row["name"] = "default"; }, said: /doesn't carry the label|isn't named/ },
  "a server without the mark": { spoil: (plan) => { const row = server(plan); delete (row["tags_all"] ?? row["effective_labels"])["forkex-cloud-mark"]; }, said: /instance.* doesn't carry the mark of the `up` that made a1b2c3d4/ },
  "a network without the mark": { spoil: (plan) => { const row = first(plan, "aws_vpc", "google_compute_network"); if (row["tags_all"]) row["tags_all"]["forkex-cloud-mark"] = "another"; row["description"] = "ours"; }, said: /(vpc|network)\.cluster doesn't carry the mark/ },
  "a server on AWS that ends without being removed": { only: "aws", spoil: (plan) => { server(plan)["instance_initiated_shutdown_behavior"] = "stop"; }, said: /isn't removed when it powers off/ },
  "a server on AWS without an end": { only: "aws", spoil: (plan) => { server(plan)["user_data"] = null; }, said: /doesn't end by itself after \d hours/ },
  "a server on AWS that ends later than said": { only: "aws", spoil: (plan) => { server(plan)["user_data"] = server(plan)["user_data"].replace(/\+ \d+\)\)/, "+ 72000))"); }, said: /doesn't end by itself after \d hours/ },
  "a server on Google Cloud without an end": { only: "gcp", spoil: (plan) => { server(plan)["scheduling"][0].max_run_duration = []; }, said: /doesn't end by itself after \d hours/ },
  "a server on Google Cloud that only stops": { only: "gcp", spoil: (plan) => { server(plan)["scheduling"][0].instance_termination_action = "STOP"; }, said: /doesn't end by itself after \d hours/ },
  "a disk that stays": { spoil: (plan) => { const row = server(plan); (row["root_block_device"]?.[0] ?? {}).delete_on_termination = false; (row["boot_disk"]?.[0] ?? {}).auto_delete = false; }, said: /leaves its disk behind/ },
  "a server without a price": { spoil: (plan) => { const row = server(plan); row["instance_type" in row ? "instance_type" : "machine_type"] = "huge-1"; }, said: /there is no price for huge-1/ },
  "a disk of unknown size": { spoil: (plan) => { const row = server(plan); (row["root_block_device"]?.[0] ?? {}).volume_size = undefined; (row["boot_disk"]?.[0]?.initialize_params?.[0] ?? {}).size = undefined; }, said: /the price of its disk can't be told/ },
  "one server more than was said": { spoil: (plan) => { plan.resource_changes!.push(structuredClone(plan.resource_changes!.find(({ type }) => /instance$/.test(type) )!)); }, said: /it would cost \$[\d.]+ an hour, and \$[\d.]+ was said/ },
  "on demand where spot was said": { only: "gcp", spoil: (plan) => { const spot = server(plan)["scheduling"][0]; spot.provisioning_model = spot.provisioning_model === "SPOT" ? "STANDARD" : "SPOT"; }, said: /it would cost/ },
  "an output that is a secret": { spoil: (plan) => { plan.output_changes = { ...plan.output_changes, key: { after_sensitive: true } }; }, said: /the output key is a secret/ },
  "a private key written into a server": { spoil: (plan) => { const row = server(plan); row["metadata"] = { note: "-----BEGIN OPENSSH PRIVATE KEY-----" }; }, said: /a secret is written in it/ },
  "a kind nobody expects": { spoil: (plan) => { plan.resource_changes!.push(created("aws_nat_gateway", "extra", { tags_all: { "forkex-cloud": id } })); }, said: /is of a kind that this command doesn't make/ },
  "something that is there already": { spoil: (plan) => { plan.resource_changes![0]!.change.actions = ["delete", "create"]; }, said: /would be changed \(delete, create\)/ },
};

for (const [how, plan] of [["by hand", byHand], ["by OpenTofu", byTofu]] as const) for (const [layout, wish] of Object.entries(layouts)) {
  test(`${layout}, planned ${how}: it is let through as it is, and with any one fault it is not`, { skip: plan === byTofu && skip }, () => {
    assert.deepEqual(problems(plan(wish), wish, id, caller, mark), []);
    for (const [what, { only, spoil, said }] of Object.entries(faults)) {
      if (only && only !== wish.cloud) continue;
      const spoilt = plan(wish);
      spoil(spoilt);
      assert.match(problems(spoilt, wish, id, caller, mark).join("\n"), said, what);
    }
  });
}
test("a server without nested virtualization is refused, except a metal one", () => {
  for (const each of [layouts["one server on AWS"]!, layouts["one spot server on Google Cloud"]!]) {
    const plan = byHand(each);
    server(plan)["cpu_options"] = server(plan)["advanced_machine_features"] = [];
    assert.match(problems(plan, each, id, caller, mark).join(), /has no nested virtualization/);
  }
  const metal = layouts["one metal server on AWS"]!, plan = byHand(metal);
  server(plan)["cpu_options"] = [];
  assert.deepEqual(problems(plan, metal, id, caller, mark), []);
});
test("the caller has to be one address", () => { for (const block of ["0.0.0.0/0", "203.0.113.0/24", ""]) assert.match(problems(byHand(layouts["one server on AWS"]!), layouts["one server on AWS"]!, id, block, mark).join(), /isn't a single address/); });

const going = (type: string, before: Record<string, unknown>, actions = ["delete"]): Change => ({ type, address: `${type}.x`, change: { actions, before } });
test("a removal may only remove, and only what carries the id", () => {
  const gone = going;
  const mine = gone("aws_vpc", { tags_all });
  assert.deepEqual(wrongRemovals({ resource_changes: [mine, gone("google_compute_network", { name, description }), gone("aws_vpc", {}, ["no-op"])] }, id, mark), []);
  for (const each of [gone("aws_vpc", { tags_all: { "forkex-cloud": "another" } }), gone("aws_vpc", { tags_all: null }), gone("google_compute_network", { name: "default", description }), gone("google_compute_network", { name: `${name}5`, description }), gone("aws_db_instance", { tags_all }), gone("aws_vpc", { tags_all }, ["update"])])
    assert.equal(wrongRemovals({ resource_changes: [mine, each] }, id, mark).length, 1);
});
test("a removal takes nothing that another up made under the same id, or that has no mark", () => {
  for (const [type, kind] of [["aws_instance", "tags_all"], ["aws_s3_bucket", "tags_all"], ["google_compute_instance", "effective_labels"]] as const) for (const theirs of [{ "forkex-cloud": id }, { ...tags_all, "forkex-cloud-mark": "f".repeat(32) }]) {
    assert.match(wrongRemovals({ resource_changes: [going(type, { [kind]: theirs })] }, id, mark).join(), /doesn't carry the mark of the `up` that made a1b2c3d4/);
  }
  for (const type of ["google_compute_network", "google_compute_firewall", "google_compute_subnetwork", "google_service_account"]) for (const theirs of [undefined, "", `forkex-cloud-mark=${"f".repeat(32)}`]) {
    assert.match(wrongRemovals({ resource_changes: [going(type, { name, account_id: name, description: theirs })] }, id, mark).join(), /doesn't carry the mark/);
  }
  // Without a mark in what was kept there is no proof at all
  assert.equal(wrongRemovals({ resource_changes: [going("aws_vpc", { tags_all }), going("aws_vpc", { tags_all: { "forkex-cloud": id } })] }, id, undefined).length, 2);
});

/** What has no label of its own, and what it is part of. */
const parts: Record<string, { part: Change; of: Change[] }> = {
  "a role's policy": { part: going("aws_iam_role_policy", { name: "pool", role: name }), of: [going("aws_iam_role", { tags_all, name, id: name })] },
  "a subnet's route table": { part: going("aws_route_table_association", { subnet_id: "subnet-1", route_table_id: "rtb-1" }), of: [going("aws_subnet", { tags_all, id: "subnet-1" }), going("aws_route_table", { tags_all, id: "rtb-1" })] },
  "a bucket's access block": { part: going("aws_s3_bucket_public_access_block", { bucket: name }), of: [going("aws_s3_bucket", { tags_all, bucket: name, id: name })] },
  "a bucket's member": { part: going("google_storage_bucket_iam_member", { bucket: `b/${name}` }), of: [going("google_storage_bucket", { effective_labels: tags_all, name, id: name })] },
};
test("a part without a label goes only with the thing of this deployment that it is part of", () => {
  for (const [what, { part, of }] of Object.entries(parts)) {
    assert.deepEqual(wrongRemovals({ resource_changes: [part, ...of] }, id, mark), [], what);
    for (const parent of of) {
      const rest = of.filter((each) => each !== parent), changed = (over: Record<string, unknown>): Change => going(parent.type, { ...parent.change.before, ...over });
      const said = (...others: Change[]): string => wrongRemovals({ resource_changes: [part, ...rest, ...others] }, id, mark).filter((line) => line.startsWith(part.address)).join();
      for (const [how, others] of [["none", []], ["another one", [changed({ id: "other", name: `${name}-other`, bucket: "other" })]], ["one of another deployment", [changed({ tags_all: { ...tags_all, "forkex-cloud": "another" }, effective_labels: { ...tags_all, "forkex-cloud": "another" } })]], ["one of another up", [changed({ tags_all: { "forkex-cloud": id, "forkex-cloud-mark": "other" }, effective_labels: { "forkex-cloud": id } })]]] as const)
        assert.match(said(...others), new RegExp(`is part of no ${parent.type} of ${id}`), `${what}, with ${how}`);
    }
    // Nothing at both ends is not the same thing.
    assert.equal(wrongRemovals({ resource_changes: [going(part.type, {}), ...of.map(({ type }) => going(type, { tags_all, effective_labels: tags_all }))] }, id, mark).length, 1, what);
  }
});
test("every layout, made and then planned for removal by OpenTofu, may be removed", { skip }, () => {
  for (const wish of [layouts["one server on AWS"]!, layouts["two workers on AWS"]!, layouts["one spot server on Google Cloud"]!, layouts["two workers on Google Cloud"]!]) {
    const { planned_values } = byTofu(wish) as unknown as { planned_values: { root_module: { resources: { type: string; name: string; index?: string | number; provider_name: string; schema_version: number; values: Row }[] } } };
    // What the cloud would have named, and what refers to it, in the way that the providers write it down.
    const refers: Record<string, Row> = {
      aws_route_table_association: { subnet_id: "aws_subnet.cluster", route_table_id: "aws_route_table.cluster" }, aws_iam_role_policy: { role: name, policy: "{}" },
      aws_s3_bucket_public_access_block: { bucket: name }, google_storage_bucket_iam_member: { bucket: `b/${name}` },
    };
    const at = module(wish.cloud), state = join(at, "made.tfstate"), byName = new Map<string, Row>();
    for (const { type, name: called, index, provider_name, schema_version, values } of planned_values.root_module.resources) {
      const key = `${type}.${called}`, each = byName.get(key) ?? { mode: "managed", type, name: called, provider: `provider["${provider_name}"]`, instances: [] };
      each["instances"].push({ ...(index === undefined ? {} : { index_key: index }), schema_version, attributes: { ...values, id: /^aws_(iam|s3)/.test(type) ? name : key, ...refers[type] } });
      byName.set(key, each);
    }
    writeFileSync(state, JSON.stringify({ version: 4, terraform_version: "1.10.0", serial: 1, lineage: "stand-in", outputs: {}, resources: [...byName.values()] }));
    tofu(at, "plan", "-destroy", "-refresh=false", `-state=${state}`, "-out=removal");
    const removal = JSON.parse(tofu(at, "show", "-json", "removal")) as Plan;
    assert.equal(removal.resource_changes!.length, planned_values.root_module.resources.length);
    assert.deepEqual(wrongRemovals(removal, id, mark), []);
    const parent = removal.resource_changes!.find(({ type }) => type === (wish.cloud === "aws" ? "aws_route_table" : "google_storage_bucket"));
    if (!parent) continue;
    parent.change.before!["id"] = parent.change.before!["name"] = "another";
    assert.equal(wrongRemovals(removal, id, mark).filter((line) => /is part of no/.test(line)).length, wish.cloud === "aws" ? 1 : 2);
  }
});

test("the price is the servers', their disks' and their addresses'", () => {
  const near = (one: number, other: number): void => assert.ok(Math.abs(one - other) < 0.0005, `${one} is not ${other}`);
  near(perHour(layouts["one server on AWS"]!), 0.37484 + (60 * 0.08) / 730 + 0.005);
  near(perHour(layouts["one spot server on Google Cloud"]!), 0.116512 + 60 * 0.000136986 + 0.0025);
  near(perHour(layouts["two workers on AWS"]!), 2 * hourly("aws", "c8i.2xlarge", false, 60) + hourly("aws", "t3.medium", false, 60));
});

let count = 0;
/** The script that a server on AWS runs at its first start, from the module's text. */
const ending = (hours: number, systemctl: string): { status: number | null; log: string[]; timer: string } => {
  const base = join(scratch, `end-${++count}`), units = join(base, "units"), tools = join(base, "bin"), log = join(base, "log");
  for (const each of [units, tools]) mkdirSync(each, { recursive: true });
  writeFileSync(join(tools, "systemctl"), `#!/bin/bash\necho "$*" >>"${log}"\n${systemctl}\n`, { mode: 0o755 });
  const [, text] = /end = <<-T\n([\s\S]*?)\n {2}T\n/.exec(readFileSync(join(root, "cloud/aws/main.tf"), "utf8"))!;
  const script = text!.replace(/^ {4}/gm, "").replace("${var.hours * 3600}", String(hours * 3600)).replaceAll("/etc/systemd/system", units).replaceAll("/usr/bin/systemctl", join(tools, "systemctl"));
  const { status } = spawnSync("bash", ["-s"], { input: script, encoding: "utf8", env: { PATH: `${tools}:/usr/bin:/bin` } });
  return { status, log: readFileSync(log, "utf8").split("\n").filter(Boolean), timer: existsSync(join(units, "forkex-end.timer")) ? readFileSync(join(units, "forkex-end.timer"), "utf8") : "" };
};
test("the script that ends a server on AWS sets a timer for its hours from now, that systemd takes", () => {
  const before = Math.floor(Date.now() / 1000), { status, log, timer } = ending(2, ""), at = Number(/^OnCalendar=@(\d+)$/m.exec(timer)![1]);
  assert.equal(status, 0);
  assert.ok(at >= before + 7200 && at <= before + 7260, timer);
  assert.match(timer, /^Persistent=true$/m);
  assert.deepEqual(log, ["daemon-reload", "enable --now forkex-end.timer", "is-active --quiet forkex-end.timer"]);
  const analyzed = spawnSync("systemd-analyze", ["calendar", `@${at}`], { encoding: "utf8" });
  if (!analyzed.error) assert.match(analyzed.stdout, /Next elapse/);
});
test("a server on AWS that can't set its timer powers itself off at once, with nobody watching", () => {
  for (const call of ["daemon-reload", "enable --now*", "is-active*"]) assert.equal(ending(2, `case "$*" in ${call}) exit 1 ;; esac`).log.at(-1), "poweroff --force --force", call);
});

// The cluster file
const cluster = (list: object[], pool: object | null): string => {
  const at = module("cluster", `-plugin-dir=${join(given!, "mirror")}`);
  writeFileSync(join(at, "terraform.tfvars.json"), JSON.stringify({ release: "0.1.26", servers: list, pool }));
  tofu(at, "apply", "-auto-approve");
  return tofu(at, "output", "-raw", "file");
};
const settings = (toml: string): string[] => { let table = ""; return toml.split("\n").flatMap((line) => { if (line.startsWith("[")) table = line; return line && !line.startsWith("[") ? [`${table} ${line}`] : []; }).sort(); };
/** The address where scripts/deploy puts Forkex's image, from what the script itself makes of the file. It runs whole, with stand-ins for what it builds with and asks. */
const deploysAt = (toml: string): string => {
  const base = join(scratch, `deploy-${++count}`), copy = join(base, "forkex"), tools = join(base, "bin"), directory = join(base, "cluster"), file = join(directory, "cluster.toml");
  for (const each of [join(copy, "dist"), tools, directory]) mkdirSync(each, { recursive: true });
  for (const each of ["scripts", "src"]) cpSync(join(root, each), join(copy, each), { recursive: true });
  writeFileSync(join(copy, "dist/service.mjs"), "// built\n");
  writeFileSync(file, toml);
  const says = (path: string, body = ""): void => writeFileSync(path, `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  for (const each of ["npm", "crane"]) says(join(tools, each));
  for (const each of ["sudo", "node"]) says(join(tools, each), "exit 1");
  says(join(tools, "curl"), `case "$*" in */healthz) cat '${file}' ;; esac`);
  says(join(directory, "virtax-install"));
  const { status, stderr } = spawnSync("bash", [join(copy, "scripts/deploy"), directory], { encoding: "utf8", timeout: 60_000, env: { PATH: `${tools}:/usr/bin:/bin`, HOME: base, TMPDIR: base } });
  assert.equal(status, 0, stderr);
  const now = readFileSync(file, "utf8");
  assert.ok(now.startsWith(toml), "the rest of the file stays as it was made");
  return /^image = "(.+):5000\/forkex:[0-9a-f]{12}"$/m.exec(now.slice(toml.length))![1]!;
};
test("one server gets the cluster file that scripts/one-host writes", { skip }, () => {
  const toml = cluster([{ name: "worker-0", private: "10.10.0.20", second: "", card: "ens5" }], null);
  const own = /cat >cluster\.toml <<T\n([\s\S]*?)\nT\n/.exec(readFileSync(join(root, "scripts/one-host"), "utf8"))![1]!;
  const values: Record<string, string> = { version: "0.1.26", USER: "ubuntu", address: "10.10.0.20", card: "ens5", pool: "24GiB" };
  // There the card is said for every worker, and here for the only one.
  assert.deepEqual(settings(toml), settings(own.replace(/\$(\w+)/g, (_, name: string) => values[name]!)).map((line) => line.replace("[cluster.worker] outside", "[[worker]] outside")).sort());
  assert.equal(deploysAt(toml), "10.10.0.20");
});
test("with two workers each node has an address of its own, and the ingress node the second one", { skip }, () => {
  const pool = { store: "gcs", bucket: "pool", prefix: "cluster/data", size: "1TiB" };
  const toml = cluster([{ name: "control", private: "10.10.0.10", second: "10.10.0.11/32", card: "ens4" }, { name: "worker-0", private: "10.10.0.20", second: "", card: "ens4" }, { name: "worker-1", private: "10.10.0.21", second: "", card: "ens5" }], pool);
  for (const line of ['[[control]] at = "10.10.0.10"', '[[ingress]] at = "10.10.0.11"', '[[ingress]] addresses = ["10.10.0.10"]', '[[worker]] at = "10.10.0.21"', '[[worker]] outside = "ens5"', '[worker.storage.pools.data] bucket = "pool"', '[[cluster.ranges]] blocks = ["10.10.0.10/32"]']) assert.ok(settings(toml).includes(line), line);
  assert.equal(deploysAt(toml), "10.10.0.20");
  assert.doesNotMatch(toml, /key/);
});

// The command, with stand-ins for every program that reaches out. They share one small cloud, kept in a file: which
// servers there are, and whether the rest is there. HOLD names a call that waits until the test lets it go on.
const apiKey = "the-api-key-of-this-cluster", bin = join(scratch, "bin");
mkdirSync(bin);
const common = `#!/usr/bin/env node
const { appendFileSync, existsSync, readFileSync, writeFileSync, mkdirSync, rmSync } = require("node:fs"), { basename, dirname, join } = require("node:path"), { execFileSync } = require("node:child_process");
const { env } = process, args = process.argv.slice(2), line = args.join(" "), name = basename(process.argv[1]), at = (file) => join(env.STATE, file), full = name + " " + line;
appendFileSync(env.LOG, full + "\\n");
if (env.HOLD && new RegExp(env.HOLD).test(full) && !existsSync(at("release"))) { writeFileSync(at("holding"), ""); for (const until = Date.now() + 30_000; !existsSync(at("release")) && Date.now() < until;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20); }
const cloud = existsSync(at("cloud")) ? JSON.parse(readFileSync(at("cloud"), "utf8")) : { servers: [] }, keep = () => writeFileSync(at("cloud"), JSON.stringify(cloud));
// Which account the profile is just now, and which one this call acts as: the one of the credentials it was given, if any.
const now = existsSync(at("account")) ? readFileSync(at("account"), "utf8") : env.ACCOUNT ?? "one", given = env.AWS_ACCESS_KEY_ID ?? env.CLOUDSDK_AUTH_ACCESS_TOKEN ?? env.GOOGLE_OAUTH_ACCESS_TOKEN, acts = given ? given.replace("secret-of-", "") : now;
appendFileSync(at("who"), acts + ": " + full + "\\n");
// What a server's labels are by now, when it is asked about alone
const by = (each) => ({ ...each, label: env.RELABELLED ?? each.label, mark: env.REMARKED ?? each.mark });
// The labels of a thing, of which there may be none
const labels = ({ label, mark }) => ({ ...label && { "forkex-cloud": label }, ...mark && { "forkex-cloud-mark": mark } }), tags = (each) => Object.entries(labels(each)).map(([Key, Value]) => ({ Key, Value }));
const say = (what) => process.stdout.write((typeof what === "string" ? what : JSON.stringify(what)) + "\\n"), fail = (what) => { process.stderr.write(what + "\\n"); process.exit(1); };
// What is denied from the start, and what a test denies later
for (const denied of [env.DENIED, existsSync(at("denied")) && readFileSync(at("denied"), "utf8")]) if (denied && new RegExp(denied).test(full)) fail("AccessDenied");
if (env.TELLS && new RegExp(env.TELLS).test(full)) fail("it failed with " + JSON.stringify(Object.fromEntries(Object.entries(env).filter(([, value]) => value.startsWith("secret-of-")))));
`;
const tools: Record<string, string> = {
  tofu: `
if (line === "version") process.exit();
appendFileSync(at("tf"), Object.keys(env).filter((key) => /^(TF|TOFU)_/.test(key)).join(" ") + "\\n");
const cluster = basename(process.cwd()) === "cluster", id = basename(dirname(process.cwd())), folder = env.TF_WORKSPACE ? "terraform.tfstate.d/" + env.TF_WORKSPACE : ".", state = join(folder, "terraform.tfstate");
const { workers = 1, mark, project } = JSON.parse(existsSync("terraform.tfvars.json") ? readFileSync("terraform.tfvars.json", "utf8") : "{}");
if (cluster) { if (line === "output -raw file") say("[cluster]"); }
else if (line.startsWith("plan")) {
  const kind = line.includes("-destroy") ? "destroy" : "create", times = existsSync(at("times")) ? Number(readFileSync(at("times"), "utf8")) + 1 : 1;
  if (kind === "destroy") writeFileSync(at("times"), String(times));
  writeFileSync(at("plan"), readFileSync(at(kind === "destroy" && times > 1 && existsSync(at("destroy-again")) ? "destroy-again" : kind), "utf8").replaceAll("${id}", id).replaceAll("${mark}", mark));
  writeFileSync(at("kind"), kind);
} else if (line === "show -json plan") say(readFileSync(at("plan"), "utf8"));
else if (line === "apply plan" && readFileSync(at("kind"), "utf8") === "create") {
  const names = [...Array(workers).keys()].map((i) => "worker-" + i).concat(workers > 1 ? ["control"] : []);
  if (env.APPLY_FAILS === "first") fail("no room");
  const mine = names.map((each, i) => ({ id: "i-" + (i + 1), name: "forkex-cloud-" + id + "-" + each, label: id, mark, number: String(4000 + i), state: "running" }));
  cloud.servers = [...mine, ...cloud.servers]; writeFileSync(at("made"), JSON.stringify(mine.map((each) => each.id))); cloud.aws = [{ type: "vpc", id: "vpc-1", label: id, mark }, ...cloud.aws ?? []]; keep();
  mkdirSync(folder, { recursive: true });
  writeFileSync(state, JSON.stringify({ resources: [{ type: project ? "google_compute_instance" : "aws_instance", instances: mine.map((each) => ({ attributes: project ? { id: "projects/" + each.name, name: each.name, instance_id: each.number } : { id: each.id, tags: { Name: each.name } } })) }] }));
  if (env.APPLY_FAILS) fail("no room");
} else if (line === "apply plan") { if (env.REMOVAL_FAILS) fail("in use"); if (env.KEPT) { cloud.servers.forEach((each) => { each.state = "terminated"; }); keep(); process.exit(); } cloud.aws = (cloud.aws ?? []).filter((each) => each.mark !== mark || env.LINGER); for (const each of cloud.aws) if (each.mark === mark) each.gone = true; cloud.servers.filter((each) => each.label === id && each.mark === mark).forEach((each) => { each.state = env.AFTER ?? "terminated"; }); keep(); writeFileSync(state, JSON.stringify({ resources: [] })); }
else if (line === "output -json servers") { const written = JSON.parse(readFileSync(at("made"), "utf8")); say(cloud.servers.filter((each) => written.includes(each.id)).map((each, i) => { const short = each.name.slice(${"forkex-cloud-".length + id.length + 1}); return { name: short, public: "198.51.100." + (i + 4), private: short === "control" ? "10.10.0.10" : "10.10.0.2" + i, second: short === "control" ? "10.10.0.11/24" : "" }; })); }
else if (line === "output -json pool") { if (workers === 1) fail('Error: Output "pool" not found'); say({ store: "s3", bucket: "pool" }); }`,
  aws: `
const instance = (each) => ({ InstanceId: each.id, InstanceType: "c8i.2xlarge", State: { Name: each.state }, Tags: [{ Key: "Name", Value: each.name }, ...tags(each)] });
// What AWS says of a thing that is gone, by the question
const codes = { "describe-volumes": "InvalidVolume", "describe-vpcs": "InvalidVpcID", "describe-subnets": "InvalidSubnetID", "describe-internet-gateways": "InvalidInternetGatewayID", "describe-route-tables": "InvalidRouteTableID", "describe-security-groups": "InvalidGroup", "describe-key-pairs": "InvalidKeyPair", "describe-network-interfaces": "InvalidNetworkInterfaceID" };
const of = (type) => (cloud.aws ?? []).filter((each) => each.type === type), one = (type) => tags(of(type).find((each) => args.includes(each.id)));
if (line.includes("export-credentials")) say({ Version: 1, AccessKeyId: "secret-of-" + now, SecretAccessKey: "secret-of-" + now, SessionToken: "secret-of-" + now });
else if (line.includes("get-caller-identity")) say({ Account: acts });
else if (line.includes("get-service-quota")) say({ Quota: { Value: 32 } });
else if (line.includes("terminate-instances")) {
  if (env.TERMINATE_FAILS || acts !== "one") fail("not authorized");
  const mine = cloud.servers.filter((each) => args.includes(each.id)); mine.forEach((each) => { each.state = "shutting-down"; }); keep();
  say({ TerminatingInstances: mine.map((each) => ({ InstanceId: each.id, CurrentState: { Name: each.state } })) });
} else if (line.includes("--instance-ids")) {
  const asked = existsSync(at("asked")) ? Number(readFileSync(at("asked"), "utf8")) + 1 : 1; writeFileSync(at("asked"), String(asked));
  if (env.LATE && asked < 3) fail("An error occurred (InvalidInstanceID.NotFound)");
  say({ Reservations: [{ Instances: cloud.servers.filter((each) => args.includes(each.id)).map((each) => instance(by(each))) }] });
} else if (/tag(:forkex-cloud|-key),/.test(line)) { if (env.LISTING_FAILS) fail("denied"); say({ Reservations: [{ Instances: env.LATE ? [] : cloud.servers.filter((each) => line.includes("tag-key") ? tags(each).length > 0 : line.includes("Values=" + each.label)).map(instance) }] }); }
else if (line.includes("describe-instances")) say({ Reservations: [] });
else if (line.includes("describe-instance-types ")) say({ InstanceTypes: [{ ProcessorInfo: { SupportedFeatures: ["nested-virtualization"] } }] });
else if (line.includes("describe-instance-type-offerings")) say({ InstanceTypeOfferings: [{ Location: "us-east-1b" }, { Location: "us-east-1a" }] });
else if (line.includes("get-parameters")) say({ Parameters: [{ Value: "ami-0123456789abcdef0" }] });
else if (args[1] in codes) { if (!(cloud.aws ?? []).some((each) => args.includes(each.id) && !each.gone)) fail("An error occurred (" + codes[args[1]] + ".NotFound) when calling the operation: it does not exist"); say({}); }
else if (line.includes("describe-tags")) {
  // Each filter names what it lets through, and all of them have to.
  const filters = args.filter((each) => each.startsWith("Name=")).map((each) => /^Name=(\\w+),Values=(.*)$/.exec(each).slice(1));
  const rows = [...cloud.servers.map((each) => ({ ...each, type: "instance" })), ...(cloud.aws ?? []).filter((each) => !/role|profile|bucket/.test(each.type))].flatMap((each) => tags(each).map((tag) => ({ ResourceId: each.id, ResourceType: each.type, ...tag })));
  say({ Tags: rows.filter((row) => filters.every(([by, values]) => values.split(",").includes(by === "key" ? row.Key : row.Value))) });
} else if (line.includes("list-roles")) say({ Roles: of("role").map((each) => ({ RoleName: each.id })) });
else if (line.includes("get-account-authorization-details")) say({ RoleDetailList: of("role").map((each) => ({ RoleName: each.id, Tags: tags(each) })) });
else if (line.includes("list-instance-profiles")) say({ InstanceProfiles: of("profile").map((each) => ({ InstanceProfileName: each.id })) });
else if (line.includes("get-role ")) { if (!of("role").some((each) => args.includes(each.id) && !each.gone)) fail("An error occurred (NoSuchEntity) when calling the GetRole operation"); say({ Role: {} }); }
else if (line.includes("list-instance-profile-tags")) { if (!of("profile").some((each) => args.includes(each.id) && !each.gone)) fail("An error occurred (NoSuchEntity) when calling the ListInstanceProfileTags operation"); say({ Tags: one("profile") }); }
else if (line.includes("list-buckets")) say({ Buckets: of("bucket").map((each) => ({ Name: each.id })) });
else if (line.includes("get-bucket-tagging")) { if (!of("bucket").some((each) => args.includes(each.id) && !each.gone)) fail("An error occurred (NoSuchBucket) when calling the GetBucketTagging operation"); if (one("bucket").length === 0) fail("An error occurred (NoSuchTagSet) when calling the GetBucketTagging operation"); say({ TagSet: one("bucket") }); }`,
  gcloud: `
const machine = (each) => ({ name: each.name, id: each.number, zone: "https://compute/zones/us-central1-a", machineType: "https://compute/machineTypes/n2-standard-4", labels: labels(each), status: "RUNNING", creationTimestamp: new Date().toISOString(), scheduling: { provisioningModel: "SPOT", ...env.ENDLESS ? {} : { instanceTerminationAction: "DELETE", maxRunDuration: { seconds: "7200" } } } });
if (line.includes("get project")) say("stand-in");
else if (line.includes("print-access-token")) say("secret-of-" + now);
else if (line.includes("services list")) say(["compute", "iam", "storage"].map((each) => ({ config: { name: each + ".googleapis.com" } })));
else if (line.includes("project-info describe")) { if (env.PROJECT_GONE || acts !== "one") fail("the project was not found"); say({ name: "stand-in" }); }
else if (line.includes("instances delete")) { cloud.servers = cloud.servers.filter((each) => !args.includes(each.name)); keep(); say([]); }
else if (line.includes("instances describe")) { const each = cloud.servers.find((each) => args.includes(each.name) && each.state === "running"); if (!each) fail("Could not fetch resource:\\n - The resource 'projects/stand-in/zones/z/instances/" + args[3] + "' was not found"); say(machine(by(each))); }
else if (line.includes("instances list")) say(cloud.servers.filter((each) => each.state === "running").map(machine));
else { const kind = Object.keys(cloud.things ?? {}).find((each) => line.startsWith(each)); say(kind ? cloud.things[kind] : []); }`,
  ssh: `
if (line === "-V") process.exit();
const host = args.at(-2), command = args.at(-1);
if (command.includes("forkex-end.timer")) say(env.ENDLESS === host ? "none" : String(Math.floor(Date.now() / 1000) + 7200));
else if (command.includes("sudo bash")) { readFileSync(0); say("ens5"); }
else if (command.includes("cat virtax-one")) say("${apiKey}");
else if (command.includes("cloud/install")) { if (env.INSTALL_FAILS) process.exit(1); }
else if (/tar -xf|cat >/.test(command)) readFileSync(0);`,
  git: `
if (line.includes("rev-parse")) { const now = existsSync(at("moved")) ? "b".repeat(40) : "a".repeat(40); say(line.includes("--short") ? now.slice(0, 7) : now); }
else if (line.includes("archive")) execFileSync("tar", ["-cf", args[args.indexOf("-o") + 1], "-C", ${JSON.stringify(root)}, "cloud", "scripts"]);`,
  "ssh-agent": `
process.exit(require("node:child_process").spawnSync(args[0], args.slice(1), { stdio: "inherit" }).status);`,
  "ssh-add": "",
};
for (const [name, body] of Object.entries(tools)) writeFileSync(join(bin, name), common + body, { mode: 0o755 });

interface Said { status: number | null; said: string; log: string[] }
interface Box { home: string; state: string; run: (args: string[], over?: Record<string, string>) => Said; start: (args: string[], over?: Record<string, string>) => { child: ChildProcess; held: () => Promise<void>; release: () => void; ended: Promise<Said> } }
function box(wish = layouts["one server on AWS"]!, path = bin): Box {
  const base = join(scratch, `run-${++count}`), home = join(base, "home"), state = join(base, "state"), target = `${process.platform}_${process.arch === "x64" ? "amd64" : process.arch}`, mirror = join(home, "mirror/registry.opentofu.org/boxd-sh/virtaxinstall");
  for (const each of [state, mirror]) mkdirSync(each, { recursive: true });
  writeFileSync(join(mirror, `terraform-provider-virtaxinstall_0.1.21_${target}.zip`), "");
  answers(state, "create", byHand(wish));
  answers(state, "destroy", { resource_changes: [gone("aws_vpc", "cluster", { tags_all })] });
  let calls = 0;
  const prepared = (over: Record<string, string>): { log: string; options: { env: Record<string, string | undefined> } } => {
    const log = join(base, `log-${++calls}`);
    writeFileSync(log, "");
    return { log, options: { env: { ...clean, PATH: `${path}:${bin}:${process.env["PATH"]}`, FORKEX_CLOUD_HOME: home, FORKEX_CLOUD_CALLER: "203.0.113.7", FORKEX_CLOUD_WAIT: "1", AWS_PROFILE: "stand-in", STATE: state, LOG: log, ...over } } };
  };
  const lines = (log: string): string[] => readFileSync(log, "utf8").split("\n").filter(Boolean), program = join(root, "cloud/main.ts");
  return { home, state, run: (args, over = {}) => {
    const { log, options } = prepared(over), { status, stdout, stderr } = spawnSync(process.execPath, [program, ...args], { ...options, encoding: "utf8", input: "", timeout: 120_000 });
    return { status, said: stdout + stderr, log: lines(log) };
  }, start: (args, over = {}) => {
    for (const each of ["holding", "release"]) rmSync(join(state, each), { force: true });
    const { log, options } = prepared(over), child = spawn(process.execPath, [program, ...args], { ...options, stdio: ["ignore", "pipe", "pipe"] });
    let said = "", over_ = false;
    for (const each of [child.stdout, child.stderr]) each.on("data", (text) => { said += text; });
    const ended = new Promise<Said>((resolve) => child.on("exit", (status) => { over_ = true; setTimeout(() => resolve({ status, said, log: lines(log) }), 50); }));
    return { child, ended, release: () => writeFileSync(join(state, "release"), ""), held: async () => {
      for (const until = Date.now() + 20_000; !existsSync(join(state, "holding"));) { assert.ok(!over_ && Date.now() < until, `it never got there: ${said}`); await sleep(20); }
    } };
  } };
}
const gone = (type: string, name: string, before: Record<string, unknown>): Change => ({ type, address: `${type}.${name}`, change: { actions: ["delete"], before } });
/** The stand-in for OpenTofu puts the id that `up` drew in place of the one here. */
const answers = (state: string, name: string, plan: Plan): void => writeFileSync(join(state, name), JSON.stringify(plan));
const ids = (home: string): string[] => readdirSync(home).filter((name) => /^[0-9a-f]{8}$/.test(name));
const made = (over: Record<string, string> = {}) => { const each = box(); return { ...each, up: each.run(["up", "aws", "--yes"], over) }; };
const mode = (path: string): string => (statSync(path).mode & 0o777).toString(8);
const inOrder = (log: string[], steps: string[]): void => assert.deepEqual(steps.map((step) => log.findIndex((line) => line.includes(step))).map((at, i, all) => at >= 0 && (i === 0 || at > all[i - 1]!)), steps.map(() => true), log.join("\n"));

test("up says the price and what isn't tested, makes it, installs it, and keeps its secrets to itself", () => {
  const { home, up } = made(), [drawn] = ids(home);
  assert.equal(up.status, 0, up.said);
  assert.ok(drawn);
  for (const line of [/Price: \$0\.386 an hour, \$0\.773 for 2 hours, as listed on \d{4}-\d\d-\d\d/, /Virtax does not list this kind of server as supported/, /end by itself 2 hours after its start/, /automatic updates are held off/i, /answer 203\.0\.113\.7 only/, /ends by itself at about/, new RegExp(`forkex-cloud down ${drawn}`)]) assert.match(up.said, line);
  assert.doesNotMatch(up.said, new RegExp(`${apiKey}|PRIVATE KEY`));
  const at = join(home, drawn);
  assert.deepEqual([home, at].map(mode), ["700", "700"]);
  assert.deepEqual(["key", "api-key", "kept.json", "servers/terraform.tfvars.json", "ssh"].map((name) => mode(join(at, name))), Array(5).fill("600"));
  inOrder(up.log, ["tofu plan", "tofu show", "tofu apply plan", "forkex-end.timer", "sudo bash", "tofu apply -auto-approve", "cat >virtax-one/cluster.toml", "tar -xf", "cloud/install 10.10.0.20", "cat virtax-one/.virtax-state/api-key"]);
});
test("with two workers up checks every server's end first, and installs from the first with a key that stays here", () => {
  const { run } = box(layouts["two workers on AWS"]!), { status, said, log } = run(["up", "aws", "--workers", "2", "--yes"]);
  assert.equal(status, 0, said);
  const ends = log.filter((line) => line.includes("forkex-end.timer"));
  assert.deepEqual(["worker-0", "worker-1", "control"].map((name) => ends.some((line) => line.includes(` ${name} `))), [true, true, true]);
  assert.ok(log.findLastIndex((line) => line.includes("forkex-end.timer")) < log.findIndex((line) => line.includes("sudo bash")));
  assert.ok(log.some((line) => /^ssh -A .* worker-0 .*cloud\/install 10\.10\.0\.10 worker-1=ubuntu@10\.10\.0\.21 ubuntu@10\.10\.0\.10$/.test(line)), log.join("\n"));
  assert.ok(log.some((line) => line.includes("sudo bash -s -- aws control 10.10.0.11/24")));
});
test("on Google Cloud up asks Google for each server's end, and removes one that has none", () => {
  const good = box(layouts["one spot server on Google Cloud"]!), { status, said } = good.run(["up", "gcp", "--yes"]);
  assert.equal(status, 0, said);
  assert.match(said, /ends by itself at about/);
  assert.equal(good.run(["down", "--yes"]).status, 0);
  const bad = box(layouts["one spot server on Google Cloud"]!), without = bad.run(["up", "gcp", "--yes"], { ENDLESS: "1" });
  assert.equal(without.status, 1);
  assert.match(without.said, /worker-0 had no end that could be confirmed, so it was removed/);
  assert.ok(without.log.some((line) => /compute instances delete forkex-cloud-[0-9a-f]{8}-worker-0/.test(line)));
});
test("up makes nothing without an answer, and says so", () => {
  const { home, run } = box(), { status, said, log } = run(["up", "aws"]);
  assert.equal(status, 1);
  assert.match(said, /Price: [\s\S]*nobody can answer the question here/);
  assert.deepEqual([ids(home), log.filter((line) => /apply|^ssh .*worker/.test(line))], [[], []]);
});
test("up refuses a plan that is not what was said, before anything is made", () => {
  const { home, state, run } = box(), plan = byHand(layouts["one server on AWS"]!);
  first(plan, "aws_security_group")["ingress"][0].cidr_blocks = ["0.0.0.0/0"];
  answers(state, "create", plan);
  const { status, said, log } = run(["up", "aws", "--yes"]);
  assert.equal(status, 1);
  assert.match(said, /the plan is not what was said:[\s\S]*from 0\.0\.0\.0\/0[\s\S]*Nothing was made\./);
  assert.deepEqual([ids(home), log.filter((line) => line.includes("apply"))], [[], []]);
});
test("--metal stops at the account's limit of vCPUs, before the question", () => {
  const { home, run } = box(), { status, said, log } = run(["up", "aws", "--metal", "--yes"]);
  assert.equal(status, 1);
  assert.match(said, /needs 48 vCPUs\. The account may run 32 in us-east-1, and 0 are in use/);
  assert.deepEqual([ids(home), log.filter((line) => /plan|apply/.test(line))], [[], []]);
});
test("up refuses to keep keys inside a git repository", () => assert.match(box().run(["up", "aws", "--yes"], { FORKEX_CLOUD_HOME: join(root, "cloud/keys") }).said, /inside the git repository .* keys don't belong there/));
test("up follows links before it says that keys are outside a git repository", () => {
  const base = join(scratch, `links-${++count}`), inside = join(base, "repository/inside");
  for (const each of [inside, join(base, "repository/.git")]) mkdirSync(each, { recursive: true });
  symlinkSync(inside, join(base, "link"));
  for (const FORKEX_CLOUD_HOME of [join(base, "link"), join(base, "link/not/there/yet")]) {
    const { status, said, log } = box().run(["up", "aws", "--yes"], { FORKEX_CLOUD_HOME });
    assert.equal(status, 1);
    assert.match(said, /inside the git repository .*repository, and keys don't belong there/);
    assert.deepEqual([readdirSync(inside), log], [[], []]);
  }
});
test("up promises no end on AWS for a server whose first start never runs its script", () => {
  const { run } = box(), limit = /On AWS the server's own first start sets that\. If it never runs, the server goes on, and costs money, until `up` or `down` removes it\./;
  assert.match(run(["up", "aws"]).said, limit);
  assert.doesNotMatch(run(["price", "gcp"]).said, limit);
  assert.match(readFileSync(join(root, "cloud/README.md"), "utf8"), /\*\*On AWS, a server whose first start never runs that script has no end, and costs money until `up` or `down` removes it\.\*\*/);
});
test("what makes no sense is refused in words", () => {
  const { run } = box();
  for (const [args, said] of [[["up", "azure"], /which cloud/], [["price", "aws", "--hours", "0"], /--hours takes a whole number from 1 to 12/], [["price", "aws", "--hours", "100"], /from 1 to 12/], [["price", "aws", "--workers", "1.5"], /--workers takes/], [["price", "gcp", "--metal"], /--metal is for AWS/], [["price", "aws", "--on-demand"], /--on-demand is for Google Cloud/], [["destroy"], /isn't one of/], [["up", "aws", "--region", "x"], /--region/]] as [string[], RegExp][]) {
    const { status, said: heard } = run(args);
    assert.equal(status, 1, args.join(" "));
    assert.match(heard, said);
    assert.doesNotMatch(heard, /\n\s+at /);
  }
});
test("an empty or blank value is never taken for one that wasn't given, and nothing is asked or removed for it", () => {
  const { home, state, run } = made(), refused = (args: string[], said: RegExp, over: Record<string, string> = {}): void => {
    const { status, said: heard, log } = run(args, over);
    assert.equal(status, 1, `${JSON.stringify([args, over])}: ${heard}`);
    assert.match(heard, said);
    assert.doesNotMatch(heard, /\n\s+at /);
    assert.deepEqual([log, running(state), ids(home).length], [[], ["i-1"], 1], JSON.stringify([args, over]));
  };
  for (const wanted of ["", " ", "\n", "latest", "*", ids(home)[0]!.slice(0, 7), `${ids(home)[0]} `]) for (const more of [["--yes"], []]) refused(["down", wanted, ...more], /isn't an id/);
  refused(["down", "00000000", "--yes"], /00000000 isn't one of those/);
  refused(["down", ids(home)[0]!, "", "--yes"], /"" means nothing here/);
  for (const more of ["", ids(home)[0]!]) refused(["status", more], /means nothing here/);
  refused([""], /"" isn't one of price, up, status and down/);
  for (const command of ["price", "up"]) {
    for (const cloud of ["", " "]) refused([command, cloud], /which cloud/);
    for (const option of ["workers", "hours"]) for (const value of ["", " "]) refused([command, "aws", `--${option}`, value], new RegExp(`--${option} takes a whole number`));
  }
  for (const value of ["", " "]) {
    for (const args of [["down", "--yes"], ["status"], ["up", "aws", "--yes"]]) refused(args, /FORKEX_CLOUD_HOME is set, and empty/, { FORKEX_CLOUD_HOME: value });
    for (const name of ["FORKEX_CLOUD_CALLER", "FORKEX_CLOUD_ZONE", "VIRTAX_VERSION", "AWS_PROFILE"]) refused(["up", "aws", "--yes"], new RegExp(`${name} is set, and empty`), { [name]: value });
  }
  // What isn't there still chooses by itself, and nothing set for `up` stands in the way of a removal.
  assert.equal(run(["down", "--yes"], { VIRTAX_VERSION: "", FORKEX_CLOUD_ZONE: "", FORKEX_CLOUD_CALLER: "" }).status, 0);
  assert.deepEqual(ids(home), []);
});
test("each command takes its own options and each once, and refuses every other before anything is asked", () => {
  const { home, state, run } = made(), drawn = ids(home)[0]!;
  for (const [args, said] of [
    // As "$ID" would be with one of these in it
    ...["--hours=", "--hours=2", "--workers=", "--workers=1", "--metal", "--on-demand"].map((each) => [["down", each, "--yes"], new RegExp(`${each.split("=")[0]} means nothing to down`)]),
    [["down", drawn, "--metal", "--yes"], /--metal means nothing to down/],
    [["down", "--yes", "--yes"], /--yes is there twice/], [["down", "--yes", "--"], /"--" means nothing here/], [["down", "--", "--yes"], /"--" means nothing here/],
    ...["--yes", "--hours=2", "--metal"].map((each) => [["status", each], new RegExp(`${each.split("=")[0]} means nothing to status`)]),
    [["price", "aws", "--yes"], /--yes means nothing to price/], [["up", "aws", "--hours", "2", "--hours", "3", "--yes"], /--hours is there twice/],
  ] as [string[], RegExp][]) {
    const { status, said: heard, log } = run(args);
    assert.equal(status, 1, `${args.join(" ")}: ${heard}`);
    assert.match(heard, said);
    assert.deepEqual([log, running(state), ids(home)], [[], ["i-1"], [drawn]], args.join(" "));
  }
  for (const args of [["price", "aws", "--workers", "2", "--hours", "3"], ["price", "aws", "--metal"], ["price", "gcp", "--on-demand"], ["status"], ["--help"], ["down", "--help"], ["down", drawn, "--yes"]]) assert.equal(run(args).status, 0, args.join(" "));
});

// What a failure leaves
test("a failed installation says what runs, what it costs, when it ends and how to remove it", () => {
  const { home, up } = made({ INSTALL_FAILS: "1" }), [drawn] = ids(home);
  assert.equal(up.status, 1);
  assert.match(up.said, new RegExp(`server i-1[\\s\\S]*\\$0\\.386 an hour[\\s\\S]*ends by itself at about[\\s\\S]*forkex-cloud down ${drawn}`));
  assert.equal(up.log.some((line) => line.includes("terminate-instances")), false);
});
test("a server on AWS without a working end is removed at once, and nothing says that it ends by itself", () => {
  for (const over of [{ ENDLESS: "worker-0" }, { APPLY_FAILS: "1" }] as Record<string, string>[]) {
    const { home, up } = made(over), promised = up.said.slice(up.said.indexOf("Making it"));
    assert.equal(up.status, 1);
    assert.ok(up.log.some((line) => /terminate-instances --instance-ids i-1\b/.test(line)), up.said);
    assert.match(promised, /worker-0 had no end that could be confirmed, so it was removed/);
    assert.doesNotMatch(promised, /ends? by (itself|themselves)/);
    assert.equal(up.log.some((line) => line.includes("sudo bash")), false);
    assert.equal(ids(home).length, 1);
  }
});
test("a server on AWS without an end that can't be removed is named as one that goes on costing money", () => {
  const { up } = made({ ENDLESS: "worker-0", TERMINATE_FAILS: "1" }), promised = up.said.slice(up.said.indexOf("Making it"));
  assert.match(promised, /worker-0 \(i-1\) was not removed, and its end could not be confirmed:[\s\S]*not authorized[\s\S]*If it has none, it costs \$0\.386 an hour until you remove it/);
  assert.doesNotMatch(promised, /ends? by (itself|themselves)|so it was removed/);
});
test("of two servers only the one without an end is removed", () => {
  const { run } = box(layouts["two workers on AWS"]!), { status, log } = run(["up", "aws", "--workers", "2", "--yes"], { ENDLESS: "worker-1" });
  assert.equal(status, 1);
  assert.deepEqual(log.filter((line) => line.includes("terminate-instances")).map((line) => /--instance-ids (.*?) --/.exec(line)![1]), ["i-2"]);
});

interface Labelled { id: string; label?: string; mark?: string }
interface Small { servers: (Labelled & { name: string; state: string; number?: string })[]; aws?: (Labelled & { type: string; gone?: boolean })[]; things?: Record<string, object[]> }
const cloudOf = (state: string): Small => existsSync(join(state, "cloud")) ? JSON.parse(readFileSync(join(state, "cloud"), "utf8")) : { servers: [] };
const change = (state: string, over: (cloud: Small) => void): void => { const cloud = cloudOf(state); over(cloud); writeFileSync(join(state, "cloud"), JSON.stringify(cloud)); };
const markOf = (home: string): string => JSON.parse(readFileSync(join(home, ids(home)[0]!, "kept.json"), "utf8")).mark;
const running = (state: string): string[] => cloudOf(state).servers.filter((each) => each.state === "running").map((each) => each.id);
test("after a failure up removes no server of another deployment, whatever its name", async () => {
  for (const cloud of ["aws", "gcp"] as const) for (const APPLY_FAILS of ["first", "1"]) {
    const { home, state, start } = box(layouts[cloud === "aws" ? "one server on AWS" : "one spot server on Google Cloud"]!), up = start(["up", cloud, "--yes"], { HOLD: "^tofu apply plan", APPLY_FAILS });
    await up.held();
    // The very name that this one's worker would have, and another that begins with it. Google gives a name only once.
    for (const more of cloud === "gcp" && APPLY_FAILS === "1" ? ["-old"] : ["", "-old"]) change(state, ({ servers }) => servers.push({ id: `i-theirs${more}`, name: `forkex-cloud-${ids(home)[0]}-worker-0${more}`, label: "another", state: "running" }));
    up.release();
    const { status, said, log } = await up.ended;
    assert.equal(status, 1);
    assert.match(said, /no room/);
    assert.deepEqual(running(state).sort(), cloud === "gcp" && APPLY_FAILS === "1" ? ["i-theirs-old"] : ["i-theirs", "i-theirs-old"], said);
    if (APPLY_FAILS === "first") assert.equal(log.some((line) => /terminate-instances|instances delete/.test(line)), false);
    assert.doesNotMatch(said, /server (i-theirs|forkex-cloud-\w+-worker-0-old)/);
  }
});
test("after a failure up reads each server's label right before it removes it", () => {
  for (const cloud of ["aws", "gcp"] as const) for (const over of [{ RELABELLED: "another" }, { REMARKED: "another" }] as Record<string, string>[]) {
    const { state, run } = box(layouts[cloud === "aws" ? "one server on AWS" : "one spot server on Google Cloud"]!), { status, said, log } = run(["up", cloud, "--yes"], { APPLY_FAILS: "1", ...over });
    assert.equal(status, 1);
    assert.match(said, /worker-0 \(.*\) has no end that could be confirmed, and was not removed, as it doesn't carry both labels of this deployment now\. If it has none, it costs \$0\.\d+ an hour until you remove it/);
    assert.equal(log.some((line) => /terminate-instances|instances delete/.test(line)), false);
    assert.deepEqual(running(state), ["i-1"]);
  }
});
test("a server that AWS doesn't list yet is asked for again, and removed once its label shows", () => {
  const { state, run } = box(), { status, said, log } = run(["up", "aws", "--yes"], { APPLY_FAILS: "1", LATE: "1" });
  assert.equal(status, 1);
  assert.match(said, /worker-0 had no end that could be confirmed, so it was removed/);
  assert.equal(log.filter((line) => line.includes("--instance-ids i-1") && line.includes("describe-instances")).length, 4); // and once more for what is left
  assert.deepEqual(running(state), []);
});

const pairs = [["aws", ["up", "aws", "--workers", "2", "--yes"], "two workers on AWS"], ["gcp", ["up", "gcp", "--workers", "2", "--hours", "3", "--yes"], "two workers on Google Cloud"]] as const;
test("after a failure each server is asked about and removed on its own, whatever happens with another", async () => {
  for (const [cloud, args, layout] of pairs) {
    const { home, state, start } = box(layouts[layout]!), up = start([...args], { APPLY_FAILS: "1", HOLD: "^tofu apply plan" });
    await up.held();
    const names = cloud === "aws" ? ["i-1", "i-2", "i-3"] : ["worker-0", "worker-1", "control"].map((each) => `forkex-cloud-${ids(home)[0]}-${each}`);
    writeFileSync(join(state, "denied"), cloud === "aws" ? "describe-instances --instance-ids i-2" : "instances describe forkex-cloud-\\w+-worker-1");
    up.release();
    const { status, said, log } = await up.ended;
    assert.equal(status, 1);
    assert.deepEqual(running(state), ["i-2"], said);
    assert.deepEqual(names.map((each) => removes(log).filter((line) => line.includes(` ${each} `)).length), [1, 0, 1]);
    for (const each of ["worker-0", "control"]) assert.match(said, new RegExp(`^${each} had no end that could be confirmed, so it was removed\\.$`, "m"));
    assert.match(said, new RegExp(`^worker-1 \\(${names[1]}\\) was not removed, and its end could not be confirmed: [\\s\\S]*?AccessDenied\\nIf it has none, it costs \\$0\\.\\d+ an hour until you remove it\\.$`, "m"));
    assert.doesNotMatch(said, /without an end/); // Google has set one, and nobody could ask for it
  }
});
test("after a failure a server that changed hands stays, and the others go all the same", async () => {
  for (const [cloud, args, layout] of pairs) {
    const { state, start } = box(layouts[layout]!), up = start([...args], { APPLY_FAILS: "1", HOLD: cloud === "aws" ? "terminate-instances --instance-ids i-1" : "instances delete .*worker-0" });
    await up.held();
    // By now all three were ours when they were listed.
    change(state, ({ servers }) => { servers[1]!.mark = "another"; });
    up.release();
    const { said } = await up.ended;
    assert.deepEqual(running(state), ["i-2"], said);
    assert.match(said, /worker-1 \(.*\) has no end that could be confirmed, and was not removed, as it doesn't carry both labels of this deployment now\. If it has none, it costs \$0\.\d+ an hour/);
  }
});
test("after a failure a list that isn't answered keeps no server from being removed that OpenTofu wrote down", async () => {
  for (const [cloud, args, layout] of pairs) {
    const { state, start } = box(layouts[layout]!), up = start([...args], { APPLY_FAILS: "1", HOLD: "^tofu apply plan" });
    await up.held();
    writeFileSync(join(state, "denied"), cloud === "aws" ? "describe-instances --filters" : "instances list");
    up.release();
    const { said } = await up.ended;
    assert.deepEqual(running(state), [], said);
    assert.match(said, /Which servers run can't all be told, and they cost money while they do: [\s\S]*AccessDenied/);
  }
});

const DRAW = 'import crypto from "node:crypto";\nimport { syncBuiltinESMExports } from "node:module";\nconst draws = process.env.DRAWS.split(","), real = crypto.randomBytes;\ncrypto.randomBytes = (size, ...rest) => size === 4 && draws.length > 0 ? Buffer.from(draws.shift(), "hex") : real(size, ...rest);\nsyncBuiltinESMExports();\n';
/** Chance, made to draw these ids. Everything else stays random. */
const drawing = (state: string, ...draws: string[]): Record<string, string> => {
  writeFileSync(join(state, "draws.mjs"), DRAW);
  return { DRAWS: draws.join(), NODE_OPTIONS: `--import=${pathToFileURL(join(state, "draws.mjs"))}` };
};
const both = [["aws", "one server on AWS"], ["gcp", "one spot server on Google Cloud"]] as const;
const removes = (log: string[]): string[] => log.filter((line) => /terminate-instances|instances delete/.test(line));
test("a failed up removes no server of a deployment that drew the same id on another computer", async () => {
  for (const [cloud, layout] of both) for (const APPLY_FAILS of ["first", "1"]) {
    const { state, start } = box(layouts[layout]!), up = start(["up", cloud, "--yes"], { HOLD: "^tofu apply plan", APPLY_FAILS, ...drawing(state, "00000001") });
    await up.held();
    // Made by the other one while this one starts to make its own. The last has the id alone. Google gives a name only once.
    const theirs = [["i-theirs", cloud === "aws" ? "worker-0" : "worker-7", "f".repeat(32)], ["i-unmarked", "worker-8", undefined]] as const;
    change(state, ({ servers }) => servers.push(...theirs.map(([server, called, sign]) => ({ id: server, name: `forkex-cloud-00000001-${called}`, label: "00000001", ...(sign ? { mark: sign } : {}), state: "running" }))));
    up.release();
    const { status, said, log } = await up.ended;
    assert.equal(status, 1);
    assert.deepEqual(running(state).sort(), ["i-theirs", "i-unmarked"], said);
    assert.equal(removes(log).length, APPLY_FAILS === "first" ? 0 : 1);
    const [marked, unmarked] = cloud === "aws" ? ["i-theirs", "i-unmarked"] : ["forkex-cloud-00000001-worker-7", "forkex-cloud-00000001-worker-8"];
    assert.match(said, new RegExp(`server ${marked} \\(.*\\): another \`up\` that drew the same id made it, so it is left alone\\. It costs \\$0\\.\\d+ an hour`));
    assert.match(said, new RegExp(`server ${unmarked} \\(.*\\): it doesn't carry both labels of this deployment, so it is left alone\\. It costs \\$0\\.\\d+ an hour`));
  }
});
test("every up has a mark of its own, of 128 bits, on all that it makes and in what it keeps", () => {
  const seen = [1, 2].map(() => { const { home, state, run } = box(); assert.equal(run(["up", "aws", "--yes"], drawing(state, "00000001")).status, 0); assert.match(markOf(home), /^[0-9a-f]{32}$/); assert.equal(cloudOf(state).servers[0]!.mark, markOf(home)); return markOf(home); });
  assert.notEqual(seen[0], seen[1]);
});
test("up makes nothing under an id that the account already knows", () => {
  for (const [cloud, layout, things] of [
    ["aws", "one server on AWS", { servers: [], aws: [{ type: "vpc", id: "vpc-theirs", label: "00000001", mark: "f".repeat(32) }] }], ["aws", "one server on AWS", { servers: [], aws: [{ type: "bucket", id: "theirs", label: "00000001" }] }],
    ["gcp", "one spot server on Google Cloud", { servers: [], things: { "compute networks list": [{ name: "forkex-cloud-00000001", description: `forkex-cloud-mark=${"f".repeat(32)}` }] } }],
  ] as [string, string, Small][]) {
    const { home, state, run } = box(layouts[layout]!);
    change(state, (all) => Object.assign(all, things));
    const { status, said, log } = run(["up", cloud, "--yes"], drawing(state, "00000001"));
    assert.equal(status, 1);
    assert.match(said, /already holds things with the id 00000001, which this `up` didn't make:[\s\S]*(vpc-theirs|bucket theirs|network forkex-cloud-00000001)[\s\S]*Nothing was made\./);
    assert.deepEqual([ids(home), log.filter((line) => line.startsWith("tofu apply"))], [[], []]);
  }
});
test("up makes nothing when it can't be told whether the id is free", () => {
  const { home, run } = box(), { status, said, log } = run(["up", "aws", "--yes"], { DENIED: "describe-tags" });
  assert.equal(status, 1);
  assert.match(said, /AccessDenied[\s\S]*Nothing was made\./);
  assert.deepEqual([ids(home), log.filter((line) => line.startsWith("tofu apply"))], [[], []]);
});
test("a server that was made and lost its labels is named with what it costs, after a failed up and by down, and left alone", async () => {
  for (const [cloud, layout] of both) for (const labels of [{}, { label: "another", mark: "another" }] as { label?: string; mark?: string }[]) {
    const { home, state, run, start } = box(layouts[layout]!), up = start(["up", cloud, "--yes"], { ENDLESS: "worker-0", HOLD: "^tofu output -json servers" });
    await up.held();
    // What `tofu output` answers comes from its state, which knows the server by its number
    change(state, ({ servers }) => { const { label: _, mark: __, ...rest } = servers[0]!; servers[0] = { ...rest, ...labels }; });
    up.release();
    const failed = await up.ended, server = cloud === "aws" ? "i-1" : `forkex-cloud-${ids(home)[0]}-worker-0`;
    const told = new RegExp(`server ${server} \\(.*\\): it doesn't carry both labels of this deployment, so it is left alone\\. It costs \\$0\\.\\d+ an hour until you remove it`);
    assert.equal(failed.status, 1);
    assert.match(failed.said, told);
    assert.match(failed.said, /worker-0 \(.*\) has no end that could be confirmed, and was not removed/);
    assert.deepEqual(removes(failed.log), []);
    const status = run(["status"]);
    assert.match(status.said, told);
    // Here OpenTofu's plan leaves it out, and its state is empty after that. A second try knows it still.
    for (let tries = 2; tries > 0; tries--) {
      const { status: ended, said } = run(["down", "--yes"]);
      assert.equal(ended, 1, said);
      assert.match(said, told);
    }
    assert.deepEqual([running(state), ids(home).length], [["i-1"], 1]);
  }
});
test("down says what runs when OpenTofu's plan has a server without its labels", () => {
  const each = made();
  change(each.state, ({ servers }) => { const { id, name, state } = servers[0]!; servers[0] = { id, name, state }; });
  answers(each.state, "destroy", { resource_changes: [gone("aws_vpc", "cluster", { tags_all }), gone("aws_instance", "worker[0]", { id: "i-1", tags_all: { Name: "x" } })] });
  const { status, said, log } = each.run(["down", "--yes"]);
  assert.equal(status, 1);
  assert.match(said, /nothing was removed:[\s\S]*aws_instance\.worker\[0\] doesn't carry the label[\s\S]*server i-1 \(c8i\.2xlarge, running\).* It costs \$0\.386 an hour until you remove it/);
  assert.equal(log.includes("tofu apply plan"), false);
});
test("down fails while a server runs that lost its labels as it was being removed", async () => {
  const { home, state, run, start } = made(), down = start(["down", "--yes"], { HOLD: "^tofu apply plan" });
  await down.held();
  change(state, ({ servers }) => { const { label: _, mark: __, ...rest } = servers[0]!; servers[0] = rest; });
  down.release();
  for (const { status, said } of [await down.ended, run(["down", "--yes"])]) {
    assert.equal(status, 1);
    assert.match(said, /server i-1 \(c8i\.2xlarge, running\).* It costs \$0\.386 an hour until you remove it/);
  }
  change(state, ({ servers }) => { servers[0]!.state = "terminated"; });
  assert.equal(run(["down", "--yes"]).status, 0);
  assert.deepEqual(ids(home), []);
});
test("a server that has ended by itself after a failure is no reason to worry anyone", async () => {
  const { state, start } = box(), up = start(["up", "aws", "--yes"], { ENDLESS: "worker-0", HOLD: "forkex-end.timer" });
  await up.held();
  change(state, ({ servers }) => { servers[0]!.state = "terminated"; });
  up.release();
  const { said, log } = await up.ended;
  assert.match(said, /worker-0 has ended already\./);
  assert.deepEqual(removes(log), []);
});
test("a server whose end was checked stays after a failure, also when its name was changed meanwhile", async () => {
  const { state, start } = box(), up = start(["up", "aws", "--yes"], { INSTALL_FAILS: "1", HOLD: "cloud/install" });
  await up.held();
  change(state, ({ servers }) => { servers[0]!.name = "renamed"; });
  up.release();
  const { status, said, log } = await up.ended;
  assert.equal(status, 1);
  assert.deepEqual([removes(log), running(state)], [[], ["i-1"]], said);
});
test("the question names the account or the project that was looked up, and nothing else stands for it", async () => {
  const questions = ["one", "two"].map((ACCOUNT) => box().run(["up", "aws"], { ACCOUNT }).said);
  assert.match(questions[0]!, /in the AWS account one, which is the profile stand-in now\./);
  assert.match(questions[1]!, /in the AWS account two, which is the profile stand-in now\./);
  assert.match(box(layouts["one spot server on Google Cloud"]!).run(["up", "gcp"]).said, /in the project stand-in\./);
  const { run } = made();
  assert.match(run(["down"]).said, /This removes, from the AWS account one,/);
});
test("on AWS each kind of thing is known by its labels, and not by its name", () => {
  const { home, state, run } = made(), [drawn] = ids(home), own = `forkex-cloud-${drawn}`, sign = markOf(home);
  const kinds = ["role", "profile", "bucket"], spoken: Record<string, string> = { role: "role", profile: "instance profile", bucket: "bucket" };
  const add = (...more: ((type: string) => Labelled)[]): void => change(state, (all) => { all.aws = [...all.aws!.filter(({ type }) => type === "vpc"), ...kinds.flatMap((type) => more.map((each) => ({ type, ...each(type) })))]; });
  const listed = (): string[] => run(["status"]).said.split("\n").filter((line) => line.startsWith("  ") && !/server|vpc/.test(line)).map((line) => line.trim());
  add((type) => ({ id: `renamed-${type}`, label: drawn!, mark: sign }), () => ({ id: own, label: "another", mark: "another" }), () => ({ id: "someone-elses" }));
  assert.deepEqual(listed(), kinds.map((type) => `${spoken[type]} renamed-${type}`));
  // The whole name and no label at all can be one that was cut off as it was made
  add(() => ({ id: own }), () => ({ id: `${own}5` }));
  assert.deepEqual(listed(), kinds.map((type) => `${spoken[type]} ${own}: it doesn't carry both labels of this deployment, so it is left alone. It may cost money.`));
  const down = run(["down", "--yes"]);
  assert.equal(down.status, 1);
  assert.match(down.said, new RegExp(`these still carry ${drawn}:[\\s\\S]*bucket ${own}: it doesn't carry`));
});
test("down is done when only another deployment with the same id is left, and names it", () => {
  const { home, state, run } = made(), [drawn] = ids(home);
  change(state, ({ servers, aws }) => { servers.push({ id: "i-theirs", name: `forkex-cloud-${drawn}-worker-0`, label: drawn!, mark: "another", state: "running" }); aws!.push({ type: "bucket", id: `forkex-cloud-${drawn}`, label: drawn!, mark: "another" }); });
  const { status, said } = run(["down", "--yes"]);
  assert.equal(status, 0, said);
  assert.match(said, /Another deployment has the same id, and was left alone:\n {2}server i-theirs .*\n {2}bucket forkex-cloud-/);
  assert.deepEqual([running(state), ids(home)], [["i-theirs"], []]);
});
const kinds: Record<string, string> = { volume: "vol-1", vpc: "vpc-1", subnet: "subnet-1", "internet-gateway": "igw-1", "route-table": "rtb-1", "security-group": "sg-1", "key-pair": "key-1", "network-interface": "eni-1", role: "", profile: "", bucket: "" };
/** One deployment, and one of each kind of thing that has its labels. */
const withAll = (): Box & { drawn: string } => {
  const each = made(), drawn = ids(each.home)[0]!, sign = markOf(each.home);
  change(each.state, (cloud) => { cloud.aws = Object.entries(kinds).map(([type, called]) => ({ type, id: called || `forkex-cloud-${drawn}`, label: drawn, mark: sign })); });
  return { ...each, drawn };
};
test("down is done at once when only the labels of what is gone are left on AWS", () => {
  const { home, run } = withAll(), { status, said, log } = run(["down", "--yes"], { LINGER: "1" });
  assert.equal(status, 0, said);
  assert.match(said, /Nothing of/);
  assert.equal(log.filter((line) => line.includes("describe-tags")).length, 1, "it asked again and again");
  assert.deepEqual(ids(home), []);
});
test("down is not done while a thing whose label lingers is there, or can't be asked about", () => {
  const { home, state, run, drawn } = withAll();
  // A kind that nobody thought of is taken to be there
  change(state, ({ aws }) => aws!.push({ type: "transit-gateway", id: "tgw-1", label: drawn, mark: markOf(home) }));
  const all = run(["down", "--yes"], { KEPT: "1" }), names = Object.entries(kinds).map(([type, called]) => [type, called || `forkex-cloud-${drawn}`] as const);
  assert.equal(all.status, 1);
  for (const [type, called] of [...names, ["transit-gateway", "tgw-1"]] as const) assert.match(all.said, new RegExp(`these still carry ${drawn}:[\\s\\S]*\\n {2}(instance )?${type} ${called}\\n`));
  // Now all are gone but for their labels, and one question at a time is refused
  change(state, ({ aws }) => { aws!.pop(); for (const each of aws!) each.gone = true; });
  for (const [type, called] of names) {
    const { status, said } = run(["down", "--yes"], { KEPT: "1", DENIED: { role: "get-role", profile: "list-instance-profile-tags", bucket: "get-bucket-tagging" }[type] ?? `describe-.* ${called}` });
    assert.equal(status, 1, `${type}: ${said}`);
    assert.match(said, /AccessDenied/, type);
    assert.equal(ids(home).length, 1);
  }
  assert.equal(run(["down", "--yes"], { KEPT: "1" }).status, 0);
});
test("a question about labels that isn't answered is never a clean end", () => {
  const { home, state, run } = made();
  change(state, ({ aws }) => aws!.push({ type: "bucket", id: "someone-elses" }, { type: "profile", id: "someone-elses" }));
  for (const DENIED of ["describe-tags", "get-account-authorization-details", "list-instance-profile-tags", "get-bucket-tagging", "list-buckets"]) {
    const { status, said } = run(["down", "--yes"], { DENIED });
    assert.equal(status, 1, DENIED);
    assert.match(said, /AccessDenied/);
    assert.doesNotMatch(said, /Nothing of/);
    assert.equal(ids(home).length, 1);
  }
});

// Credentials in what a program says as it fails
test("whatever a program says as it fails, no credential is passed on", () => {
  for (const [cloud, layout, calls] of [["aws", "one server on AWS", ["^tofu init$", "^tofu plan", "^aws ec2 describe-tags"]], ["gcp", "one spot server on Google Cloud", ["^tofu plan", "^gcloud compute disks list", "^gcloud compute project-info"]]] as const) for (const TELLS of calls) {
    const { said, status } = box(layouts[layout]!).run(["up", cloud, "--yes"], { TELLS, SOME_OTHER_KEY: "a-value-of-this-computer" });
    assert.equal(status, 1);
    assert.ok(!said.includes("a-value-of-this-computer"), "the stand-in tells what is none of its business");
    assert.match(said, /it failed with .*\[hidden\]/, TELLS);
    assert.doesNotMatch(said, /secret-of/, TELLS);
  }
});
/** Runs a program while this one goes on, as it answers it. Everything it could reach outside is a closed door. */
const meanwhile = (program: string, args: string[], cwd: string, over: Record<string, string>): Promise<{ status: number | null; said: string }> => new Promise((resolve) => {
  const child = spawn(program, args, { cwd, env: { ...clean, TF_PLUGIN_CACHE_DIR: env.TF_PLUGIN_CACHE_DIR, AWS_EC2_METADATA_DISABLED: "true", AWS_CONFIG_FILE: "/dev/null", AWS_SHARED_CREDENTIALS_FILE: "/dev/null", HTTPS_PROXY: "http://127.0.0.1:9", https_proxy: "http://127.0.0.1:9", NO_PROXY: "127.0.0.1", ...over }, stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
  let said = "";
  for (const each of [child.stdout, child.stderr]) each.on("data", (text) => { said += text; });
  child.on("close", (status) => resolve({ status, said }));
});
test("OpenTofu's own providers say no credential when the cloud refuses them", { skip }, async () => {
  const key = "AKIDSTANDINSTANDIN00", hidden = "stand-in-secret/key+0123456789abcdefghij", session = "stand-in-session-0123456789", token = "stand-in-token-0123456789abcdef", seen: string[] = [];
  let known = false;
  const refuses = createServer((request, response) => {
    let body = "";
    request.on("data", (part) => { body += part; }).on("end", () => {
      seen.push(`${request.headers.authorization} ${request.headers["x-amz-security-token"]} ${body}`);
      const xml = (status: number, text: string): void => void response.writeHead(status, { "content-type": "text/xml" }).end(text);
      if (request.headers.authorization?.startsWith("Bearer")) response.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: { code: 401, message: "Request had invalid authentication credentials.", status: "UNAUTHENTICATED" } }));
      else if (known && body.includes("GetCallerIdentity")) xml(200, "<GetCallerIdentityResponse><GetCallerIdentityResult><Arn>arn:aws:iam::000000000000:user/x</Arn><UserId>x</UserId><Account>000000000000</Account></GetCallerIdentityResult></GetCallerIdentityResponse>");
      else if (body.includes("sts") || body.includes("GetCallerIdentity")) xml(403, "<ErrorResponse><Error><Type>Sender</Type><Code>InvalidClientTokenId</Code><Message>The security token included in the request is invalid.</Message></Error></ErrorResponse>");
      else xml(403, "<Response><Errors><Error><Code>UnauthorizedOperation</Code><Message>You are not authorized to perform this operation.</Message></Error></Errors><RequestID>x</RequestID></Response>");
    });
  });
  await new Promise<void>((resolve) => refuses.listen(0, "127.0.0.1", resolve));
  try {
    const at = `http://127.0.0.1:${(refuses.address() as { port: number }).port}`, secrets = [key, hidden, session, token], quiet = (said: string): void => { for (const each of secrets) assert.equal(said.includes(each), false, said.replaceAll(each, "[HERE]")); };
    const aws = { AWS_ACCESS_KEY_ID: key, AWS_SECRET_ACCESS_KEY: hidden, AWS_SESSION_TOKEN: session, AWS_ENDPOINT_URL: at }, google = { GOOGLE_OAUTH_ACCESS_TOKEN: token, GOOGLE_COMPUTE_CUSTOM_ENDPOINT: `${at}/compute/v1/` };
    for (const [layout, over] of [["one server on AWS", aws], ["one spot server on Google Cloud", google]] as const) {
      const wish = layouts[layout]!;
      byTofu(wish);
      // The module as it ships, without the stand-in credentials that the other tests put into it
      const copy = join(scratch, `refused-${wish.cloud}`);
      cpSync(module(wish.cloud), copy, { recursive: true, verbatimSymlinks: true });
      for (const each of ["offline_override.tf", "plan"]) rmSync(join(copy, each), { force: true });
      if (wish.cloud === "aws") {
        const refused = await meanwhile("tofu", ["plan", "-out=plan"], copy, over);
        assert.notEqual(refused.status, 0);
        assert.match(refused.said, /InvalidClientTokenId/);
        quiet(refused.said);
        known = true;
      }
      const plan = await meanwhile("tofu", ["plan", "-out=plan"], copy, over);
      assert.equal(plan.status, 0, plan.said);
      const apply = await meanwhile("tofu", ["apply", "plan"], copy, over);
      assert.notEqual(apply.status, 0);
      assert.match(apply.said, /UnauthorizedOperation|invalid authentication credentials/);
      quiet(plan.said + apply.said);
    }
    assert.ok(seen.some((each) => each.includes(key) && each.includes(session)) && seen.some((each) => each.includes(token)), "they never used what they were given");
  } finally { refuses.closeAllConnections(); refuses.close(); }
});

// Whose folder, and whose account
test("up never uses the folder of another deployment, nor removes it", () => {
  const { home, state, run } = box();
  const up = (DRAWS: string, over: Record<string, string> = {}): Said => run(["up", "aws", "--yes"], { ...drawing(state, DRAWS), ...over });
  assert.equal(up("00000001").status, 0);
  const files = ["key", "kept.json", "servers/terraform.tfstate"], before = files.map((file) => readFileSync(join(home, "00000001", file), "utf8"));
  const second = up("00000001,00000002");
  assert.equal(second.status, 0, second.said);
  assert.deepEqual(ids(home), ["00000001", "00000002"]);
  // One that fails before it makes anything takes its own folder away, and no other
  answers(state, "create", { resource_changes: [] });
  const third = up("00000002,00000001,00000003");
  assert.match(third.said, /the plan is not what was said[\s\S]*Nothing was made/);
  assert.deepEqual(ids(home), ["00000001", "00000002"]);
  assert.deepEqual(files.map((file) => readFileSync(join(home, "00000001", file), "utf8")), before);
});
const become = (state: string, account: string): void => writeFileSync(join(state, "account"), account);
const who = (state: string, call: RegExp): string[] => readFileSync(join(state, "who"), "utf8").split("\n").filter((line) => call.test(line)).map((line) => line.split(":")[0]!);
test("up makes nothing when the account is another one after the question", async () => {
  for (const [cloud, layout, said] of [["aws", "one server on AWS", /another AWS account/], ["gcp", "one spot server on Google Cloud", /not found/]] as const) {
    const { home, state, start } = box(layouts[layout]!), up = start(["up", cloud, "--yes"], { HOLD: "^git .*archive" });
    await up.held();
    become(state, "two");
    up.release();
    const { status, said: heard, log } = await up.ended;
    assert.equal(status, 1);
    assert.match(heard, said);
    assert.match(heard, /Nothing was made\./);
    assert.deepEqual([ids(home), log.filter((line) => line.startsWith("tofu apply"))], [[], []]);
  }
});
test("up makes everything as the account it checked, asks who that is right before, and cleans up as the same", async () => {
  for (const [cloud, layout, asks] of [["aws", "one server on AWS", "get-caller-identity"], ["gcp", "one spot server on Google Cloud", "project-info describe"]] as const) {
    const { home, state, start } = box(layouts[layout]!), up = start(["up", cloud, "--yes"], { HOLD: "^tofu plan", APPLY_FAILS: "1" });
    await up.held();
    become(state, "two");
    up.release();
    const { log, said } = await up.ended;
    assert.deepEqual(who(state, /tofu (plan|apply plan)/), ["one", "one"]);
    assert.deepEqual(who(state, /terminate-instances|instances delete/), ["one"], said);
    assert.deepEqual(running(state), []);
    const plan = log.findIndex((line) => line.startsWith("tofu plan")), apply = log.indexOf("tofu apply plan");
    assert.ok(log.slice(plan, apply).some((line) => line.includes(asks)), log.join("\n"));
    // The credentials are nowhere but in memory
    assert.doesNotMatch(said + log.join() + spawnSync("grep", ["-r", "secret-of", home], { encoding: "utf8" }).stdout, /secret-of/);
  }
});
test("status and down name what carries the label or the whole id, and nothing that only looks like it", () => {
  const { home, state, run } = box(layouts["two workers on Google Cloud"]!);
  const up = run(["up", "gcp", "--workers", "2", "--hours", "3", "--yes"]);
  assert.equal(up.status, 0, up.said);
  const own = `forkex-cloud-${ids(home)[0]}`, theirs = { "forkex-cloud": "another", "forkex-cloud-mark": "another" }, sign = markOf(home), ours = { "forkex-cloud": ids(home)[0], "forkex-cloud-mark": sign }, description = `forkex-cloud-mark=${sign}`;
  change(state, (cloud) => {
    cloud.servers.push(...[`${own}a-worker-0`, `${own}-worker-9`].map((called) => ({ id: called, name: called, label: "another", state: "running" })));
    cloud.things = {
      "compute disks list": [{ name: `${own}-worker-9`, labels: theirs }, { name: `${own}5-worker-8` }, { name: "renamed", labels: ours }],
      "compute firewall-rules list": [{ name: `${own}a-caller` }, { name: `${own}-caller`, description }], "compute networks subnets list": [{ name: `${own}5` }, { name: own, description }], "compute networks list": [{ name: `${own}5` }, { name: own, description }],
      "storage buckets list": [{ name: own, labels: theirs }, { name: "bucket", labels: ours }], "iam service-accounts list": [{ email: `${own}a@stand-in.iam.gserviceaccount.com` }, { email: `${own}@stand-in.iam.gserviceaccount.com`, description }],
    };
  });
  const listed = run(["status"]).said.split("\n").filter((line) => line.startsWith("  ")).map((line) => line.trim());
  assert.deepEqual(listed, [
    ...["worker-0", "worker-1", "control"].map((each) => `server ${own}-${each} (n2-standard-4, RUNNING)`), "disk renamed", `firewall rule ${own}-caller`, `subnetwork ${own}`, `network ${own}`, "bucket bucket", `service account ${own}@stand-in.iam.gserviceaccount.com`,
  ]);
  change(state, (cloud) => { for (const [kind, all] of Object.entries(cloud.things!)) cloud.things![kind] = all.slice(0, kind.includes("disks") ? 2 : 1); });
  const { status, said } = run(["down", "--yes"]);
  assert.equal(status, 0, said);
  assert.deepEqual(running(state), [`${own}a-worker-0`, `${own}-worker-9`]);
});

// One at a time
const refused = ({ status, said, log }: Said): void => {
  assert.equal(status, 1, said);
  assert.match(said, /is at work on [0-9a-f]{8}/);
  assert.deepEqual(log.filter((line) => /tofu (plan|apply)/.test(line)), []);
};
test("down leaves a deployment alone while up plans it or makes it", async () => {
  for (const HOLD of ["^tofu plan", "^tofu apply plan"]) {
    const { home, run, start } = box(), up = start(["up", "aws", "--yes"], { HOLD });
    await up.held();
    refused(run(["down", "--yes"]));
    assert.equal(existsSync(join(home, ids(home)[0]!, "key")), true);
    up.release();
    const { status, said } = await up.ended;
    assert.equal(status, 0, said);
    assert.equal(run(["down", "--yes"]).status, 0);
  }
});
test("down goes on after an up that was killed", async () => {
  const { home, run, start } = box(), up = start(["up", "aws", "--yes"], { HOLD: "^tofu plan" });
  await up.held();
  up.child.kill("SIGKILL");
  await up.ended;
  const { status, said } = run(["down", "--yes"]);
  up.release();
  assert.equal(status, 0, said);
  assert.deepEqual(ids(home), []);
});
test("down keeps the state that a killed up's OpenTofu writes while down is looking", async () => {
  const { home, run, start } = box(), up = start(["up", "aws", "--yes"], { HOLD: "^tofu plan" });
  await up.held();
  up.child.kill("SIGKILL");
  await up.ended;
  up.release();
  const down = start(["down", "--yes"], { HOLD: "list-instance-profiles" }), [drawn] = ids(home);
  await down.held();
  writeFileSync(join(home, drawn!, "servers/terraform.tfstate"), "{}");
  down.release();
  const { status, said } = await down.ended;
  assert.equal(status, 1, said);
  assert.match(said, new RegExp(`forkex-cloud down ${drawn}`));
  assert.equal(existsSync(join(home, drawn!, "servers/terraform.tfstate")), true);
  assert.equal(run(["down", "--yes"]).status, 0);
});

// Ctrl-C
test("a Ctrl-C before anything is made ends it there", async () => {
  for (const HOLD of ["get-caller-identity", "^tofu init", "^tofu plan"]) {
    const { home, start } = box(), up = start(["up", "aws", "--yes"], { HOLD });
    await up.held();
    up.child.kill("SIGINT");
    up.release();
    const { status, said, log } = await up.ended;
    assert.equal(status, 1);
    assert.match(said, /stopped[\s\S]*Nothing was made/);
    assert.deepEqual([ids(home), log.filter((line) => line.includes("apply"))], [[], []], HOLD);
  }
});
test("a Ctrl-C while the servers are made lets that finish, keeps the state, and leaves no server without a checked end", async () => {
  const { home, start } = box(), up = start(["up", "aws", "--yes"], { HOLD: "^tofu apply plan" });
  await up.held();
  up.child.kill("SIGINT");
  up.release();
  const { status, said, log } = await up.ended, [drawn] = ids(home);
  assert.equal(status, 1);
  assert.match(said, new RegExp(`stopped[\\s\\S]*so it was removed[\\s\\S]*vpc vpc-1[\\s\\S]*forkex-cloud down ${drawn}`));
  assert.equal(existsSync(join(home, drawn!, "servers/terraform.tfstate")), true);
  assert.ok(log.some((line) => line.includes("terminate-instances")));
  assert.equal(log.some((line) => /sudo bash|cloud\/install/.test(line)), false);
});
test("a Ctrl-C later says what runs, and installs nothing more", async () => {
  const { home, start } = box(), up = start(["up", "aws", "--yes"], { HOLD: "sudo bash" });
  await up.held();
  up.child.kill("SIGINT");
  up.release();
  const { status, said, log } = await up.ended;
  assert.equal(status, 1);
  assert.match(said, new RegExp(`stopped[\\s\\S]*server i-1[\\s\\S]*ends by itself at about[\\s\\S]*forkex-cloud down ${ids(home)[0]}`));
  assert.equal(log.some((line) => /cloud\/install|terminate-instances|tofu apply -auto/.test(line)), false);
});

// What is set around it
test("nothing set for OpenTofu elsewhere changes where the state is or what is planned", () => {
  const over = { TF_WORKSPACE: "review", TF_DATA_DIR: "/elsewhere", TF_CLI_ARGS: "-no-color", TF_CLI_ARGS_plan: "-destroy", TF_VAR_hours: "12", TF_ENCRYPTION: "x", TOFU_WORKSPACE: "review" };
  const { home, state, run } = box(), up = run(["up", "aws", "--yes"], over);
  assert.equal(up.status, 0, up.said);
  assert.deepEqual([...new Set(readFileSync(join(state, "tf"), "utf8").split(/\s+/).filter(Boolean))].sort(), ["TF_CLI_ARGS", "TF_INPUT", "TF_IN_AUTOMATION", "TF_PLUGIN_CACHE_DIR"]);
  assert.equal(existsSync(join(home, ids(home)[0]!, "servers/terraform.tfstate")), true);
  const down = run(["down", "--yes"], over);
  assert.equal(down.status, 0, down.said);
  assert.ok(down.log.includes("tofu apply plan"));
});
test("what is installed is the commit that was shown, also when another is checked out meanwhile", async () => {
  const { state, start } = box(), up = start(["up", "aws", "--yes"], { HOLD: "^tofu apply plan" });
  await up.held();
  writeFileSync(join(state, "moved"), "");
  up.release();
  const { status, said, log } = await up.ended;
  assert.equal(status, 0, said);
  assert.match(said, /commit aaaaaaa/);
  assert.deepEqual(log.filter((line) => line.includes("archive")).map((line) => line.split(" ").filter((word) => /^HEAD$|^[ab]{40}$/.test(word))), [["a".repeat(40)]]);
});

test("down removes it, looks again, and forgets it", () => {
  const { home, run } = made(), [drawn] = ids(home), { status, said, log } = run(["down", "--yes"]);
  assert.equal(status, 0, said);
  assert.match(said, new RegExp(`Nothing of ${drawn} is left on AWS`));
  assert.ok(log.findLastIndex((line) => line.includes("describe-tags")) > log.findIndex((line) => line === "tofu apply plan"));
  assert.deepEqual(ids(home), []);
});
test("down fails while anything is left, and keeps what it needs to go on", () => {
  for (const [over, said] of [[{ AFTER: "running" }, /these still carry [0-9a-f]{8}:\n {2}server i-1 \(c8i\.2xlarge, running\)/], [{ REMOVAL_FAILS: "1" }, /Some of it is left/]] as [Record<string, string>, RegExp][]) {
    const { home, run } = made(), down = run(["down", "--yes"], over);
    assert.equal(down.status, 1);
    assert.match(down.said, said);
    assert.equal(ids(home).length, 1);
  }
});
test("down never takes a question that failed for an empty list", () => {
  const { home, run } = made(), { status, said } = run(["down", "--yes"], { LISTING_FAILS: "1" });
  assert.equal(status, 1);
  assert.match(said, /denied/);
  assert.doesNotMatch(said, /Nothing of/);
  assert.equal(ids(home).length, 1);
});
test("down and status say nothing of a deployment in another account", () => {
  const { run } = made(), down = run(["down", "--yes"], { ACCOUNT: "two" }), status = run(["status"], { ACCOUNT: "two" });
  for (const each of [down, status]) {
    assert.equal(each.status, 1, each.said);
    assert.match(each.said, /another AWS account/);
    assert.doesNotMatch(each.said, /nothing in the cloud carries|Nothing of/);
  }
  assert.deepEqual(down.log.filter((line) => line.startsWith("tofu")), []);
});
test("down and status say nothing of a Google Cloud project that doesn't answer", () => {
  const { home, run } = box(layouts["one spot server on Google Cloud"]!);
  assert.equal(run(["up", "gcp", "--yes"]).status, 0);
  for (const command of [["status"], ["down", "--yes"]]) {
    const { status, said } = run(command, { PROJECT_GONE: "1" });
    assert.equal(status, 1, said);
    assert.doesNotMatch(said, /nothing in the cloud carries|Nothing of/);
  }
  assert.equal(ids(home).length, 1);
});
test("status goes on to the next deployment after one it can't ask about", () => {
  const { home, run } = made(), [drawn] = ids(home), kept = JSON.parse(readFileSync(join(home, drawn!, "kept.json"), "utf8"));
  mkdirSync(join(home, "00000000"));
  writeFileSync(join(home, "00000000/kept.json"), JSON.stringify({ ...kept, id: "00000000", account: "another" }));
  const { status, said } = run(["status"]);
  assert.equal(status, 1);
  assert.match(said, new RegExp(`00000000[\\s\\S]*another AWS account[\\s\\S]*${drawn}[\\s\\S]*server i-1`));
});
test("down touches nothing that isn't labelled, also when that changes after the first look", () => {
  const theirs: Plan = { resource_changes: [gone("aws_vpc", "theirs", { tags_all: {} })] }, more: Plan = { resource_changes: [gone("aws_vpc", "cluster", { tags_all }), gone("aws_subnet", "new", { tags_all })] };
  for (const [when, plan, why] of [["destroy", theirs, /aws_vpc\.theirs doesn't carry the label/], ["destroy-again", theirs, /aws_vpc\.theirs doesn't carry the label/], ["destroy-again", more, /aws_subnet\.new/]] as const) {
    const each = made();
    answers(each.state, when, plan);
    const { status, said, log } = each.run(["down", "--yes"]);
    assert.equal(status, 1, said);
    assert.match(said, why);
    assert.equal(log.includes("tofu apply plan"), false);
  }
});
test("down removes no part of something else", () => {
  const each = made();
  answers(each.state, "destroy", { resource_changes: [gone("aws_vpc", "cluster", { tags_all }), gone("aws_iam_role_policy", "pool", { name: "pool", role: "different-role" })] });
  const { status, said, log } = each.run(["down", "--yes"]);
  assert.equal(status, 1, said);
  assert.match(said, /aws_iam_role_policy\.pool is part of no aws_iam_role of/);
  assert.equal(log.includes("tofu apply plan"), false);
});
test("down asks before it removes, and status shows what there is", () => {
  const { home, run } = made(), [drawn] = ids(home);
  assert.match(run(["down"]).said, /This removes[\s\S]*aws_vpc\.cluster[\s\S]*nobody can answer/);
  assert.match(run(["status"]).said, new RegExp(`${drawn}  aws, us-east-1a, 1 worker, \\$0\\.386 an hour, ends by itself at about .*\\n  server i-1`));
});

// Real OpenTofu around a module that makes nothing, with the outputs of the real ones: what it leaves out of a state,
// no stand-in would show.
function realTools(): string {
  const real = join(scratch, "bin-real"), found = spawnSync("bash", ["-c", "command -v tofu"], { encoding: "utf8" }).stdout.trim();
  if (existsSync(real)) return real;
  mkdirSync(real);
  const outputs = (name: "aws" | "gcp"): string => { const text = readFileSync(join(root, "cloud", name, "main.tf"), "utf8"); return text.slice(text.indexOf('output "pool"')); };
  writeFileSync(join(real, "module.tf"), `variable "workers" {}\nvariable "region" {}\nvariable "id" {}\nvariable "mark" {}\nlocals {\n  shared = var.workers > 1\n  name = var.id\n}\nresource "terraform_data" "server" {\n  count = var.workers\n  provisioner "local-exec" {\n    command = "[ -z \\"$SLOW\\" ] || { touch \\"$STATE/making\\"; for i in $(seq 300); do [ -e \\"$STATE/made\\" ] && break; sleep 0.1; done; }"\n  }\n}\noutput "servers" {\n  value = concat([for i, each in terraform_data.server : { name = "worker-\${i}", public = "198.51.100.\${i + 4}", private = "10.10.0.\${i + 20}", second = "" }], local.shared ? [{ name = "control", public = "198.51.100.9", private = "10.10.0.10", second = "10.10.0.11/24" }] : [])\n}\n${outputs("aws")}`);
  writeFileSync(join(real, "tofu"), `#!/bin/bash\necho "tofu $*" >>"$LOG"\nif [ "$(basename "$PWD")" = servers ]; then\n  case "$*" in\n    init*) cp "${real}/module.tf" main.tf; rm -f .terraform.lock.hcl ;;\n    plan*-destroy*) echo destroy >"$STATE/kind" ;;\n    plan*) echo create >"$STATE/kind" ;;\n    "show -json plan") id=$(basename "$(dirname "$PWD")"); mark=$(sed -n 's/.*"mark": "\\(.*\\)".*/\\1/p' terraform.tfvars.json); sed "s/${id}/$id/g; s/${mark}/$mark/g" "$STATE/$(cat "$STATE/kind")"; exit ;;\n    "apply plan") echo "$(cat "$STATE/kind")d" >>"$STATE/applied" ;;\n  esac\nfi\nexec "${found}" "$@"\n`, { mode: 0o755 });
  return real;
}
test("down waits for the OpenTofu of an up that was killed while it made things, and then removes them", { skip }, async () => {
  const { home, state, run, start } = box(layouts["one server on AWS"]!, realTools());
  cpSync(join(given!, "mirror"), join(home, "mirror"), { recursive: true, force: true });
  const up = start(["up", "aws", "--yes"], { SLOW: "1" });
  for (const until = Date.now() + 60_000; !existsSync(join(state, "making"));) { assert.ok(Date.now() < until, "it never got there"); await sleep(50); }
  up.child.kill("SIGKILL");
  await up.ended;
  const [drawn] = ids(home), early = run(["down", "--yes"]);
  assert.equal(early.status, 1, early.said);
  assert.match(early.said, new RegExp(`OpenTofu is still at work on ${drawn}[\\s\\S]*Nothing was removed[\\s\\S]*forkex-cloud down ${drawn}`));
  assert.deepEqual(ids(home), [drawn]);
  writeFileSync(join(state, "made"), "");
  const written = join(home, drawn!, "servers/terraform.tfstate");
  for (const until = Date.now() + 20_000; !(existsSync(written) && readFileSync(written, "utf8").includes('"instances"'));) { assert.ok(Date.now() < until, "it never ended"); await sleep(50); }
  await sleep(1_000);
  const { status, said } = run(["down", "--yes"]);
  assert.equal(status, 0, said);
  assert.match(said, /terraform_data\.server|aws_vpc\.cluster/);
  assert.deepEqual([readFileSync(join(state, "applied"), "utf8"), ids(home)], ["created\ndestroyd\n", []]);
});
test("up and down go all the way with what OpenTofu really answers, for one worker and for two", { skip }, () => {
  const real = realTools();
  for (const [layout, workers] of [["one server on AWS", "1"], ["two workers on AWS", "2"]] as const) {
    const each = box(layouts[layout]!, real);
    cpSync(join(given!, "mirror"), join(each.home, "mirror"), { recursive: true, force: true });
    // The one small cloud of the stand-ins is empty here, as OpenTofu makes nothing in it.
    const up = each.run(["up", "aws", "--workers", workers, "--yes"]);
    assert.equal(up.status, 0, up.said);
    assert.ok(up.log.some((line) => line.includes("cloud/install")));
    const [drawn] = ids(each.home), file = JSON.parse(readFileSync(join(each.home, drawn!, "cluster/terraform.tfvars.json"), "utf8"));
    assert.equal(file.pool?.bucket, workers === "1" ? undefined : drawn);
    const down = each.run(["down", "--yes"]);
    assert.equal(down.status, 0, down.said);
    assert.match(up.said + down.said, /Apply complete!/);
    assert.equal((up.said + down.said).includes("\x1b"), false, "colour codes in what is no terminal");
    assert.equal(readFileSync(join(each.state, "applied"), "utf8"), "created\ndestroyd\n");
  }
});

test("OpenTofu keeps its colours on a terminal", { skip: skip || (spawnSync("script", ["--version"]).error ? "needs script" : false) }, () => {
  const each = box(layouts["one server on AWS"]!, realTools());
  cpSync(join(given!, "mirror"), join(each.home, "mirror"), { recursive: true, force: true });
  const { stdout } = spawnSync("script", ["-qec", `"${process.execPath}" "${join(root, "cloud/main.ts")}" up aws --yes`, "/dev/null"], { encoding: "utf8", input: "", timeout: 60_000, env: { ...clean, TERM: "xterm", PATH: `${join(scratch, "bin-real")}:${bin}:${process.env["PATH"]}`, FORKEX_CLOUD_HOME: each.home, FORKEX_CLOUD_CALLER: "203.0.113.7", FORKEX_CLOUD_WAIT: "1", AWS_PROFILE: "stand-in", STATE: each.state, LOG: join(each.state, "log") } });
  assert.match(stdout, /\x1b\[1m\x1b\[32m\s*Apply complete!/);
});

// The way to the API from here
test("up prints a way to the API that the virtax package can take, and says when the port is taken", () => {
  const { up, home } = made(), at = join(home, ids(home)[0]!);
  assert.ok(up.said.includes(`ssh -F ${join(at, "ssh")} -N -o ExitOnForwardFailure=yes -L 127.0.0.1:7400:10.10.0.20:7400 worker-0`), up.said);
  assert.ok(up.said.includes(`export VIRTAX_API=127.0.0.1 VIRTAX_API_KEY=$(cat ${join(at, "api-key")})`));
  assert.match(up.said, /It is gRPC, on port 7400 only, without TLS inside the tunnel\. If that port is taken here, ssh says so: put 127\.0\.0\.2 in both lines\./);
  assert.match(up.said, /End a program of yours with process\.exit\(\), as cloud\/README\.md does\. Or it may wait for about two minutes at its end\./);
});
test("what up prints can be pasted into a shell, and SSH reads its files, also when the folder's name has spaces, single quotes and $", () => {
  const { home, run } = box(), spaced = join(home, "../Cloud State's $HOME; echo x"), over = { FORKEX_CLOUD_HOME: spaced };
  cpSync(home, spaced, { recursive: true });
  const { status, said } = run(["up", "aws", "--yes"], over), at = join(spaced, ids(spaced)[0]!), tools = join(home, "../shell");
  assert.equal(status, 0, said);
  mkdirSync(tools);
  writeFileSync(join(tools, "ssh"), "#!/bin/bash\nprintf '%s\\n' \"$@\"\n", { mode: 0o755 });
  const pasted = (line: string): string[] => { const { stdout, stderr } = spawnSync("bash", ["-c", line], { encoding: "utf8", env: { PATH: `${tools}:/usr/bin:/bin`, HOME: "/nowhere" } }); assert.equal(stderr, "", line); return stdout.trim().split("\n"); };
  const [enter, tunnel] = said.split("\n").filter((line) => line.startsWith("  ssh ")), set = said.split("\n").find((line) => line.startsWith("  export "))!;
  assert.deepEqual(pasted(enter!), ["-F", join(at, "ssh"), "worker-0"]);
  assert.deepEqual(pasted(tunnel!).slice(0, 4), ["-F", join(at, "ssh"), "-N", "-o"]);
  assert.deepEqual(pasted(`${set}; echo "$VIRTAX_API $VIRTAX_API_KEY"`), [`127.0.0.1 ${apiKey}`]);
  // The real ssh, which reaches nothing with -G and says how it reads its configuration
  const { status: read, stdout, stderr } = spawnSync("ssh", ["-G", "-F", join(at, "ssh"), "worker-0"], { encoding: "utf8", env: clean });
  assert.equal(read, 0, stderr);
  for (const line of [`identityfile ${join(at, "key")}`, `userknownhostsfile ${join(at, "known_hosts")}`, "hostname 198.51.100.4"]) assert.ok(stdout.split("\n").includes(line), `${line}\n${stdout}`);
});
test("every line that starts with a command can be pasted whole", () => {
  const { run } = box(), tools = join(scratch, `lines-${++count}`), ran = join(tools, "ran");
  mkdirSync(join(tools, "cloud"), { recursive: true });
  // Says what it was started with, and nothing else is there to start
  for (const each of ["cloud/forkex-cloud", "forkex-cloud", "ssh", "gcloud", "node"]) writeFileSync(join(tools, each), `#!/bin/bash\necho "$(basename "$0") $*" >>'${ran}'\n`, { mode: 0o755 });
  const commands = (text: string): string[] => text.split("\n").filter((line) => /^\s*([A-Z_]+=\S* )?((cloud\/)?forkex-cloud|ssh|gcloud|node|export) /.test(line));
  const paste = (line: string): string => {
    rmSync(ran, { force: true });
    const { status, stderr } = spawnSync("/bin/bash", ["-c", line], { cwd: tools, encoding: "utf8", env: { PATH: `${tools}:/usr/bin:/bin`, HOME: tools } });
    assert.deepEqual([status, stderr], [0, ""], line);
    return existsSync(ran) ? readFileSync(ran, "utf8").trim() : "";
  };
  assert.deepEqual(commands(run(["--help"]).said).map(paste), ["price aws", "up aws", "status", "down"].map((each) => `forkex-cloud ${each}`));
  const blocks = [...readFileSync(join(root, "cloud/README.md"), "utf8").matchAll(/^```sh\n([\s\S]*?)^```$/gm)].map(([, text]) => text!).join(""), written = commands(blocks);
  assert.deepEqual(written.map(paste), [...["price gcp", "up gcp", "status", "down"].map((each) => `forkex-cloud ${each}`), ...Array(2).fill("node --test test/cloud.test.ts")]);
  // The shell of a Mac takes a # behind a command for one more argument.
  assert.deepEqual(written.filter((line) => line.includes("#")), []);
  // What the commands themselves print: nothing stands behind a command but what belongs to it.
  const [price, up, status, down] = [["price", "aws"], ["up", "aws", "--yes"], ["status"], ["down", "--yes"]].map((args) => commands(run(args).said));
  assert.deepEqual([price, status, down], [[], [], []]);
  assert.deepEqual(up!.map((line) => paste(line.replace(/\$\(cat .*\)/, "key")).replace(/-F \S+/, "-F file")), ["ssh -F file worker-0", "ssh -F file -N -o ExitOnForwardFailure=yes -L 127.0.0.1:7400:10.10.0.20:7400 worker-0", ""]);
});
test("up refuses a folder whose name SSH would read as another, before anything is asked, and down still removes from one", () => {
  const { home, run } = made();
  for (const name of ['a "b"', "a\\b", "a\nb", "a\rb", "a%hb", "a${HOME}b"]) {
    const folder = join(home, "..", name), { status, said, log } = run(["up", "aws", "--yes"], { FORKEX_CLOUD_HOME: folder });
    assert.equal(status, 1, name);
    assert.match(said, /SSH would read the name of the folder .* as another one\. Set FORKEX_CLOUD_HOME to a folder without /s, name);
    assert.deepEqual([log, existsSync(folder)], [[], false], name);
  }
  // What is there costs money, whatever its folder is called.
  const odd = join(home, '../an "odd" one');
  cpSync(home, odd, { recursive: true });
  const { status, said } = run(["down", "--yes"], { FORKEX_CLOUD_HOME: odd });
  assert.equal(status, 0, said);
  assert.deepEqual(ids(odd), []);
});
/**
 * An address of this computer that takes no connection and refuses none, as an address in the cloud's network does on many
 * others: something listens there that is stuck, with its queue full, and the kernel then drops each new attempt.
 */
const silent = async (host: string): Promise<(() => void) | undefined> => {
  const stuck = spawn(process.execPath, ["-e", `require("node:net").createServer().on("error", () => process.exit(1)).listen({ port: 7400, host: "${host}", backlog: 1 }, () => { require("node:fs").writeSync(1, "stuck"); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); })`], { env: clean, stdio: ["ignore", "pipe", "inherit"] });
  const queue: Socket[] = [], over = (): void => { for (const each of queue) each.destroy(); stuck.kill("SIGKILL"); };
  if (!await new Promise<boolean>((resolve) => { stuck.stdout.once("data", () => resolve(true)); stuck.once("exit", () => resolve(false)); })) return undefined;
  for (let waits = false; !waits;) {
    assert.ok(queue.length < 20, "the queue never fills");
    const next = connectTo(7400, host).on("error", () => {});
    queue.push(next);
    waits = await Promise.race([new Promise<boolean>((resolve) => next.once("connect", () => resolve(false))), sleep(500, true)]);
  }
  return over;
};
test("through the tunnel programs reach the API and end in time, also where the cluster's own address never answers", { skip: process.platform === "linux" ? false : "other loopback addresses are there on Linux only" }, async (t) => {
  const cluster = await control({ dial: false }), over = await silent("127.0.0.78");
  // The control node calls itself by its address in the cloud's network, and the package tries that one too.
  cluster.state["controls"][0].at = "127.0.0.78";
  const door = createForward((near) => { const far = connectTo(cluster.server.port, "127.0.0.1"); near.pipe(far).pipe(near); for (const each of [near, far]) each.on("error", () => {}); });
  const open = await new Promise<boolean>((resolve) => door.on("error", () => resolve(false)).listen(7400, "127.0.0.77", () => resolve(true)));
  let watching: ChildProcess | undefined;
  try {
    if (!open || !over) return t.skip("port 7400 is taken on every address");
    const reach = { VIRTAX_API: "127.0.0.77", VIRTAX_API_KEY: "session-token", HTTPS_PROXY: "", https_proxy: "" }, began = Date.now();
    const inTime = (what: string, since: number): void => assert.ok(Date.now() - since < 20_000, `${what} ended only after ${Date.now() - since} ms`);
    const [, code] = /^```js\n([\s\S]*?)^```$/m.exec(readFileSync(join(root, "cloud/README.md"), "utf8")) ?? assert.fail("cloud/README.md has no program");
    const listed = await meanwhile(process.execPath, ["--input-type=module", "-e", code!], root, reach);
    inTime("the program in cloud/README.md", began);
    assert.equal(listed.status, 0, listed.said);
    assert.match(listed.said, /^control control-1 127\.0\.0\.78$/m);
    const cleaning = Date.now(), cleaned = await meanwhile(process.execPath, ["scripts/clean.ts"], root, reach);
    inTime("scripts/clean.ts", cleaning);
    assert.deepEqual([cleaned.status, cleaned.said], [0, "no run left anything\n"]);
    watching = spawn(process.execPath, ["--no-warnings", "src/cli.ts", "watch"], { cwd: root, env: { ...clean, ...reach }, stdio: ["ignore", "ignore", "pipe"] });
    let said = "";
    watching.stderr!.on("data", (text) => { said += text; });
    const ended = new Promise<number | null>((resolve) => watching!.once("exit", resolve));
    for (const since = Date.now(); cluster.state["listeners"].size === 0; await sleep(20)) inTime(`forkex watch never followed the cluster: ${said}. It`, since);
    const asked = Date.now();
    watching.kill("SIGINT");
    assert.equal(await Promise.race([ended, sleep(20_000, "still there", { ref: false })]), 0, said);
    inTime("forkex watch", asked);
  } finally { watching?.kill("SIGKILL"); over?.(); door.close(); await cluster.close(); }
});

// The commit that a copy without git comes from
test("a recording made at any time in a copy that was unpacked from an archive names its commit, and one in a checkout names none", () => {
  const repository = join(scratch, "archived"), unpacked = join(scratch, "unpacked"), given = "c".repeat(40);
  const git = (...args: string[]): string => { const { status, stdout, stderr } = spawnSync("git", ["-c", "user.name=x", "-c", "user.email=x@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: repository, encoding: "utf8", env: { ...clean, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } }); assert.equal(status, 0, stderr); return stdout.trim(); };
  for (const each of [repository, unpacked]) mkdirSync(each);
  for (const each of ["cloud", "src", "scripts", "test/live-runner.ts", "package.json"]) cpSync(join(root, each), join(repository, each), { recursive: true });
  git("init", "-q"); git("add", "."); git("commit", "-qm", "all");
  git("archive", "-o", join(scratch, "all.tar"), "HEAD");
  assert.equal(spawnSync("tar", ["-xf", join(scratch, "all.tar"), "-C", unpacked]).status, 0);
  // A run against Virtax's fake control plane, with nothing set by whoever installed the copy
  const commit = (from: string, over: Record<string, string> = {}): string | null => {
    const runs = `runs-${++count}`;
    if (!existsSync(join(from, "dist"))) {
      mkdirSync(join(from, "dist"));
      for (const bundle of ["guest", "recorder"]) writeFileSync(join(from, "dist", `${bundle}.mjs`), "// nothing\n");
      symlinkSync(join(root, "node_modules"), join(from, "node_modules"));
    }
    const { status, stderr } = spawnSync(process.execPath, ["test/live-runner.ts", "forkex", "1", "copies work", runs], { cwd: from, encoding: "utf8", timeout: 60_000, env: { ...clean, ...over } });
    assert.equal(status, 0, stderr);
    const [run] = readdirSync(join(from, runs));
    return JSON.parse(readFileSync(join(from, runs, run!, "manifest.json"), "utf8")).commit;
  };
  assert.deepEqual([commit(unpacked), commit(unpacked, { GITHUB_SHA: given }), commit(repository), commit(repository, { GITHUB_SHA: given })], [git("rev-parse", "HEAD"), given, null, given]);
  rmSync(join(unpacked, "cloud"), { recursive: true });
  assert.equal(commit(unpacked), null);
});

// Virtax and Forkex, installed: the script itself, with stand-ins for what it calls
const installed = (nodes: string[], over: Record<string, string> = {}): Said & { undrained: string[] } => {
  const base = join(scratch, `install-${++count}`), tools = join(base, "bin"), home = join(base, "home"), log = join(base, "log");
  for (const each of [tools, home, join(base, "cloud"), join(base, "scripts")]) mkdirSync(each, { recursive: true });
  writeFileSync(log, "");
  cpSync(join(root, "cloud/install"), join(base, "cloud/install"));
  const says = (path: string, body: string): void => writeFileSync(path, `#!/bin/bash\necho "$(basename "$0") $*" >>"${log}"\ncase "$(basename "$0") $*" in \${FAILS:-nothing}) exit 7 ;; \${ALSO_FAILS:-nothing}) exit 9 ;; \${KILLS:-nothing}) kill -TERM $PPID; sleep 0.2 ;; esac\n${body}\n`, { mode: 0o755 });
  says(join(tools, "node"), `case "$*" in --version) echo "\${NODE_VERSION:-v24.13.1}" ;; src/verify.ts*) printf 'Agent Verdict\\nforkex VERIFIED\\nforkex %s\\n' "\${VERDICT:-VERIFIED}" ;; *) echo "key \$VIRTAX_API_KEY at \$VIRTAX_API" >>"${log}" ;; esac`);
  for (const name of ["npm", "ssh", "vx", "curl", "sudo", "sha256sum"]) says(join(tools, name), "");
  says(join(base, "scripts/one-host"), 'mkdir -p "$1/.virtax-state" && echo the-key >"$1/.virtax-state/api-key"');
  says(join(base, "scripts/deploy"), "");
  const { status, stdout, stderr } = spawnSync(join(base, "cloud/install"), nodes, { encoding: "utf8", env: { PATH: `${tools}:/usr/bin:/bin`, HOME: home, ...over }, timeout: 20_000 });
  const lines = readFileSync(log, "utf8").split("\n").filter(Boolean);
  return { status, said: stdout + stderr, log: lines, undrained: lines.filter((line) => line.startsWith("vx node undrain")).map((line) => line.split(" ")[3]!) };
};
const three = ["10.10.0.10", "worker-1=ubuntu@10.10.0.21", "worker-2=ubuntu@10.10.0.22", "ubuntu@10.10.0.10"];
test("the installer goes in order, for one server and for several", () => {
  const one = installed(["10.10.0.20"]);
  assert.equal(one.status, 0, one.said);
  inOrder(one.log, ["npm ci", "one-host", "deploy", "node src/live/main.ts --agent forkex", "key the-key at 10.10.0.20", "node src/live/main.ts --rollback once", "node src/verify.ts --brief"]);
  assert.equal(one.log.some((line) => /^(vx|ssh|curl) /.test(line)), false);
  const several = installed(three);
  assert.equal(several.status, 0, several.said);
  inOrder(several.log, ["ubuntu@10.10.0.21 true", "ubuntu@10.10.0.22 true", "ubuntu@10.10.0.10 true", "one-host", "deploy", "vx node drain worker-1", "vx node drain worker-2", "node src/live/main.ts --agent forkex", "node src/live/main.ts --rollback once", "vx node undrain worker-1", "vx node undrain worker-2"]);
});
test("the installer brings back every worker it drained, whatever fails after that", () => {
  for (const over of [{ FAILS: "node src/live/main.ts --agent*" }, { FAILS: "node src/live/main.ts --rollback*" }, { FAILS: "node src/verify.ts*" }, { VERDICT: "UNVERIFIED" }, { KILLS: "node src/live/main.ts --agent*" }] as Record<string, string>[]) {
    const { status, undrained } = installed(three, over);
    assert.notEqual(status, 0, JSON.stringify(over));
    assert.deepEqual(undrained, ["worker-1", "worker-2"], JSON.stringify(over));
  }
  // A drain that fails may have begun, and those after it have not.
  assert.deepEqual(installed(three, { FAILS: "vx node drain worker-1" }).undrained, ["worker-1"]);
  const stuck = installed(three, { FAILS: "vx node undrain worker-1" });
  assert.deepEqual(stuck.undrained, ["worker-1", "worker-2"]);
  assert.match(stuck.said, /worker-1 still takes no machines[\s\S]*vx node undrain worker-1/);
});
test("the installer fails when a worker stays drained, and keeps the status of what failed before that", () => {
  for (const worker of ["worker-1", "worker-2"]) {
    const { status, undrained } = installed(three, { FAILS: `vx node undrain ${worker}` });
    assert.deepEqual([status, undrained], [1, ["worker-1", "worker-2"]]);
  }
  const both = installed(three, { FAILS: "node src/live/main.ts --agent*", ALSO_FAILS: "vx node undrain worker-1" });
  assert.deepEqual([both.status, both.undrained], [7, ["worker-1", "worker-2"]]);
});
test("the installer stops at the first step that fails", () => {
  for (const [FAILS, never] of [["npm ci*", "one-host"], ["ssh *", "one-host"], ["one-host*", "deploy"], ["deploy*", "node src/live"]] as const) {
    const { status, log } = installed(three, { FAILS });
    assert.equal(status, FAILS === "ssh *" || FAILS === "npm ci*" || FAILS === "one-host*" || FAILS === "deploy*" ? 7 : 0);
    assert.equal(log.some((line) => line.startsWith(never)), false, FAILS);
  }
  const unlike = installed(["10.10.0.20"], { NODE_VERSION: "v20.0.0", FAILS: "sha256sum*" });
  assert.notEqual(unlike.status, 0);
  assert.equal(unlike.log.some((line) => /^(sudo|npm)/.test(line)), false);
});

// What each server gets
const prepare = (args: string[], over: Record<string, string> = {}): { status: number | null; stdout: string; stderr: string; log: string; etc: string } => {
  const base = join(scratch, `prepare-${++count}`), etc = join(base, "etc"), tools = join(base, "bin"), kvm = join(base, "kvm"), log = join(base, "log");
  for (const each of [join(etc, "sysctl.d"), join(etc, "netplan"), tools]) mkdirSync(each, { recursive: true });
  for (const each of [kvm, log]) writeFileSync(each, "");
  const says = (name: string, body: string): void => writeFileSync(join(tools, name), `#!/bin/bash\necho "${name} $*" >>"${log}"\n${body}\n`, { mode: 0o755 });
  says("systemctl", 'case "$*" in "is-active --quiet forkex-end.timer") [ -z "${ENDLESS:-}" ] ;; "is-active --quiet apt"*) exit 3 ;; "show "*) [ "$(grep -c "systemctl show" "' + log + '")" -gt "${UPDATING:-0}" ] && echo inactive || echo activating ;; esac');
  says("uname", 'echo "${KERNEL:-7.0.0-1004-aws}"');
  says("ip", `case "$*" in *route*) echo "default via 10.10.0.1 dev ens5 proto dhcp src 10.10.0.10 metric 100" ;; *) [ -z "\${NO_ADDRESS:-}" ] && [ -e "${etc}/netplan/60-forkex.yaml" ] && echo "2: ens5    inet 10.10.0.11/24 scope global" ;; esac`);
  for (const name of ["cloud-init", "snap", "sysctl", "netplan", "modprobe", "sleep"]) says(name, "");
  const copy = join(base, "prepare");
  writeFileSync(copy, readFileSync(join(root, "cloud/prepare"), "utf8").replaceAll("/etc/", `${etc}/`).replaceAll("/dev/kvm", over["KVM"] ?? kvm));
  const { status, stdout, stderr } = spawnSync("bash", [copy, ...args], { encoding: "utf8", env: { PATH: `${tools}:/usr/bin:/bin`, ...over } });
  return { status, stdout, stderr, log: readFileSync(log, "utf8"), etc };
};
test("a server's updates are held off for good, after one that runs has ended", () => {
  const { status, stdout, stderr, log, etc } = prepare(["aws", "worker"], { UPDATING: "3" });
  assert.equal(status, 0, stderr);
  assert.equal(stdout, "ens5\n");
  // One that runs is "activating" to systemd, and `is-active` says no to that.
  assert.ok(log.split("\n").filter((line) => line === "sleep 5").length >= 2, log);
  assert.match(log, /systemctl stop apt-daily\.timer apt-daily-upgrade\.timer[\s\S]*sleep 5\n[\s\S]*systemctl mask apt-daily\.timer apt-daily-upgrade\.timer apt-daily\.service apt-daily-upgrade\.service unattended-upgrades\.service/);
  assert.equal(readFileSync(join(etc, "sysctl.d/61-rp-filter.conf"), "utf8"), "net.ipv4.conf.all.rp_filter = 2\n");
  assert.equal(existsSync(join(etc, "netplan/60-forkex.yaml")), false);
});
test("an update that doesn't end stops the preparation, and is not interrupted", () => {
  const { status, stderr, log } = prepare(["aws", "worker"], { UPDATING: "100000" });
  assert.equal(status, 1);
  assert.match(stderr, /BLOCKED: Ubuntu's own update still runs after 10 minutes, and was left to finish/);
  assert.doesNotMatch(log, /systemctl (mask|kill|stop .*service)/);
});
test("the ingress node's second address is written where a restart finds it", () => {
  const { status, stderr, etc } = prepare(["aws", "control", "10.10.0.11/24"]);
  assert.equal(status, 0, stderr);
  assert.equal(readFileSync(join(etc, "netplan/60-forkex.yaml"), "utf8"), "network:\n  version: 2\n  ethernets:\n    ens5:\n      addresses: [10.10.0.11/24]\n");
});
test("a server is refused that has no end, an old kernel, no KVM or no second address", () => {
  for (const [args, over, said] of [
    [["aws", "worker"], { ENDLESS: "1" }, "this server has no time at which it ends"],
    [["aws", "worker"], { KERNEL: "6.8.0-1021-aws" }, "kernel 6.8.0-1021-aws is older than 6.17"],
    [["gcp", "worker"], { KVM: join(scratch, "none") }, `no ${join(scratch, "none")}: this server offers no nested virtualization`],
    [["aws", "control", "10.10.0.11/24"], { NO_ADDRESS: "1" }, "the address 10.10.0.11/24 did not come up on ens5"],
  ] as [string[], Record<string, string>, string][]) {
    const { status, stderr } = prepare(args, over);
    assert.equal(status, 1);
    assert.equal(stderr.trim(), `BLOCKED: ${said}`);
  }
});
test("a server is prepared, and Virtax installed, for nothing that is empty", () => {
  for (const args of [["", "worker"], ["azure", "worker"], ["aws", ""], ["aws", "control", ""], ["aws", "control", " "], ["aws", "control", "\t"], ["aws", "control", "\n"], ["aws", "control", " \t\r\n"]]) {
    const { status, stderr, log } = prepare(args, { ENDLESS: "1" });
    assert.deepEqual([status, log], [1, ""], JSON.stringify(args));
    assert.match(stderr, /^BLOCKED: .*(aws or gcp|worker or control|second address is empty)/);
  }
  for (const nodes of [[""], [" "], ["\t"], ["\n"], [" \t\r\n"], ["10.10.0.10", "\t\n"], ["10.10.0.10", ""], ["10.10.0.10", "worker-1=ubuntu@10.10.0.21", " "]]) {
    const { status, said, log } = installed(nodes);
    assert.deepEqual([status, log], [1, []], JSON.stringify(nodes));
    assert.match(said, /an address is empty/);
  }
});
test("Google Cloud ends its servers itself, so no timer is asked for there", () => assert.equal(prepare(["gcp", "worker"], { ENDLESS: "1" }).status, 0));
