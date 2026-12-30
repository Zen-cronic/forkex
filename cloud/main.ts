//   cloud/forkex-cloud price  aws|gcp [--workers N] [--hours H] [--metal] [--on-demand]
//   cloud/forkex-cloud up     aws|gcp [--workers N] [--hours H] [--metal] [--on-demand] [--yes]
//   cloud/forkex-cloud status
//   cloud/forkex-cloud down   [ID] [--yes]
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { type Cloud, disk, dollars, perHour, type Plan, priceOf, problems, read, servers, size, type Wish, wrongRemovals } from "./plan.ts";

const help = `forkex-cloud: Virtax and Forkex on servers of your own on AWS or Google Cloud, for a few hours

  forkex-cloud price aws|gcp   what it would cost
  forkex-cloud up aws|gcp      make it, after a question
  forkex-cloud status          what there is
  forkex-cloud down [ID]       remove it, and show that nothing is left

  --workers N    1 is one server that is everything, and the cheapest. 2 to 4 share a bucket. Default 1
  --hours H      1 to 12. Every server is set to end by itself after that. Default 2
  --metal        AWS only: the kind of server that Virtax tests there, at about ten times the price
  --on-demand    Google Cloud only: servers that Google won't take back. The default is spot
  --yes          don't ask

It uses the account that \`aws\` (AWS_PROFILE) or \`gcloud\` (its project) is set to, and needs OpenTofu (\`tofu\`).
FORKEX_CLOUD_HOME    where keys and state are kept. Default ~/.forkex-cloud
FORKEX_CLOUD_CALLER  the one IPv4 address that is let in. Default the one this computer is seen under
FORKEX_CLOUD_ZONE    the zone, such as us-central1-b, when the usual one has no room`;

/** Something the person can put right. It is shown without a stack. */
class Stop extends Error {}
/** Where a path really is, with its links followed, also when the end of it isn't there yet. */
const really = (path: string): string => existsSync(path) || path === dirname(path) ? realpathSync(path) : join(really(dirname(path)), basename(path));
const root = resolve(import.meta.dirname, ".."), home = really(resolve(process.env["FORKEX_CLOUD_HOME"] ?? join(homedir(), ".forkex-cloud")));
const wait = Number(process.env["FORKEX_CLOUD_WAIT"] ?? 10_000);
process.umask(0o077);
// A Ctrl-C goes to the running program too. OpenTofu then ends in order and writes down what it made, so this waits.
let stopped = false;
process.on("SIGINT", () => { stopped = true; });
/** Waits, and gives up when a Ctrl-C came. One that comes while a program runs is only heard of here. */
async function pause(ms = 0): Promise<void> {
  await sleep(ms);
  await new Promise(setImmediate);
  if (stopped) throw new Stop("stopped");
}

interface Options { cwd?: string; env?: Record<string, string | undefined>; input?: string | Buffer; show?: boolean }
function run(program: string, args: string[], { cwd, env, input, show = false }: Options = {}): string {
  const { status, signal, error, stdout, stderr } = spawnSync(program, args, {
    cwd, env: { ...process.env, ...env }, input, maxBuffer: 1 << 28, stdio: [input === undefined ? (show ? "inherit" : "ignore") : "pipe", show ? "inherit" : "pipe", show ? "inherit" : "pipe"],
  });
  if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") throw new Stop(`${program} isn't installed, or isn't on the PATH`);
  if (error) throw error;
  if (status !== 0) throw new Stop(`${program} ${args.find((arg) => !arg.startsWith("-")) ?? ""} failed${signal ? ` (${signal})` : ""}${show ? ", as shown above" : `:\n${stderr.toString().trim()}`}`);
  return show ? "" : stdout.toString();
}

/** What `up` keeps, so that `down` acts on the same account, whatever is set by then. `ends` is there once it was checked. */
interface Kept extends Wish { id: string; region: string; zone: string; caller: string; account: string; profile?: string; ends?: string }
const folder = (id: string): string => join(home, id);
/** Writes a file whole or not at all, as another command may be reading it. */
function write(path: string, content: string | object): void {
  writeFileSync(`${path}.part`, typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`, { mode: 0o600 });
  renameSync(`${path}.part`, path);
}
const kept = (): Kept[] => !existsSync(home) ? [] : readdirSync(home).sort().filter((id) => existsSync(join(home, id, "kept.json"))).map((id) => JSON.parse(readFileSync(join(home, id, "kept.json"), "utf8")) as Kept);

type Env = Record<string, string | undefined>;
/**
 * The credentials that `aws`, `gcloud` and OpenTofu all act with, once `hold` has taken them. A profile that is changed
 * after that changes nothing. They are in memory and in the environment of those programs only, and are never shown.
 */
let acting: Env = {};
const aws = (region: string, profile: string | undefined, ...args: string[]): any => JSON.parse(run("aws", [...args, "--region", region, "--output", "json", "--no-cli-pager"], { env: { ...(profile ? { AWS_PROFILE: profile } : {}), ...acting } }) || "null");
const gcloud = (project: string, ...args: string[]): any => JSON.parse(run("gcloud", [...args, "--project", project, "--format", "json", "--quiet"], { env: acting }) || "null");
function credentials({ cloud, profile }: Kept): Env {
  if (cloud === "gcp") {
    const token = run("gcloud", ["auth", "print-access-token", "--quiet"]).trim();
    return { GOOGLE_OAUTH_ACCESS_TOKEN: token, CLOUDSDK_AUTH_ACCESS_TOKEN: token };
  }
  const text = run("aws", ["configure", "export-credentials", "--format", "process"], profile ? { env: { AWS_PROFILE: profile } } : {});
  let given: { AccessKeyId?: string; SecretAccessKey?: string; SessionToken?: string } = {};
  try { given = JSON.parse(text); } catch { /* the error would quote them */ }
  if (!given.AccessKeyId || !given.SecretAccessKey) throw new Stop(`aws gave no credentials for the profile ${profile ?? "default"}`);
  return { AWS_ACCESS_KEY_ID: given.AccessKeyId, AWS_SECRET_ACCESS_KEY: given.SecretAccessKey, AWS_SESSION_TOKEN: given.SessionToken, AWS_PROFILE: undefined, AWS_DEFAULT_PROFILE: undefined };
}
const whoami = (region: string, profile?: string): string => aws(region, profile, "sts", "get-caller-identity").Account;
/** An empty list from another account would look like nothing being left. */
function sameAccount({ id, cloud, region, account, profile }: Kept): void {
  if (cloud === "aws" ? whoami(region, profile) === account : gcloud(account, "compute", "project-info", "describe").name === account) return;
  throw new Stop(cloud === "aws" ? `the profile ${profile ?? "default"} is another AWS account now than the one of ${id}` : `Google Cloud answers for another project than ${account}, the one of ${id}`);
}
/** Takes the credentials for a deployment, if they are its account's. If not, those from before stay. */
function hold(kept: Kept): void {
  const before = acting;
  acting = credentials(kept);
  try { sameAccount(kept); } catch (error) { acting = before; throw error; }
}

/**
 * Takes a deployment for this process alone, for as long as it lives, or says that another has it. The system holds the
 * lock and lets go of it when the process ends, killed or not, so none is ever left behind.
 */
const locks: DatabaseSync[] = [];
function take(id: string): boolean {
  const lock = new DatabaseSync(join(folder(id), "lock"), { timeout: 0 });
  try { lock.exec("BEGIN EXCLUSIVE"); } catch (error) {
    lock.close();
    if ((error as { errcode?: number }).errcode === 5) return false;
    throw error;
  }
  locks.push(lock);
  return true;
}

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
  lines.push("", `Every server is set to end by itself ${hours} hour${hours > 1 ? "s" : ""} after its start, with its disk, also when this computer is off.`, "`up` checks that on each one, and removes one where it can't.");
  if (cloud === "aws") lines.push("On AWS the server's own first start sets that. If it never runs, the server goes on, and costs money, until `up` or `down` removes it.");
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

/** OpenTofu, without anything set for it elsewhere: a workspace, a folder or an argument would move the state or change the plan. */
const tofu = (cwd: string, args: string[], env: Env = {}, show = true): string => {
  const plugins = join(home, "plugins"), others = Object.fromEntries(Object.keys(process.env).filter((name) => /^(TF|TOFU|GOOGLE)_/.test(name)).map((name) => [name, undefined]));
  mkdirSync(plugins, { recursive: true });
  return run("tofu", args, { cwd, show, env: { ...others, TF_PLUGIN_CACHE_DIR: plugins, TF_IN_AUTOMATION: "1", TF_INPUT: "0", ...env } });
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

/** Draws an id and makes its folder. One that is there already is another deployment's, so another id is drawn. */
function claim(): string {
  mkdirSync(home, { recursive: true });
  for (;;) {
    const id = randomBytes(4).toString("hex");
    try { mkdirSync(folder(id)); return id; } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
}

interface Server { name: string; public: string; private: string; second: string }

async function up(wish: Wish, yes: boolean): Promise<void> {
  for (let at = home; at !== dirname(at); at = dirname(at)) if (existsSync(join(at, ".git"))) throw new Stop(`${home} is inside the git repository ${at}, and keys don't belong there. Set FORKEX_CLOUD_HOME to another folder`);
  for (const [program, flag] of [["tofu", "version"], ["ssh", "-V"], ["git", "--version"]] as const) run(program, [flag]);
  const release = process.env["VIRTAX_VERSION"] ?? /VIRTAX_VERSION:-([\d.]+)/.exec(readFileSync(join(root, "scripts/one-host"), "utf8"))![1]!;
  if (!/^\d+\.\d+\.\d+$/.test(release)) throw new Stop("VIRTAX_VERSION has to be three numbers with dots between, such as 0.1.26");
  const commit = run("git", ["-C", root, "rev-parse", "HEAD"]).trim();
  const caller = await callersAddress(), { image, ...where } = look(wish);
  console.log(`${offer(wish, where.zone, caller)}\n\nIt installs Virtax ${release} and Forkex as of commit ${commit.slice(0, 7)}, in ${wish.cloud === "aws" ? `the AWS account of the profile ${where.profile ?? "default"}` : `the project ${where.account}`}.`);
  if (!await sure("Make it?", yes)) return void console.log("Nothing was made.");

  const id = claim(), at = folder(id), made = join(at, "servers"), cluster = join(at, "cluster"), source = join(at, "source"), keep: Kept = { id, ...wish, ...where, caller };
  let making = false;
  const ends = new Map<string, number>();
  try {
    for (const each of [home, at]) chmodSync(each, 0o700);
    if (!take(id)) throw new Stop(`another process is at work on ${id}`);
    write(join(at, "kept.json"), keep);
    mkdirSync(source);
    await pause();
    // Everything comes from the commit that was shown, whatever is checked out by now.
    run("git", ["-C", root, "archive", "--format=tar", "-o", join(at, "source.tar"), commit]);
    run("tar", ["-xf", join(at, "source.tar"), "-C", source, "cloud"]);
    cpSync(join(source, "cloud", wish.cloud), made, { recursive: true });
    cpSync(join(source, "cloud/cluster"), cluster, { recursive: true });
    run("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", `forkex-cloud-${id}`, "-f", join(at, "key")]);
    const [worker, control] = servers(wish);
    write(join(made, "terraform.tfvars.json"), {
      id, region: where.region, zone: where.zone, image, workers: wish.workers, worker_type: worker!.type, control_type: control?.type ?? "", disk, hours: wish.hours, caller,
      ssh_public_key: readFileSync(`${join(at, "key")}.pub`, "utf8").trim(), ...(wish.cloud === "aws" ? { nested: !wish.metal } : { project: where.account, spot: wish.spot }),
    });
    const mirror = await provider();
    hold(keep);
    await pause();
    tofu(cluster, ["init", `-plugin-dir=${mirror}`], {}, false);
    await pause();
    tofu(made, ["init"], acting, false);
    await pause();
    tofu(made, ["plan", "-out=plan"], acting, false);
    const wrong = problems(planned(made), wish, id, caller);
    if (wrong.length > 0) throw new Stop(`the plan is not what was said:\n${wrong.map((each) => `  ${each}`).join("\n")}`);
    sameAccount(keep);
    await pause();
    making = true;
    console.log(`\nMaking it, as ${id}. Ctrl-C stops it after the step under way, and then: cloud/forkex-cloud down ${id}\n`);
    tofu(made, ["apply", "plan"], acting);
    // OpenTofu keeps no output that is null, and one server has no bucket.
    const output = (name: string): unknown => JSON.parse(tofu(made, ["output", "-json", name], {}, false));
    const list = output("servers") as Server[], pool = wish.workers > 1 ? output("pool") as object | null : null;
    if (wish.workers > 1 && !pool) throw new Stop("the bucket for the pool isn't named");
    const over = reach(at, list);
    await checkEnds(keep, list, over, ends);
    const last = new Date(Math.max(...ends.values())).toISOString();
    write(join(at, "kept.json"), { ...keep, ends: last });
    await install(at, wish, list, pool, release, over);
    const front = list.find(({ name }) => name === "control") ?? list[0]!;
    console.log(`
It runs. A fork and a rollback ended VERIFIED.

  ssh -F ${join(at, "ssh")} worker-0                                    the server, with the repository in ~/forkex
  ssh -F ${join(at, "ssh")} -N -L 7400:${front.private}:7400 worker-0    in another terminal: the API, inside SSH
  export VIRTAX_API=127.0.0.1 VIRTAX_API_KEY=$(cat ${join(at, "api-key")})

The API also answers this computer at ${front.public}, without TLS, so the key can be read on the way.
Automatic updates of Ubuntu are held off on the servers.
Every server ends by itself at about ${when(last)}. To remove everything now: cloud/forkex-cloud down ${id}`);
  } catch (error) {
    const { message } = error as Error;
    if (making) throw new Stop(`${message}\n\n${await whatIsLeft(keep, ends)}`);
    rmSync(at, { recursive: true, force: true });
    throw new Stop(`${message}\nNothing was made.`);
  }
}

const when = (time: string | number): string => new Date(time).toLocaleString("en-CA", { dateStyle: "short", timeStyle: "long" });
const attempt = <Result>(what: () => Result): Result | Error => { try { return what(); } catch (error) { return error as Error; } };

type Over = (name: string, command: string, options?: Options) => string;
/** Writes how SSH reaches the servers, and gives back a way to run a command on one. */
function reach(at: string, list: Server[]): Over {
  const file = join(at, "ssh");
  write(file, list.map(({ name, public: address }) => `Host ${name}\n  HostName ${address}\n`).join("") + `Host *\n  User ubuntu\n  IdentityFile "${join(at, "key")}"\n  IdentitiesOnly yes\n  UserKnownHostsFile "${join(at, "known_hosts")}"\n  StrictHostKeyChecking accept-new\n  ConnectTimeout 10\n  ServerAliveInterval 15\n`);
  return (name, command, options = {}) => run("ssh", ["-F", file, name, command], options);
}
/** Asks until a server that starts answers SSH. */
async function answered(ask: () => string): Promise<string> {
  for (let left = 60; ; left--) {
    await pause();
    try { return ask(); } catch (error) { if (left === 0) throw error; await pause(5_000); }
  }
}

/** Puts down when each server ends by itself, from what the server's own timer or Google says. Asks all, then stops if one doesn't. */
async function checkEnds(keep: Kept, list: Server[], over: Over, ends: Map<string, number>): Promise<void> {
  const timer = "timeout 300 cloud-init status --wait >/dev/null 2>&1; if systemctl is-active --quiet forkex-end.timer; then sed -n 's/^OnCalendar=@//p' /etc/systemd/system/forkex-end.timer; else echo none; fi";
  const without: string[] = [], google = keep.cloud === "gcp" ? running(keep) : [];
  for (const { name } of list) {
    if (keep.cloud === "aws") console.log(`Asking ${name} when it ends`);
    let end = google.find((each) => each.name === name)?.end ?? NaN;
    if (keep.cloud === "aws") try { end = 1000 * Number.parseInt(await answered(() => over(name, timer)), 10); } catch (error) { if (stopped) throw error; }
    if (end > Date.now() && end <= Date.now() + keep.hours * 3_600_000 + 600_000) ends.set(name, end);
    else without.push(name);
  }
  await pause();
  if (without.length > 0) throw new Stop(`${without.join(" and ")} named no time at which it ends`);
}

interface Instance { InstanceId: string; State: { Name: string }; Tags?: { Key: string; Value: string }[] }
const label = "forkex-cloud", tag = ({ Tags }: Instance, name: string): string | undefined => Tags?.find(({ Key }) => Key === name)?.Value;
/** The servers that carry the id and are not already going, by the names used here. */
function running({ id, cloud, region, zone, account, profile }: Kept): { name: string; server: string; end?: number }[] {
  const short = (name: string): string => name.replace(`forkex-cloud-${id}-`, "");
  if (cloud === "gcp") {
    const all = gcloud(account, "compute", "instances", "list", "--zones", zone) as { name: string; status: string; labels?: Record<string, string>; creationTimestamp: string; scheduling?: { instanceTerminationAction?: string; maxRunDuration?: { seconds?: string } } }[];
    return all.filter(({ labels, status }) => labels?.[label] === id && status !== "STOPPING").map(({ name, creationTimestamp, scheduling }) => ({
      name: short(name), server: name, ...(scheduling?.instanceTerminationAction === "DELETE" ? { end: Date.parse(creationTimestamp) + 1000 * Number(scheduling.maxRunDuration?.seconds) } : {}),
    }));
  }
  const rows = (aws(region, profile, "ec2", "describe-instances", "--filters", `Name=tag:forkex-cloud,Values=${id}`).Reservations as { Instances: Instance[] }[]).flatMap(({ Instances }) => Instances);
  const found = rows.filter(({ State }) => !["terminated", "shutting-down"].includes(State.Name)).map((each) => ({ name: short(tag(each, "Name") ?? each.InstanceId), server: each.InstanceId }));
  // AWS lists a new server only after a while. OpenTofu has written it down by then.
  const state = join(folder(id), "servers/terraform.tfstate");
  const written = existsSync(state) ? (JSON.parse(readFileSync(state, "utf8")) as { resources?: { type: string; instances: { attributes: { id: string; tags?: Record<string, string> } }[] }[] }).resources ?? [] : [];
  for (const { attributes: { id: server, tags } } of written.filter(({ type }) => type === "aws_instance").flatMap(({ instances }) => instances)) if (!rows.some(({ InstanceId }) => InstanceId === server)) found.push({ name: short(tags?.["Name"] ?? server), server });
  return found;
}

/** The id that a server carries at this moment. One that AWS doesn't know yet is asked for again, for a minute. */
async function carries({ cloud, region, zone, account, profile }: Kept, server: string): Promise<string | undefined> {
  if (cloud === "gcp") return gcloud(account, "compute", "instances", "describe", server, "--zone", zone).labels?.[label];
  for (let left = 6; ; left--) {
    const found = attempt(() => (aws(region, profile, "ec2", "describe-instances", "--instance-ids", server).Reservations as { Instances: Instance[] }[])[0]?.Instances[0]);
    if (found instanceof Error && (left === 0 || !found.message.includes("NotFound"))) throw found;
    const id = found && !(found instanceof Error) ? tag(found, label) : undefined;
    if (id !== undefined || left === 0) return id;
    await sleep(wait);
  }
}

/** After a failure: removes every server of this deployment whose end wasn't checked, and says what there is, what it costs, and how to remove it. */
async function whatIsLeft(keep: Kept, ends: Map<string, number>): Promise<string> {
  attempt(() => hold(keep)); // what `up` began with may have run out by now
  const { id, cloud, region, zone, account, profile } = keep, lines: string[] = [], all = attempt(() => running(keep)), remove = `cloud/forkex-cloud down ${id}`;
  if (all instanceof Error) lines.push(`Which servers run can't be told, and they cost money while they do: ${all.message}`);
  else for (const { name, server } of all.filter((each) => !ends.has(each.name))) {
    let whose: string | undefined | Error;
    try { whose = await carries(keep, server); } catch (error) { whose = error as Error; }
    if (!(whose instanceof Error) && whose !== id) {
      lines.push(`${name} (${server}) has no end that could be confirmed, and was not removed, as it doesn't carry the label ${label}=${id} now.\nIf it is yours, it costs money until you remove it.`);
      continue;
    }
    const gone = whose instanceof Error ? whose : attempt(() => {
      if (cloud === "gcp") return void gcloud(account, "compute", "instances", "delete", server, "--zone", zone);
      const { TerminatingInstances } = aws(region, profile, "ec2", "terminate-instances", "--instance-ids", server) as { TerminatingInstances: { CurrentState: { Name: string } }[] };
      if (!/^(shutting-down|terminated)$/.test(TerminatingInstances[0]?.CurrentState.Name ?? "")) throw new Error("AWS didn't end it");
    });
    lines.push(gone instanceof Error ? `${name} (${server}) runs without an end, and could not be removed: ${gone.message}\nIt costs money until you remove it.` : `${name} had no end that could be confirmed, so it was removed.`);
  }
  const there = attempt(() => labelled(keep));
  if (there instanceof Error) lines.push(`What is left can't be told: ${there.message}`);
  else if (there.length > 0) lines.push(`This is there:\n${there.map((line) => `  ${line}`).join("\n")}`);
  if (ends.size > 0) lines.push(`It costs at most ${dollars(perHour(keep))} an hour while it runs.`, ...[...ends].map(([name, end]) => `${name} ends by itself at about ${when(end)}.`));
  return [...lines, `Remove it all with: ${remove}`].join("\n");
}

async function install(at: string, wish: Wish, list: Server[], pool: object | null, release: string, over: Over): Promise<void> {
  const cards: (Omit<Server, "public"> & { card: string })[] = [], prepare = readFileSync(join(at, "source/cloud/prepare"));
  for (const { name, private: address, second } of list) {
    console.log(`\nPreparing ${name}`);
    await answered(() => over(name, "true"));
    await pause();
    const card = over(name, `sudo bash -s -- ${wish.cloud} ${name === "control" ? "control" : "worker"} ${second}`.trimEnd(), { input: prepare }).trim().split("\n").at(-1) ?? "";
    if (!/^[\w.-]+$/.test(card)) throw new Stop(`${name} names no network card`);
    cards.push({ name, private: address, second, card });
  }
  const cluster = join(at, "cluster");
  await pause();
  write(join(cluster, "terraform.tfvars.json"), { release, servers: cards, pool });
  tofu(cluster, ["apply", "-auto-approve"], {}, false);
  over("worker-0", "mkdir -p virtax-one && cat >virtax-one/cluster.toml", { input: tofu(cluster, ["output", "-raw", "file"], {}, false) });
  over("worker-0", "rm -rf forkex && mkdir forkex && tar -xf - -C forkex", { input: readFileSync(join(at, "source.tar")) });
  const front = list.find(({ name }) => name === "control") ?? list[0]!;
  const others = list.filter(({ name }) => name !== "worker-0").map(({ name, private: address }) => name === "control" ? `ubuntu@${address}` : `${name}=ubuntu@${address}`);
  // With several servers the installer goes from the first to the others with this computer's key, which stays here: an
  // agent that lives only as long as the installation answers for it.
  const line = [`VIRTAX_VERSION=${release}`, "forkex/cloud/install", front.private, ...others].join(" ");
  await pause();
  console.log("\nInstalling Virtax and Forkex");
  if (others.length === 0) over("worker-0", line, { show: true });
  else run("ssh-agent", ["sh", "-c", 'ssh-add -q "$1" && exec ssh -A -F "$2" worker-0 "$3"', "sh", join(at, "key"), join(at, "ssh"), line], { show: true });
  await pause();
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
  const say = (kind: string, found: Thing[]): string[] => found.map((each) => `${kind} ${each.name ?? each.email}${kind === "server" ? ` (${each.status})` : ""}`);
  const byLabel = (kind: string, all: Thing[]): string[] => say(kind, all.filter(({ labels }) => labels?.[label] === id));
  // These have no label. The id in a name ends there, or a "-" or an "@" follows.
  const byName = (kind: string, all: Thing[]): string[] => say(kind, all.filter((each) => new RegExp(`^${name}([-@]|$)`).test(each.name ?? each.email ?? "")));
  return [
    ...byLabel("server", ask("compute", "instances", "list")), ...byLabel("disk", ask("compute", "disks", "list")), ...byName("firewall rule", ask("compute", "firewall-rules", "list")),
    ...byName("subnetwork", ask("compute", "networks", "subnets", "list")), ...byName("network", ask("compute", "networks", "list")),
    ...(workers > 1 ? [...byLabel("bucket", ask("storage", "buckets", "list")), ...byName("service account", ask("iam", "service-accounts", "list").map(({ email = "" }) => ({ email })))] : []),
  ];
}

function status(): void {
  const all = kept();
  if (all.length === 0) console.log(`Nothing is kept in ${home}.`);
  for (const each of all) {
    console.log(`${each.id}  ${each.cloud}, ${each.zone}, ${each.workers} worker${each.workers > 1 ? "s" : ""}, ${dollars(perHour(each))} an hour${each.ends ? `, ends by itself at about ${when(each.ends)}` : ", with no end that was checked"}`);
    const busy = !take(each.id);
    if (!busy) locks.pop()!.close(); // only asked
    const left = attempt(() => { hold(each); return labelled(each); });
    if (left instanceof Error) {
      console.log(`  what there is can't be told: ${left.message}`);
      process.exitCode = 1;
    } else console.log([...left, ...(busy ? ["`up` or `down` is at work on it"] : left.length === 0 ? [`nothing in the cloud carries this id. Forget it with: cloud/forkex-cloud down ${each.id}`] : [])].map((line) => `  ${line}`).join("\n"));
  }
}

async function down(wanted: string | undefined, yes: boolean): Promise<void> {
  const all = kept(), one = wanted ? all.find(({ id }) => id === wanted) : all[0];
  if (wanted && !one) throw new Stop(`${wanted} isn't one of those in ${home}`);
  if (!one) return void console.log(`Nothing is kept in ${home}, so there is nothing to remove.`);
  if (!wanted && all.length > 1) throw new Stop(`which one: ${all.map(({ id }) => id).join(", ")}?`);
  const { id, cloud } = one, at = folder(id), made = join(at, "servers"), state = join(made, "terraform.tfstate");
  if (!take(id)) throw new Stop(`another \`up\` or \`down\` is at work on ${id}. Wait until it has ended, or stop it with Ctrl-C there. Nothing was removed`);
  // Read again, now that nobody else writes it.
  const each = kept().find((other) => other.id === id);
  if (!each) return void console.log(`${id} was removed a moment ago.`);
  /** What a removal would take, after a look at whose it all is. */
  const removal = (): string[] => {
    hold(each);
    try { tofu(made, ["plan", "-destroy", "-out=plan"], acting, false); } catch (error) {
      // OpenTofu locks its state for as long as it lives, also when the `up` that started it was killed.
      if (!/acquiring the state lock/i.test((error as Error).message)) throw error;
      throw new Stop(`OpenTofu is still at work on ${id}, started by a command that has ended since. Nothing was removed.\nWait a minute, and run this again: cloud/forkex-cloud down ${id}`);
    }
    const plan = planned(made), wrong = wrongRemovals(plan, id);
    if (wrong.length > 0) throw new Stop(`this would touch more than ${id}, so nothing was removed:\n${wrong.map((line) => `  ${line}`).join("\n")}`);
    return (plan.resource_changes ?? []).filter(({ change }) => change.actions.includes("delete")).map(({ address }) => address);
  };
  hold(each);
  const known = existsSync(state);
  if (known) {
    tofu(made, ["init"], acting, false);
    const going = removal();
    if (going.length > 0) {
      console.log(`This removes, with everything on it:\n${going.map((address) => `  ${address}`).join("\n")}`);
      if (!await sure("Remove it?", yes)) return void console.log("Nothing was removed.");
      // The question may have waited for hours, so whose it all is gets asked again, right before.
      const more = removal().filter((address) => !going.includes(address));
      if (more.length > 0) throw new Stop(`there is more now than was shown, so nothing was removed: ${more.join(", ")}\nRun this again: cloud/forkex-cloud down ${id}`);
      await pause();
    }
    try { tofu(made, ["apply", "plan"], acting); } catch (error) { throw new Stop(`${(error as Error).message}\nSome of it is left. Run this again: cloud/forkex-cloud down ${id}`); }
  }
  // AWS goes on listing what is gone for a little while.
  let left = labelled(each);
  for (let tries = 12; left.length > 0 && tries > 0; tries--) { await pause(wait); left = labelled(each); }
  if (left.length > 0) throw new Stop(`these still carry ${id}:\n${left.map((line) => `  ${line}`).join("\n")}\nRun this again: cloud/forkex-cloud down ${id}`);
  // The OpenTofu of an `up` that was killed may have gone on, and written down what it made since.
  if (!known && existsSync(state)) throw new Stop(`something was still being made for ${id}. Run this again: cloud/forkex-cloud down ${id}`);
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
