//   cloud/forkex-cloud price  aws|gcp [--workers N] [--hours H] [--metal] [--on-demand]
//   cloud/forkex-cloud up     aws|gcp [--workers N] [--hours H] [--metal] [--on-demand] [--yes]
//   cloud/forkex-cloud status
//   cloud/forkex-cloud down   [ID] [--yes]
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { type Cloud, disk, dollars, perHour, type Plan, priceOf, problems, read, servers, size, type Wish, wrongRemovals } from "./plan.ts";

const help = `forkex-cloud: Virtax and Forkex on servers of your own on AWS or Google Cloud, for a few hours

  forkex-cloud price aws|gcp   what it would cost
  forkex-cloud up aws|gcp      make it, after a question
  forkex-cloud status          what there is
  forkex-cloud down [ID]       remove it, and show that nothing is left

  --workers N    1 is one server that is everything, and the cheapest. 2 to 4 share a bucket. Default 1
  --hours H      1 to 12. Every server ends by itself after that. Default 2
  --metal        AWS only: the kind of server that Virtax tests there, at about ten times the price
  --on-demand    Google Cloud only: servers that Google won't take back. The default is spot
  --yes          don't ask

It uses the account that \`aws\` (AWS_PROFILE) or \`gcloud\` (its project) is set to, and needs OpenTofu (\`tofu\`).
FORKEX_CLOUD_HOME    where keys and state are kept. Default ~/.forkex-cloud
FORKEX_CLOUD_CALLER  the one IPv4 address that is let in. Default the one this computer is seen under
FORKEX_CLOUD_ZONE    the zone, such as us-central1-b, when the usual one has no room`;

/** Something the person can put right. It is shown without a stack. */
class Stop extends Error {}
const root = resolve(import.meta.dirname, ".."), home = resolve(process.env["FORKEX_CLOUD_HOME"] ?? join(homedir(), ".forkex-cloud"));
process.umask(0o077);
// A Ctrl-C goes to the running program too. OpenTofu then ends in order and writes down what it made, so this waits.
let stopped = false;
process.on("SIGINT", () => { stopped = true; });
/** Waits, and gives up when a Ctrl-C came in the meantime. */
async function pause(ms: number): Promise<void> {
  await sleep(ms);
  if (stopped) throw new Stop("stopped");
}

interface Options { cwd?: string; env?: Record<string, string>; input?: string | Buffer; show?: boolean }
function run(program: string, args: string[], { cwd, env, input, show = false }: Options = {}): string {
  const { status, signal, error, stdout, stderr } = spawnSync(program, args, {
    cwd, env: { ...process.env, ...env }, input, maxBuffer: 1 << 28, stdio: [input === undefined ? (show ? "inherit" : "ignore") : "pipe", show ? "inherit" : "pipe", show ? "inherit" : "pipe"],
  });
  if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") throw new Stop(`${program} isn't installed, or isn't on the PATH`);
  if (error) throw error;
  if (status !== 0) throw new Stop(`${program} ${args.find((arg) => !arg.startsWith("-")) ?? ""} failed${signal ? ` (${signal})` : ""}${show ? ", as shown above" : `:\n${stderr.toString().trim()}`}`);
  return show ? "" : stdout.toString();
}

/** What `up` keeps, so that `down` acts on the same account, whatever is set by then. */
interface Kept extends Wish { id: string; region: string; zone: string; caller: string; account: string; profile?: string; ends?: string }
const folder = (id: string): string => join(home, id);
const write = (path: string, content: string | object): void => writeFileSync(path, typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`, { mode: 0o600 });
const kept = (): Kept[] => !existsSync(home) ? [] : readdirSync(home).sort().filter((id) => existsSync(join(home, id, "kept.json"))).map((id) => JSON.parse(readFileSync(join(home, id, "kept.json"), "utf8")) as Kept);

const aws = (region: string, profile: string | undefined, ...args: string[]): any => JSON.parse(run("aws", [...args, "--region", region, "--output", "json", "--no-cli-pager"], profile ? { env: { AWS_PROFILE: profile } } : {}) || "null");
const gcloud = (project: string, ...args: string[]): any => JSON.parse(run("gcloud", [...args, "--project", project, "--format", "json", "--quiet"]) || "null");
/** What OpenTofu needs to act as the same account. The token goes to it alone, and is never shown. */
const asAccount = ({ cloud, profile }: Kept): Record<string, string> => cloud === "aws" ? (profile ? { AWS_PROFILE: profile } : {}) : { GOOGLE_OAUTH_ACCESS_TOKEN: run("gcloud", ["auth", "print-access-token", "--quiet"]).trim() };
const whoami = (region: string, profile?: string): string => aws(region, profile, "sts", "get-caller-identity").Account;

function wishOf(cloud: string | undefined, values: { workers: string; hours: string; metal: boolean; "on-demand": boolean }): Wish {
  if (cloud !== "aws" && cloud !== "gcp") throw new Stop("which cloud: aws or gcp?");
  const whole = (name: string, text: string, most: number): number => {
    if (!/^\d{1,3}$/.test(text) || Number(text) < 1 || Number(text) > most) throw new Stop(`--${name} takes a whole number from 1 to ${most}`);
    return Number(text);
  };
  if (values.metal && cloud !== "aws") throw new Stop("--metal is for AWS. On Google Cloud, Virtax tests servers with nested virtualization, which is what this makes");
  if (values["on-demand"] && cloud !== "gcp") throw new Stop("--on-demand is for Google Cloud. On AWS every server is on demand");
  return { cloud, workers: whole("workers", values.workers, 4), hours: whole("hours", values.hours, 12), metal: values.metal, spot: cloud === "gcp" && !values["on-demand"] };
}

function offer(wish: Wish, zone: string, caller?: string): string {
  const { cloud, workers, hours, metal, spot } = wish, price = perHour(wish), { bucketGBMonth, source } = priceOf(cloud);
  const lines = [`On ${cloud === "aws" ? "AWS" : "Google Cloud"}, in ${zone}:`];
  for (const { type, count, role } of servers(wish)) {
    const { vcpus, memory } = size(cloud, type);
    lines.push(`  ${count} ${spot ? "spot " : ""}server${count > 1 ? "s" : ""} ${type} (${vcpus} vCPUs, ${memory} GB, ${disk} GB disk): ${role}`);
  }
  lines.push(`  a network of its own, where SSH and the Virtax API answer ${caller ? caller.replace("/32", "") : "your address"} only`);
  if (workers > 1) lines.push("  a private bucket for the pool, and an account for the workers that can use nothing else");
  lines.push("", `Price: ${dollars(price)} an hour, ${dollars(price * hours)} for ${hours} hour${hours > 1 ? "s" : ""}, as listed on ${read}${spot ? ". Spot prices change daily" : ""}`);
  lines.push(`  (${source})`, `  Traffic out of the cloud${workers > 1 ? `, the bucket's requests and what it holds (${dollars(bucketGBMonth)} a GB each month)` : ""} is charged on top.`);
  if (cloud === "aws" && !metal) lines.push("", "Virtax does not test this kind of server. On AWS it tests metal servers only, which --metal gives. This one runs", "Virtax's machines inside a virtual server, which AWS offers and Virtax calls \"not a setup we test\".");
  if (spot) lines.push("", "Google may take a spot server back at any time, and everything on it is then gone.");
  lines.push("", `Every server is removed by itself ${hours} hour${hours > 1 ? "s" : ""} after its start, with its disk, also when this computer is off.`);
  lines.push(workers > 1 ? "The network, the account and the bucket stay until `down`. The bucket goes on costing money." : "The network stays until `down`, and costs nothing.");
  lines.push("Ubuntu's automatic updates are held off on the servers, as they restart Virtax while it runs.");
  return lines.join("\n");
}

async function sure(question: string, yes: boolean): Promise<boolean> {
  if (yes) return true;
  if (!process.stdin.isTTY) throw new Stop("nobody can answer the question here. Add --yes to go on without it");
  const lines = createInterface({ input: process.stdin, output: process.stdout }), quit = new AbortController();
  lines.on("SIGINT", () => quit.abort());
  try { return /^y(es)?$/i.test((await lines.question(`\n${question} [y/N] `, { signal: quit.signal })).trim()); } catch { return false; } finally { lines.close(); }
}

async function callersAddress(): Promise<string> {
  const given = process.env["FORKEX_CLOUD_CALLER"] ?? await fetch("https://checkip.amazonaws.com", { signal: AbortSignal.timeout(10_000) }).then((answer) => answer.text()).then((text) => text.trim(), () => "what checkip.amazonaws.com says");
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(given) || given === "0.0.0.0") throw new Stop(`${given} isn't an IPv4 address. Set FORKEX_CLOUD_CALLER to the one that is let in`);
  return `${given}/32`;
}

/** What the account allows, asked before anything is made. It only reads. */
function look(wish: Wish): { account: string; profile?: string; region: string; zone: string; image: string } {
  const { region } = priceOf(wish.cloud), wanted = process.env["FORKEX_CLOUD_ZONE"];
  if (wanted && !(wanted.startsWith(region) && /^-?[a-f]$/.test(wanted.slice(region.length)))) throw new Stop(`FORKEX_CLOUD_ZONE has to be in ${region}, where the prices are for`);
  const types = servers(wish);
  if (wish.cloud === "gcp") {
    const project = run("gcloud", ["config", "get", "project", "--quiet"]).trim();
    if (!project) throw new Stop("gcloud has no project. Set one with `gcloud config set project`");
    const on = (gcloud(project, "services", "list", "--enabled") as { config: { name: string } }[]).map(({ config }) => config.name);
    const off = ["compute.googleapis.com", ...(wish.workers > 1 ? ["iam.googleapis.com", "storage.googleapis.com"] : [])].filter((name) => !on.includes(name));
    if (off.length > 0) throw new Stop(`the project ${project} has these services off. Turn them on with:\n  gcloud services enable ${off.join(" ")} --project ${project}`);
    return { account: project, region, zone: wanted ?? `${region}-a`, image: "ubuntu-os-cloud/ubuntu-2604-lts-amd64" };
  }
  const profile = process.env["AWS_PROFILE"], ask = (...args: string[]): any => aws(region, profile, ...args), account = whoami(region, profile);
  const limit: number = ask("service-quotas", "get-service-quota", "--service-code", "ec2", "--quota-code", "L-1216C47A").Quota.Value;
  const running = (ask("ec2", "describe-instances", "--filters", "Name=instance-state-name,Values=pending,running").Reservations as { Instances: { InstanceType: string; InstanceLifecycle?: string; CpuOptions: { CoreCount: number; ThreadsPerCore: number } }[] }[]).flatMap(({ Instances }) => Instances);
  const used = running.filter((each) => /^[acdhimrtz]\d/.test(each.InstanceType) && !each.InstanceLifecycle).reduce((sum, { CpuOptions }) => sum + CpuOptions.CoreCount * CpuOptions.ThreadsPerCore, 0);
  const needed = types.reduce((sum, { type, count }) => sum + count * size("aws", type).vcpus, 0);
  if (used + needed > limit) throw new Stop(`this needs ${needed} vCPUs. The account may run ${limit} in ${region}, and ${used} are in use.\nAsk for more at https://${region}.console.aws.amazon.com/servicequotas/home/services/ec2/quotas/L-1216C47A`);
  const features: string[] = ask("ec2", "describe-instance-types", "--instance-types", types[0]!.type).InstanceTypes[0].ProcessorInfo.SupportedFeatures ?? [];
  if (!wish.metal && !features.includes("nested-virtualization")) throw new Stop(`AWS offers no nested virtualization on ${types[0]!.type} in ${region}`);
  const offered = types.map(({ type }) => (ask("ec2", "describe-instance-type-offerings", "--location-type", "availability-zone", "--filters", `Name=instance-type,Values=${type}`).InstanceTypeOfferings as { Location: string }[]).map(({ Location }) => Location));
  const zone = offered[0]!.filter((each) => offered.every((list) => list.includes(each)) && (!wanted || each === wanted)).sort()[0];
  if (!zone) throw new Stop(`AWS doesn't offer ${types.map(({ type }) => type).join(" and ")} in ${wanted ?? `one zone of ${region}`}`);
  const image: string | undefined = ask("ssm", "get-parameters", "--names", "/aws/service/canonical/ubuntu/server/26.04/stable/current/amd64/hvm/ebs-gp3/ami-id").Parameters[0]?.Value;
  if (!image) throw new Stop(`AWS names no image of Ubuntu 26.04 in ${region}`);
  return { account, ...(profile ? { profile } : {}), region, zone, image };
}

const tofu = (cwd: string, args: string[], env: Record<string, string> = {}, show = true): string => {
  const plugins = join(home, "plugins");
  mkdirSync(plugins, { recursive: true });
  return run("tofu", args, { cwd, show, env: { TF_PLUGIN_CACHE_DIR: plugins, TF_IN_AUTOMATION: "1", TF_INPUT: "0", ...env } });
};
const planned = (cwd: string): Plan => JSON.parse(tofu(cwd, ["show", "-json", "plan"], {}, false)) as Plan;

/** Virtax's provider. OpenTofu's registry doesn't have it, so it comes from its own releases, checked against their sums. */
async function provider(): Promise<string> {
  const version = "0.1.21", target = `${process.platform}_${process.arch === "x64" ? "amd64" : process.arch}`, name = `terraform-provider-virtaxinstall_${version}_${target}.zip`;
  const sum = ({
    linux_amd64: "06e6c2501315e25a456326cca1c8481bfdd868e27e7474c1ddcf7282eea13a39", linux_arm64: "94a663a9c442d2c7323487926cc15654f1ec093c52cc9d107b8e111294955ed1",
    darwin_amd64: "b76aee16094911fa7df86661be1d2d953eb085f5499d58681e213d37245a101e", darwin_arm64: "e7dccc01d962342e63a6483abdb76776fef52285a70ef4ae125c0f617c5567f6",
  } as Record<string, string>)[target];
  if (!sum) throw new Stop(`Virtax's provider has no build for ${target}`);
  const mirror = join(home, "mirror"), file = join(mirror, "registry.opentofu.org/boxd-sh/virtaxinstall", name);
  if (existsSync(file)) return mirror;
  const answer = await fetch(`https://github.com/boxd-sh/terraform-provider-virtaxinstall/releases/download/v${version}/${name}`, { signal: AbortSignal.timeout(120_000) });
  if (!answer.ok) throw new Stop(`Virtax's provider could not be had: ${answer.status}`);
  const bytes = Buffer.from(await answer.arrayBuffer());
  if (createHash("sha256").update(bytes).digest("hex") !== sum) throw new Stop("Virtax's provider isn't the one that was released: its checksum differs");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.part`, bytes);
  renameSync(`${file}.part`, file);
  return mirror;
}

interface Server { name: string; public: string; private: string; second: string }

async function up(wish: Wish, yes: boolean): Promise<void> {
  for (let at = home; at !== dirname(at); at = dirname(at)) if (existsSync(join(at, ".git"))) throw new Stop(`${home} is inside the git repository ${at}, and keys don't belong there. Set FORKEX_CLOUD_HOME to another folder`);
  for (const [program, flag] of [["tofu", "version"], ["ssh", "-V"], ["git", "--version"]] as const) run(program, [flag]);
  const release = process.env["VIRTAX_VERSION"] ?? /VIRTAX_VERSION:-([\d.]+)/.exec(readFileSync(join(root, "scripts/one-host"), "utf8"))![1]!;
  if (!/^\d+\.\d+\.\d+$/.test(release)) throw new Stop("VIRTAX_VERSION has to be three numbers with dots between, such as 0.1.26");
  const source = run("git", ["-C", root, "rev-parse", "--short", "HEAD"]).trim();
  const caller = await callersAddress(), { image, ...where } = look(wish);
  console.log(`${offer(wish, where.zone, caller)}\n\nIt installs Virtax ${release} and Forkex as of commit ${source}, in ${wish.cloud === "aws" ? `the AWS account of the profile ${where.profile ?? "default"}` : `the project ${where.account}`}.`);
  if (!await sure("Make it?", yes)) return void console.log("Nothing was made.");

  const id = randomBytes(4).toString("hex"), at = folder(id), keep: Kept = { id, ...wish, ...where, caller };
  mkdirSync(join(at, "cluster"), { recursive: true });
  for (const each of [home, at]) chmodSync(each, 0o700);
  write(join(at, "kept.json"), keep);
  cpSync(join(root, "cloud", wish.cloud), join(at, "servers"), { recursive: true });
  cpSync(join(root, "cloud/cluster"), join(at, "cluster"), { recursive: true });
  run("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", `forkex-cloud-${id}`, "-f", join(at, "key")]);
  const [worker, control] = servers(wish);
  write(join(at, "servers/terraform.tfvars.json"), {
    id, region: where.region, zone: where.zone, image, workers: wish.workers, worker_type: worker!.type, control_type: control?.type ?? "", disk, hours: wish.hours, caller,
    ssh_public_key: readFileSync(`${join(at, "key")}.pub`, "utf8").trim(), ...(wish.cloud === "aws" ? { nested: !wish.metal } : { project: where.account, spot: wish.spot }),
  });
  let making = false;
  try {
    const mirror = await provider(), env = asAccount(keep), made = join(at, "servers"), cluster = join(at, "cluster");
    tofu(cluster, ["init", `-plugin-dir=${mirror}`], {}, false);
    tofu(made, ["init"], env, false);
    tofu(made, ["plan", "-out=plan"], env, false);
    const wrong = problems(planned(made), wish, id, caller);
    if (wrong.length > 0) throw new Stop(`the plan is not what was said:\n${wrong.map((each) => `  ${each}`).join("\n")}`);
    making = true;
    const ends = new Date(Date.now() + wish.hours * 3_600_000 + 120_000).toISOString();
    write(join(at, "kept.json"), { ...keep, ends });
    console.log(`\nMaking it, as ${id}. To remove it at any time: cloud/forkex-cloud down ${id}\n`);
    tofu(made, ["apply", "plan"], env);
    const list = JSON.parse(tofu(made, ["output", "-json", "servers"], {}, false)) as Server[], pool = JSON.parse(tofu(made, ["output", "-json", "pool"], {}, false)) as object | null;
    await install(at, wish, list, pool, release);
    const front = list.find(({ name }) => name === "control") ?? list[0]!;
    console.log(`
It runs. A fork and a rollback ended VERIFIED.

  ssh -F ${join(at, "ssh")} worker-0                                    the server, with the repository in ~/forkex
  ssh -F ${join(at, "ssh")} -N -L 7400:${front.private}:7400 worker-0    in another terminal: the API, inside SSH
  export VIRTAX_API=127.0.0.1 VIRTAX_API_KEY=$(cat ${join(at, "api-key")})

The API also answers this computer at ${front.public}, without TLS, so the key can be read on the way.
Automatic updates of Ubuntu are held off on the servers.
Every server ends by itself at about ${when(ends)}. To remove everything now: cloud/forkex-cloud down ${id}`);
  } catch (error) {
    if (!making) {
      rmSync(at, { recursive: true, force: true });
      throw new Stop(`${(error as Error).message}\nNothing was made.`);
    }
    throw new Stop(`${(error as Error).message}\n\nIt did not finish, and what was made costs money: ${dollars(perHour(wish))} an hour, until the servers end by themselves.\nRemove it with: cloud/forkex-cloud down ${id}`);
  }
}

const when = (time: string): string => new Date(time).toLocaleString("en-CA", { dateStyle: "short", timeStyle: "long" });

async function install(at: string, wish: Wish, list: Server[], pool: object | null, release: string): Promise<void> {
  const file = join(at, "ssh"), repository = "forkex";
  write(file, list.map(({ name, public: address }) => `Host ${name}\n  HostName ${address}\n`).join("") + `Host *\n  User ubuntu\n  IdentityFile "${join(at, "key")}"\n  IdentitiesOnly yes\n  UserKnownHostsFile "${join(at, "known_hosts")}"\n  StrictHostKeyChecking accept-new\n  ConnectTimeout 10\n  ServerAliveInterval 15\n`);
  const over = (name: string, command: string, options: Options = {}): string => run("ssh", ["-F", file, name, command], options);
  const cards: (Omit<Server, "public"> & { card: string })[] = [];
  for (const { name, private: address, second } of list) {
    console.log(`\nPreparing ${name}`);
    for (let left = 60; ; left--) {
      try { over(name, "true"); break; } catch (error) { if (left === 0) throw error; await pause(5_000); }
    }
    const said = over(name, `sudo bash -s -- ${wish.cloud} ${name === "control" ? "control" : "worker"} ${second}`, { input: readFileSync(join(root, "cloud/prepare")) });
    const card = said.trim().split("\n").at(-1) ?? "";
    if (!/^[\w.-]+$/.test(card)) throw new Stop(`${name} names no network card`);
    cards.push({ name, private: address, second, card });
  }
  const cluster = join(at, "cluster");
  write(join(cluster, "terraform.tfvars.json"), { release, servers: cards, pool });
  tofu(cluster, ["apply", "-auto-approve"], {}, false);
  over("worker-0", "mkdir -p virtax-one && cat >virtax-one/cluster.toml", { input: tofu(cluster, ["output", "-raw", "file"], {}, false) });
  const tar = join(at, "source.tar");
  run("git", ["-C", root, "archive", "--format=tar", "-o", tar, "HEAD"]);
  over("worker-0", `rm -rf ${repository} && mkdir ${repository} && tar -xf - -C ${repository}`, { input: readFileSync(tar) });
  rmSync(tar);
  const front = list.find(({ name }) => name === "control") ?? list[0]!;
  const others = list.filter(({ name }) => name !== "worker-0").map(({ name, private: address }) => name === "control" ? `ubuntu@${address}` : `${name}=ubuntu@${address}`);
  // With several servers the installer goes from the first to the others with this computer's key, which stays here: an
  // agent that lives only as long as the installation answers for it.
  const line = `VIRTAX_VERSION=${release} ${repository}/cloud/install ${front.private} ${others.join(" ")}`;
  console.log("\nInstalling Virtax and Forkex");
  if (others.length === 0) over("worker-0", line, { show: true });
  else run("ssh-agent", ["sh", "-c", 'ssh-add -q "$1" && exec ssh -A -F "$2" worker-0 "$3"', "sh", join(at, "key"), file, line], { show: true });
  write(join(at, "api-key"), over("worker-0", "cat virtax-one/.virtax-state/api-key"));
}

/** Everything in the cloud that carries the id. A question that fails is thrown: it must never look like an empty list. */
function labelled({ id, cloud, region, account, profile, workers }: Kept): string[] {
  const name = `forkex-cloud-${id}`;
  if (cloud === "aws") {
    const ask = (...args: string[]): any => aws(region, profile, ...args);
    const instances = (ask("ec2", "describe-instances", "--filters", `Name=tag:forkex-cloud,Values=${id}`).Reservations as { Instances: { InstanceId: string; InstanceType: string; State: { Name: string } }[] }[]).flatMap(({ Instances }) => Instances);
    const tags = ask("ec2", "describe-tags", "--filters", "Name=key,Values=forkex-cloud", `Name=value,Values=${id}`).Tags as { ResourceId: string; ResourceType: string }[];
    return [
      ...instances.filter(({ State }) => State.Name !== "terminated").map((each) => `server ${each.InstanceId} (${each.InstanceType}, ${each.State.Name})`),
      ...tags.filter(({ ResourceType }) => ResourceType !== "instance").map((each) => `${each.ResourceType} ${each.ResourceId}`),
      ...(ask("iam", "list-roles").Roles as { RoleName: string }[]).filter(({ RoleName }) => RoleName === name).map(() => `role ${name}`),
      ...(ask("iam", "list-instance-profiles").InstanceProfiles as { InstanceProfileName: string }[]).filter(({ InstanceProfileName }) => InstanceProfileName === name).map(() => `instance profile ${name}`),
      ...(ask("s3api", "list-buckets").Buckets as { Name: string }[]).filter(({ Name }) => Name === name).map(() => `bucket ${name}`),
    ];
  }
  interface Thing { name?: string; email?: string; status?: string; labels?: Record<string, string> }
  const ask = (...args: string[]): Thing[] => gcloud(account, ...args) ?? [];
  const mine = (kind: string, found: Thing[]): string[] => found.filter((each) => each.labels?.["forkex-cloud"] === id || [each.name, each.email].some((text) => text?.startsWith(name))).map((each) => `${kind} ${each.name ?? each.email}${kind === "server" ? ` (${each.status})` : ""}`);
  return [
    ...mine("server", ask("compute", "instances", "list")), ...mine("disk", ask("compute", "disks", "list")), ...mine("firewall rule", ask("compute", "firewall-rules", "list")),
    ...mine("subnetwork", ask("compute", "networks", "subnets", "list")), ...mine("network", ask("compute", "networks", "list")),
    ...(workers > 1 ? [...mine("bucket", ask("storage", "buckets", "list")), ...mine("service account", ask("iam", "service-accounts", "list").map(({ email = "" }) => ({ email })))] : []),
  ];
}

function status(): void {
  const all = kept();
  if (all.length === 0) console.log(`Nothing is kept in ${home}.`);
  for (const each of all) {
    console.log(`${each.id}  ${each.cloud}, ${each.zone}, ${each.workers} worker${each.workers > 1 ? "s" : ""}, ${dollars(perHour(each))} an hour${each.ends ? `, ends by itself at about ${when(each.ends)}` : ""}`);
    const left = labelled(each);
    console.log(left.length > 0 ? left.map((line) => `  ${line}`).join("\n") : `  nothing in the cloud carries this id. Forget it with: cloud/forkex-cloud down ${each.id}`);
  }
}

async function down(wanted: string | undefined, yes: boolean): Promise<void> {
  const all = kept(), each = wanted ? all.find(({ id }) => id === wanted) : all[0];
  if (wanted && !each) throw new Stop(`${wanted} isn't one of those in ${home}`);
  if (!each) return void console.log(`Nothing is kept in ${home}, so there is nothing to remove.`);
  if (!wanted && all.length > 1) throw new Stop(`which one: ${all.map(({ id }) => id).join(", ")}?`);
  const { id, cloud, region, account, profile } = each, at = folder(id), made = join(at, "servers");
  if (cloud === "aws" && whoami(region, profile) !== account) throw new Stop(`the profile ${profile ?? "default"} is now another AWS account than the one ${id} was made in. Nothing was removed`);
  if (existsSync(join(made, "terraform.tfstate"))) {
    const env = asAccount(each);
    tofu(made, ["init"], env, false);
    tofu(made, ["plan", "-destroy", "-out=plan"], env, false);
    const plan = planned(made), wrong = wrongRemovals(plan, id);
    if (wrong.length > 0) throw new Stop(`this would touch more than ${id}, so nothing was removed:\n${wrong.map((line) => `  ${line}`).join("\n")}`);
    const going = (plan.resource_changes ?? []).filter(({ change }) => change.actions.includes("delete"));
    if (going.length > 0) {
      console.log(`This removes, with everything on it:\n${going.map(({ address }) => `  ${address}`).join("\n")}`);
      if (!await sure("Remove it?", yes)) return void console.log("Nothing was removed.");
      try { tofu(made, ["apply", "plan"], env); } catch (error) { throw new Stop(`${(error as Error).message}\nSome of it is left. Run this again: cloud/forkex-cloud down ${id}`); }
    }
  }
  // AWS goes on listing what is gone for a little while.
  let left = labelled(each);
  for (let tries = 12; left.length > 0 && tries > 0; tries--) { await pause(Number(process.env["FORKEX_CLOUD_WAIT"] ?? 10_000)); left = labelled(each); }
  if (left.length > 0) throw new Stop(`these still carry ${id}:\n${left.map((line) => `  ${line}`).join("\n")}\nRun this again: cloud/forkex-cloud down ${id}`);
  rmSync(at, { recursive: true, force: true });
  console.log(`Nothing that carries ${id} is left on ${cloud === "aws" ? "AWS" : "Google Cloud"}. Its keys and state are removed from this computer too.`);
}

try {
  const { values, positionals: [command, subject, ...rest] } = parseArgs({ allowPositionals: true, options: {
    workers: { type: "string", default: "1" }, hours: { type: "string", default: "2" }, metal: { type: "boolean", default: false }, "on-demand": { type: "boolean", default: false },
    yes: { type: "boolean", default: false }, help: { type: "boolean", default: false },
  } });
  if (rest.length > 0) throw new Stop(`${rest.join(" ")} means nothing here`);
  if (values.help || command === undefined) console.log(help);
  else if (command === "price") { const wish = wishOf(subject, values); console.log(offer(wish, priceOf(wish.cloud).region)); }
  else if (command === "up") await up(wishOf(subject, values), values.yes);
  else if (command === "status") status();
  else if (command === "down") await down(subject, values.yes);
  else throw new Stop(`${command} isn't one of price, up, status and down`);
} catch (error) {
  const known = error instanceof Stop || (error as { code?: string }).code?.startsWith("ERR_PARSE_ARGS");
  console.error(known ? (error as Error).message : error);
  process.exitCode = 1;
}
