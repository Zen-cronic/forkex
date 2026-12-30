// The installer for AWS and Google Cloud, without either. Errors that cost money or open a door come first: each plan
// is broken in one way at a time, and has to be refused. With OpenTofu at hand, the plans are the real ones, rendered
// against stand-in values:
//   FORKEX_CLOUD_HOME=~/.forkex-cloud node --test test/cloud.test.ts
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {} from "../cloud/main.ts"; // it runs as a program, and this has it type-checked
import { type Change, disk, hourly, perHour, type Plan, problems, servers, type Wish, wrongRemovals } from "../cloud/plan.ts";

const root = join(import.meta.dirname, ".."), scratch = mkdtempSync(join(tmpdir(), "forkex-cloud-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
const id = "a1b2c3d4", caller = "203.0.113.7/32", publicKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIqLP0nVGPbDtu8Z0G1h1XQfYx6p6zJ8b1hT5i5d3r8q stand-in";
const wish = (over: Partial<Wish> & Pick<Wish, "cloud">): Wish => ({ workers: 1, hours: 2, metal: false, spot: over.cloud === "gcp", ...over });
const layouts: Record<string, Wish> = {
  "one server on AWS": wish({ cloud: "aws" }), "two workers on AWS": wish({ cloud: "aws", workers: 2 }), "one metal server on AWS": wish({ cloud: "aws", metal: true, hours: 1 }),
  "one spot server on Google Cloud": wish({ cloud: "gcp" }), "one server on demand on Google Cloud": wish({ cloud: "gcp", spot: false }), "two workers on Google Cloud": wish({ cloud: "gcp", workers: 2, hours: 3 }),
};

// Plans by hand: only what is judged
const created = (type: string, name: string, after: Record<string, unknown>): Change => ({ type, address: `${type}.${name}`, change: { actions: ["create"], after } });
function byHand(wish: Wish): Plan {
  const tags_all = { "forkex-cloud": id }, name = `forkex-cloud-${id}`, all: Change[] = [];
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
    : [created("google_compute_network", "cluster", { name }), created("google_compute_firewall", "caller", { name: `${name}-caller`, direction: "INGRESS", source_ranges: [caller], allow: [{ protocol: "tcp", ports: ["22", "7400"] }] })]);
  return { resource_changes: all, output_changes: { servers: { after_sensitive: false } } };
}

// Plans by OpenTofu
const given = process.env["FORKEX_CLOUD_HOME"], hasTofu = given !== undefined && spawnSync("tofu", ["version"]).status === 0;
const skip = hasTofu ? false : "needs OpenTofu on the PATH, and FORKEX_CLOUD_HOME";
const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(AWS|GOOGLE|CLOUDSDK|TF)_/.test(name)));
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
      id, workers: wish.workers, worker_type: worker!.type, control_type: control?.type ?? "", disk, hours: wish.hours, caller, ssh_public_key: publicKey,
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
    assert.deepEqual(problems(plan(wish), wish, id, caller), []);
    for (const [what, { only, spoil, said }] of Object.entries(faults)) {
      if (only && only !== wish.cloud) continue;
      const spoilt = plan(wish);
      spoil(spoilt);
      assert.match(problems(spoilt, wish, id, caller).join("\n"), said, what);
    }
  });
}
test("a server without nested virtualization is refused, except a metal one", () => {
  for (const each of [layouts["one server on AWS"]!, layouts["one spot server on Google Cloud"]!]) {
    const plan = byHand(each);
    server(plan)["cpu_options"] = server(plan)["advanced_machine_features"] = [];
    assert.match(problems(plan, each, id, caller).join(), /has no nested virtualization/);
  }
  const metal = layouts["one metal server on AWS"]!, plan = byHand(metal);
  server(plan)["cpu_options"] = [];
  assert.deepEqual(problems(plan, metal, id, caller), []);
});
test("the caller has to be one address", () => { for (const block of ["0.0.0.0/0", "203.0.113.0/24", ""]) assert.match(problems(byHand(layouts["one server on AWS"]!), layouts["one server on AWS"]!, id, block).join(), /isn't a single address/); });

test("a removal may only remove, and only what carries the id", () => {
  const gone = (type: string, before: Record<string, unknown>, actions = ["delete"]): Change => ({ type, address: `${type}.x`, change: { actions, before } });
  const mine = gone("aws_vpc", { tags_all: { "forkex-cloud": id } });
  assert.deepEqual(wrongRemovals({ resource_changes: [mine, gone("google_compute_network", { name: `forkex-cloud-${id}` }), gone("aws_iam_role_policy", {}), gone("aws_vpc", {}, ["no-op"])] }, id), []);
  for (const each of [gone("aws_vpc", { tags_all: { "forkex-cloud": "another" } }), gone("aws_vpc", { tags_all: null }), gone("google_compute_network", { name: "default" }), gone("google_compute_network", { name: `forkex-cloud-${id}5` }), gone("aws_db_instance", { tags_all: { "forkex-cloud": id } }), gone("aws_vpc", { tags_all: { "forkex-cloud": id } }, ["update"])])
    assert.equal(wrongRemovals({ resource_changes: [mine, each] }, id).length, 1);
});

test("the price is the servers', their disks' and their addresses'", () => {
  const near = (one: number, other: number): void => assert.ok(Math.abs(one - other) < 0.0005, `${one} is not ${other}`);
  near(perHour(layouts["one server on AWS"]!), 0.37484 + (60 * 0.08) / 730 + 0.005);
  near(perHour(layouts["one spot server on Google Cloud"]!), 0.116512 + 60 * 0.000136986 + 0.0025);
  near(perHour(layouts["two workers on AWS"]!), 2 * hourly("aws", "c8i.2xlarge", false, 60) + hourly("aws", "t3.medium", false, 60));
});

test("the script that ends a server on AWS sets a timer for its hours from now, that systemd takes", { skip }, () => {
  const units = join(scratch, "units"), tools = join(scratch, "units-bin"), log = join(scratch, "units.log");
  for (const each of [units, tools]) mkdirSync(each);
  writeFileSync(join(tools, "systemctl"), `#!/bin/bash\necho "$*" >>"${log}"\n`, { mode: 0o755 });
  const script = String(server(byTofu(layouts["one server on AWS"]!))["user_data"]).replaceAll("/etc/systemd/system", units), before = Math.floor(Date.now() / 1000);
  const { status, stderr } = spawnSync("bash", ["-s"], { input: script, encoding: "utf8", env: { PATH: `${tools}:/usr/bin:/bin` } });
  assert.equal(status, 0, stderr);
  const timer = readFileSync(join(units, "forkex-end.timer"), "utf8"), at = Number(/^OnCalendar=@(\d+)$/m.exec(timer)![1]);
  assert.ok(at >= before + 7200 && at <= before + 7260, timer);
  assert.match(timer, /^Persistent=true$/m);
  assert.equal(readFileSync(log, "utf8"), "daemon-reload\nenable --now forkex-end.timer\n");
  const analyzed = spawnSync("systemd-analyze", ["calendar", `@${at}`], { encoding: "utf8" });
  if (!analyzed.error) assert.match(analyzed.stdout, /Next elapse/);
});

// The cluster file
const cluster = (list: object[], pool: object | null): string => {
  const at = module("cluster", `-plugin-dir=${join(given!, "mirror")}`);
  writeFileSync(join(at, "terraform.tfvars.json"), JSON.stringify({ release: "0.1.26", servers: list, pool }));
  tofu(at, "apply", "-auto-approve");
  return tofu(at, "output", "-raw", "file");
};
const settings = (toml: string): string[] => { let table = ""; return toml.split("\n").flatMap((line) => { if (line.startsWith("[")) table = line; return line && !line.startsWith("[") ? [`${table} ${line}`] : []; }).sort(); };
/** The address that scripts/deploy finds, by the command in that script. */
const deploysAt = (toml: string): string => {
  const command = /address=\$\((sed -n '.*') "\$directory\/cluster\.toml"\)/.exec(readFileSync(join(root, "scripts/deploy"), "utf8"))![1]!;
  return spawnSync("bash", ["-c", command], { input: toml, encoding: "utf8" }).stdout.trim();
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

// The command, with stand-ins for every program that reaches out
const apiKey = "the-api-key-of-this-cluster", bin = join(scratch, "bin");
mkdirSync(bin);
for (const [name, body] of Object.entries({
  tofu: `echo "tofu $*" >>"$LOG"
case "$*" in
  "plan -destroy"*) echo destroy >"$STATE/kind" ;;
  plan*) echo create >"$STATE/kind" ;;
  "show -json plan") sed "s/${id}/$(basename "$(dirname "$PWD")")/g" "$STATE/$(cat "$STATE/kind").json" ;; # with the id that was drawn
  "apply plan") touch terraform.tfstate; [ "$(cat "$STATE/kind")" = create ] || touch "$STATE/gone"; [ -z "\${APPLY_FAILS:-}" ] || { echo "no room" >&2; exit 1; } ;;
  "output -json servers") echo '[{"name":"worker-0","public":"198.51.100.4","private":"10.10.0.20","second":""}]' ;;
  "output -json pool") echo null ;;
  "output -raw file") echo '[cluster]' ;;
esac`,
  aws: `echo "aws $*" >>"$LOG"
case "$*" in
  *get-caller-identity*) echo "{\\"Account\\":\\"\${ACCOUNT:-one}\\"}" ;;
  *get-service-quota*) echo '{"Quota":{"Value":32}}' ;;
  *Name=tag:forkex-cloud*) [ -z "\${LISTING_FAILS:-}" ] || { echo "denied" >&2; exit 1; }
    state=running; [ ! -e "$STATE/gone" ] || state=\${AFTER:-terminated}; echo "{\\"Reservations\\":[{\\"Instances\\":[{\\"InstanceId\\":\\"i-1\\",\\"InstanceType\\":\\"c8i.2xlarge\\",\\"State\\":{\\"Name\\":\\"$state\\"}}]}]}" ;;
  *describe-instances*) echo '{"Reservations":[]}' ;;
  *"describe-instance-types "*) echo '{"InstanceTypes":[{"ProcessorInfo":{"SupportedFeatures":["nested-virtualization"]}}]}' ;;
  *describe-instance-type-offerings*) echo '{"InstanceTypeOfferings":[{"Location":"us-east-1b"},{"Location":"us-east-1a"}]}' ;;
  *get-parameters*) echo '{"Parameters":[{"Value":"ami-0123456789abcdef0"}]}' ;;
  *describe-tags*) if [ -e "$STATE/gone" ]; then echo '{"Tags":[{"ResourceId":"i-1","ResourceType":"instance"}]}'; else echo '{"Tags":[{"ResourceId":"vpc-1","ResourceType":"vpc"}]}'; fi ;;
  *list-roles*) echo '{"Roles":[{"RoleName":"someone-elses"}]}' ;;
  *list-instance-profiles*) echo '{"InstanceProfiles":[]}' ;;
  *list-buckets*) echo '{"Buckets":[]}' ;;
esac`,
  ssh: `echo "ssh $*" >>"$LOG"
case "$*" in *"sudo bash"*) cat >/dev/null; echo ens5 ;; *"cat virtax-one"*) echo ${apiKey} ;; *cloud/install*) [ -z "\${INSTALL_FAILS:-}" ] || exit 1 ;; *"tar -xf"*|*"cat >"*) cat >/dev/null ;; esac`,
  git: `case "$*" in *rev-parse*) echo abc1234 ;; *archive*) while [ $# -gt 0 ]; do [ "$1" != -o ] || echo tar >"$2"; shift; done ;; esac`,
})) writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });

let count = 0;
function box(): { home: string; state: string; run: (args: string[], over?: Record<string, string>) => { status: number | null; said: string; log: string[] } } {
  const base = join(scratch, `run-${++count}`), home = join(base, "home"), state = join(base, "state"), log = join(base, "log");
  const target = `${process.platform}_${process.arch === "x64" ? "amd64" : process.arch}`, mirror = join(home, "mirror/registry.opentofu.org/boxd-sh/virtaxinstall");
  for (const each of [state, mirror]) mkdirSync(each, { recursive: true });
  writeFileSync(join(mirror, `terraform-provider-virtaxinstall_0.1.21_${target}.zip`), "");
  return { home, state, run: (args, over = {}) => {
    writeFileSync(log, "");
    const { status, stdout, stderr } = spawnSync(process.execPath, [join(root, "cloud/main.ts"), ...args], {
      encoding: "utf8", input: "", timeout: 60_000, env: { ...clean, PATH: `${bin}:${process.env["PATH"]}`, FORKEX_CLOUD_HOME: home, FORKEX_CLOUD_CALLER: "203.0.113.7", FORKEX_CLOUD_WAIT: "1", AWS_PROFILE: "stand-in", STATE: state, LOG: log, ...over },
    });
    return { status, said: stdout + stderr, log: readFileSync(log, "utf8").split("\n").filter(Boolean) };
  } };
}
const answers = (state: string, name: string, plan: Plan): void => writeFileSync(join(state, `${name}.json`), JSON.stringify(plan));
const ids = (home: string): string[] => readdirSync(home).filter((name) => /^[0-9a-f]{8}$/.test(name));
const made = (over: Record<string, string> = {}) => {
  const each = box();
  answers(each.state, "create", byHand(layouts["one server on AWS"]!));
  answers(each.state, "destroy", { resource_changes: [{ type: "aws_vpc", address: "aws_vpc.cluster", change: { actions: ["delete"], before: { tags_all: { "forkex-cloud": id } } } }] });
  return { ...each, up: each.run(["up", "aws", "--yes"], over) };
};
const mode = (path: string): string => (statSync(path).mode & 0o777).toString(8);

test("up says the price and what isn't tested, makes it, installs it, and keeps its secrets to itself", () => {
  const { home, up } = made(), [drawn] = ids(home);
  assert.equal(up.status, 0, up.said);
  assert.ok(drawn);
  for (const line of [/Price: \$0\.386 an hour, \$0\.773 for 2 hours, as listed on \d{4}-\d\d-\d\d/, /Virtax does not test this kind of server/, /removed by itself 2 hours after its start/, /automatic updates are held off/i, /answer 203\.0\.113\.7 only/, new RegExp(`forkex-cloud down ${drawn}`)]) assert.match(up.said, line);
  assert.doesNotMatch(up.said, new RegExp(apiKey));
  assert.doesNotMatch(up.said, /PRIVATE KEY/);
  const at = join(home, drawn);
  assert.deepEqual([home, at].map(mode), ["700", "700"]);
  assert.deepEqual(["key", "api-key", "kept.json", "servers/terraform.tfvars.json", "ssh"].map((name) => mode(join(at, name))), Array(5).fill("600"));
  const steps = ["tofu plan", "tofu show", "tofu apply plan", "sudo bash", "tofu apply -auto-approve", "cat >virtax-one/cluster.toml", "tar -xf", "cloud/install 10.10.0.20", "cat virtax-one/.virtax-state/api-key"];
  assert.deepEqual(steps.map((step) => up.log.findIndex((line) => line.includes(step))).map((at, i, all) => at >= 0 && (i === 0 || at > all[i - 1]!)), steps.map(() => true), up.log.join("\n"));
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
test("up says how to remove what a failure left, wherever it fails", () => {
  for (const over of ["APPLY_FAILS", "INSTALL_FAILS"]) {
    const { home, up } = made({ [over]: "1" }), [drawn] = ids(home);
    assert.equal(up.status, 1);
    assert.match(up.said, new RegExp(`costs money: \\$0\\.386 an hour[\\s\\S]*Remove it with: cloud/forkex-cloud down ${drawn}`));
  }
});
test("--metal stops at the account's limit of vCPUs, before the question", () => {
  const { home, run } = box(), { status, said, log } = run(["up", "aws", "--metal", "--yes"]);
  assert.equal(status, 1);
  assert.match(said, /needs 48 vCPUs\. The account may run 32 in us-east-1, and 0 are in use/);
  assert.deepEqual([ids(home), log.filter((line) => /plan|apply/.test(line))], [[], []]);
});
test("up refuses to keep keys inside a git repository", () => assert.match(box().run(["up", "aws", "--yes"], { FORKEX_CLOUD_HOME: join(root, "cloud/keys") }).said, /inside the git repository .* keys don't belong there/));
test("what makes no sense is refused in words", () => {
  const { run } = box();
  for (const [args, said] of [[["up", "azure"], /which cloud/], [["price", "aws", "--hours", "0"], /--hours takes a whole number from 1 to 12/], [["price", "aws", "--hours", "100"], /from 1 to 12/], [["price", "aws", "--workers", "1.5"], /--workers takes/], [["price", "gcp", "--metal"], /--metal is for AWS/], [["price", "aws", "--on-demand"], /--on-demand is for Google Cloud/], [["destroy"], /isn't one of/], [["up", "aws", "--region", "x"], /--region/]] as [string[], RegExp][]) {
    const { status, said: heard } = run(args);
    assert.equal(status, 1, args.join(" "));
    assert.match(heard, said);
    assert.doesNotMatch(heard, /\n\s+at /);
  }
});

test("down removes it, looks again, and forgets it", () => {
  const { home, run } = made(), [drawn] = ids(home), { status, said, log } = run(["down", "--yes"]);
  assert.equal(status, 0, said);
  assert.match(said, new RegExp(`Nothing that carries ${drawn} is left on AWS`));
  assert.ok(log.findLastIndex((line) => line.includes("describe-tags")) > log.findIndex((line) => line === "tofu apply plan"));
  assert.deepEqual(ids(home), []);
});
test("down fails while anything is left, and keeps what it needs to go on", () => {
  const { home, run } = made(), { status, said } = run(["down", "--yes"], { AFTER: "running" });
  assert.equal(status, 1);
  assert.match(said, /these still carry [0-9a-f]{8}:\n {2}server i-1 \(c8i\.2xlarge, running\)/);
  assert.equal(ids(home).length, 1);
});
test("down never takes a question that failed for an empty list", () => {
  const { home, run } = made(), { status, said } = run(["down", "--yes"], { LISTING_FAILS: "1" });
  assert.equal(status, 1);
  assert.match(said, /denied/);
  assert.doesNotMatch(said, /Nothing that carries/);
  assert.equal(ids(home).length, 1);
});
test("down touches nothing in another account, and nothing that isn't labelled", () => {
  const other = made(), wrong = other.run(["down", "--yes"], { ACCOUNT: "two" });
  assert.equal(wrong.status, 1);
  assert.match(wrong.said, /another AWS account/);
  assert.deepEqual(wrong.log.filter((line) => line.startsWith("tofu")), []);
  const each = made();
  answers(each.state, "destroy", { resource_changes: [{ type: "aws_vpc", address: "aws_vpc.theirs", change: { actions: ["delete"], before: { tags_all: {} } } }] });
  const { status, said, log } = each.run(["down", "--yes"]);
  assert.equal(status, 1);
  assert.match(said, /would touch more than[\s\S]*aws_vpc\.theirs doesn't carry the label/);
  assert.equal(log.includes("tofu apply plan"), false);
});
test("down asks before it removes, and status shows what there is", () => {
  const { home, run } = made(), [drawn] = ids(home);
  assert.match(run(["down"]).said, /This removes[\s\S]*aws_vpc\.cluster[\s\S]*nobody can answer/);
  assert.match(run(["status"]).said, new RegExp(`${drawn}  aws, us-east-1a, 1 worker, \\$0\\.386 an hour, ends by itself at about .*\\n  server i-1`));
});

// What each server gets
const prepare = (args: string[], over: Record<string, string> = {}): { status: number | null; stdout: string; stderr: string; log: string; etc: string } => {
  const base = join(scratch, `prepare-${++count}`), etc = join(base, "etc"), tools = join(base, "bin"), kvm = join(base, "kvm"), log = join(base, "log");
  for (const each of [join(etc, "sysctl.d"), join(etc, "netplan"), tools]) mkdirSync(each, { recursive: true });
  for (const each of [kvm, log]) writeFileSync(each, "");
  const says = (name: string, body: string): void => writeFileSync(join(tools, name), `#!/bin/bash\necho "${name} $*" >>"${log}"\n${body}\n`, { mode: 0o755 });
  says("systemctl", 'case "$*" in "is-active --quiet forkex-end.timer") [ -z "${ENDLESS:-}" ] ;; is-active*) [ "$(grep -c "$*" "' + log + '")" -lt "${UPDATING:-0}" ] ;; esac');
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
  assert.match(log, /systemctl stop apt-daily\.timer apt-daily-upgrade\.timer[\s\S]*(sleep 5\n[\s\S]*)+systemctl mask --now apt-daily\.timer apt-daily-upgrade\.timer apt-daily\.service apt-daily-upgrade\.service unattended-upgrades\.service/);
  assert.equal(readFileSync(join(etc, "sysctl.d/61-rp-filter.conf"), "utf8"), "net.ipv4.conf.all.rp_filter = 2\n");
  assert.equal(existsSync(join(etc, "netplan/60-forkex.yaml")), false);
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
test("Google Cloud ends its servers itself, so no timer is asked for there", () => assert.equal(prepare(["gcp", "worker"], { ENDLESS: "1" }).status, 0));
