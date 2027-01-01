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
import { type Cloud, disk, dollars, hourly, label, markLabel, perHour, type Plan, priceOf, problems, read, servers, size, type Wish, wrongRemovals } from "./plan.ts";

const help = `forkex-cloud: Virtax and Forkex on servers of your own on AWS or Google Cloud, for a few hours

What it would cost:
  cloud/forkex-cloud price aws
Make it, after a question:
  cloud/forkex-cloud up aws
What there is:
  cloud/forkex-cloud status
Remove it, and show that nothing is left:
  cloud/forkex-cloud down

Google Cloud is \`gcp\` in place of \`aws\`. When there are several, \`down\` takes the ID of one, as \`status\` shows it.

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

/** Refuses a setting that is there and says nothing, as `NAME=$UNSET` makes it. It is never taken for one that wasn't given. */
function filled(...names: string[]): void {
  for (const name of names) if (process.env[name]?.trim() === "") throw new Stop(`${name} is set, and empty. Give it a value, or unset it`);
}

/** Every credential taken so far. Whatever a program says as it fails, none of them is passed on. */
const secrets = new Set<string>();
const hide = (text: string): string => [...secrets].reduce((left, secret) => left.replaceAll(secret, "[hidden]"), text);
interface Options { cwd?: string; env?: Record<string, string | undefined>; input?: string | Buffer; show?: boolean }
function run(program: string, args: string[], { cwd, env, input, show = false }: Options = {}): string {
  const { status, signal, error, stdout, stderr } = spawnSync(program, args, {
    cwd, env: { ...process.env, ...env }, input, maxBuffer: 1 << 28, stdio: [input === undefined ? (show ? "inherit" : "ignore") : "pipe", show ? "inherit" : "pipe", show ? "inherit" : "pipe"],
  });
  if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") throw new Stop(`${program} isn't installed, or isn't on the PATH`);
  if (error) throw error;
  if (status !== 0) throw new Stop(hide(`${program} ${args.find((arg) => !arg.startsWith("-")) ?? ""} failed${signal ? ` (${signal})` : ""}${show ? ", as shown above" : `:\n${stderr.toString().trim()}`}`));
  return show ? "" : stdout.toString();
}

/**
 * What `up` keeps, so that `down` acts on the same account, whatever is set by then. `mark` is drawn by one `up` only, and
 * is on everything that it makes: nothing is removed without it. `ends` is there once it was
 * checked, and `made` once `down` began: the servers that OpenTofu forgets as it removes them.
 */
interface Kept extends Wish { id: string; mark?: string; region: string; zone: string; caller: string; account: string; profile?: string; ends?: string; made?: Recorded[] }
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
    if (!token) throw new Stop("gcloud gave no access token");
    secrets.add(token);
    return { GOOGLE_OAUTH_ACCESS_TOKEN: token, CLOUDSDK_AUTH_ACCESS_TOKEN: token };
  }
  const text = run("aws", ["configure", "export-credentials", "--format", "process"], profile ? { env: { AWS_PROFILE: profile } } : {});
  let given: { AccessKeyId?: string; SecretAccessKey?: string; SessionToken?: string } = {};
  try { given = JSON.parse(text); } catch { /* the error would quote them */ }
  if (!given.AccessKeyId || !given.SecretAccessKey) throw new Stop(`aws gave no credentials for the profile ${profile ?? "default"}`);
  for (const secret of [given.AccessKeyId, given.SecretAccessKey, given.SessionToken]) if (secret) secrets.add(secret);
  return { AWS_ACCESS_KEY_ID: given.AccessKeyId, AWS_SECRET_ACCESS_KEY: given.SecretAccessKey, AWS_SESSION_TOKEN: given.SessionToken, AWS_PROFILE: undefined, AWS_DEFAULT_PROFILE: undefined };
}
const whoami = (region: string, profile?: string): string => aws(region, profile, "sts", "get-caller-identity").Account;
/** An empty list from another account would look like nothing being left. */
function sameAccount({ id, cloud, region, account, profile }: Kept): void {
  if (cloud === "aws" ? whoami(region, profile) === account : gcloud(account, "compute", "project-info", "describe").name === account) return;
  throw new Stop(cloud === "aws" ? `the profile ${profile ?? "default"} is another AWS account now than ${account}, the one of ${id}` : `Google Cloud answers for another project than ${account}, the one of ${id}`);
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
  if (cloud === "aws" && !metal) lines.push("", "Virtax does not list this kind of server as supported. On AWS it supports metal servers, which --metal gives.", "This one runs Virtax's machines inside a virtual server, where Virtax warns that they can stop by themselves.");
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
  const plain: Env = process.stdout.isTTY && process.stderr.isTTY ? {} : { TF_CLI_ARGS: "-no-color" };
  return run("tofu", args, { cwd, show, env: { ...others, ...plain, TF_PLUGIN_CACHE_DIR: plugins, TF_IN_AUTOMATION: "1", TF_INPUT: "0", ...env } });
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
  // SSH's configuration has a meaning of its own for these, also between quotes. What was made is removed without SSH.
  if (/["\\%\r\n]|\$\{/.test(home)) throw new Stop(`SSH would read the name of the folder ${home} as another one. Set FORKEX_CLOUD_HOME to a folder without a double quote, a backslash, a line break, % or \${ in its path`);
  for (let at = home; at !== dirname(at); at = dirname(at)) if (existsSync(join(at, ".git"))) throw new Stop(`${home} is inside the git repository ${at}, and keys don't belong there. Set FORKEX_CLOUD_HOME to another folder`);
  for (const [program, flag] of [["tofu", "version"], ["ssh", "-V"], ["git", "--version"]] as const) run(program, [flag]);
  const release = process.env["VIRTAX_VERSION"] ?? /VIRTAX_VERSION:-([\d.]+)/.exec(readFileSync(join(root, "scripts/one-host"), "utf8"))![1]!;
  if (!/^\d+\.\d+\.\d+$/.test(release)) throw new Stop("VIRTAX_VERSION has to be three numbers with dots between, such as 0.1.26");
  const commit = run("git", ["-C", root, "rev-parse", "HEAD"]).trim();
  const caller = await callersAddress(), { image, ...where } = look(wish);
  console.log(`${offer(wish, where.zone, caller)}\n\nIt installs Virtax ${release} and Forkex as of commit ${commit.slice(0, 7)}, in ${wish.cloud === "aws" ? `the AWS account ${where.account}, which is the profile ${where.profile ?? "default"} now` : `the project ${where.account}`}.`);
  if (!await sure("Make it?", yes)) return void console.log("Nothing was made.");

  const id = claim(), at = folder(id), made = join(at, "servers"), cluster = join(at, "cluster"), source = join(at, "source"), mark = randomBytes(16).toString("hex"), keep: Kept = { id, mark, ...wish, ...where, caller };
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
      id, mark, region: where.region, zone: where.zone, image, workers: wish.workers, worker_type: worker!.type, control_type: control?.type ?? "", disk, hours: wish.hours, caller,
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
    const wrong = problems(planned(made), wish, id, caller, mark);
    if (wrong.length > 0) throw new Stop(`the plan is not what was said:\n${wrong.map((each) => `  ${each}`).join("\n")}`);
    // The same id can have been drawn on another computer.
    const taken = inventory(keep);
    if (taken.length > 0) throw new Stop(`the account already holds things with the id ${id}, which this \`up\` didn't make:\n${taken.map(({ line }) => `  ${line}`).join("\n")}\nRun it again, and it draws another id.`);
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

The server, with the repository in ~/forkex:
  ssh -F ${word(join(at, "ssh"))} worker-0

The API, from this computer. The first line stays open in another terminal:
  ssh -F ${word(join(at, "ssh"))} -N -o ExitOnForwardFailure=yes -L 127.0.0.1:7400:${front.private}:7400 worker-0
  export VIRTAX_API=127.0.0.1 VIRTAX_API_KEY=$(cat ${word(join(at, "api-key"))})
It is gRPC, on port 7400 only, without TLS inside the tunnel. If that port is taken here, ssh says so: put 127.0.0.2 in both lines.
End a program of yours with process.exit(), as cloud/README.md does. Or it may wait for about two minutes at its end.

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

/** One argument for a shell, whatever is in it. */
const word = (text: string): string => /^[\w@%+=:,./-]+$/.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`;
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
  const without: string[] = [], google = keep.cloud === "gcp" ? standing(keep).filter((each) => whose(keep, each) === "ours") : [];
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

// What is there, and whose it is
type Labels = Record<string, string | undefined>;
/** Something in the cloud. `named` is one whose name has the whole id, and `recorded` one that OpenTofu wrote down as made. */
interface Thing { labels: Labels; named?: boolean; recorded?: boolean }
interface Standing extends Thing { server: string; name: string; zone: string; type: string; state: string; spot: boolean; number?: string; end?: number }
/** A server that OpenTofu wrote down, by what the cloud calls it. Google may give its name to another, but not its number. */
interface Recorded { server: string; name: string; number?: string }

/**
 * Whose a thing is. "ours" has the id and the mark of this very `up`, and nothing else may ever be removed. "theirs" has the
 * mark of another one. "doubt" has something to do with this one and no such proof: it is named, and left alone.
 */
function whose({ id, mark }: Kept, { labels: { [label]: theId, [markLabel]: theMark }, named, recorded }: Thing): "ours" | "theirs" | "doubt" | undefined {
  if (mark && theMark === mark) return theId === id ? "ours" : "doubt";
  if (recorded) return "doubt";
  if (theId === undefined ? !named : theId !== id) return undefined;
  return theMark === undefined ? "doubt" : "theirs";
}
type Priced = Pick<Standing, "type" | "spot">;
const rate = ({ cloud }: Kept, { type, spot }: Priced): string => { const price = attempt(() => hourly(cloud, type, spot, disk)); return price instanceof Error ? "money" : `${dollars(price)} an hour`; };
/** What a server costs that nothing here removes. */
const costs = (keep: Kept, server: Priced): string => `It costs ${rate(keep, server)} until you remove it.`;

const labelsOf = (tags: { Key: string; Value: string }[] = []): Labels => Object.fromEntries(tags.map(({ Key, Value }) => [Key, Value]));
const short = (id: string, name: string): string => name.replace(`${label}-${id}-`, "");
interface Instance { InstanceId: string; InstanceType: string; State: { Name: string }; Tags?: { Key: string; Value: string }[] }
/** Servers on AWS, by a filter or an id. AWS goes on naming one for a while after it ended. */
const onAws = ({ id, region, zone, profile }: Kept, ...by: string[]): Standing[] => (aws(region, profile, "ec2", "describe-instances", ...by).Reservations as { Instances: Instance[] }[]).flatMap(({ Instances }) => Instances)
  .map(({ InstanceId, InstanceType, State, Tags }) => ({ server: InstanceId, name: short(id, labelsOf(Tags)["Name"] ?? InstanceId), zone, type: InstanceType, state: State.Name, spot: false, labels: labelsOf(Tags) }));
interface Machine { name: string; id?: string; zone?: string; machineType?: string; status: string; labels?: Labels; creationTimestamp: string; scheduling?: { provisioningModel?: string; instanceTerminationAction?: string; maxRunDuration?: { seconds?: string } } }
const onGoogle = ({ id, zone }: Kept, { name, id: number, zone: where, machineType, status, labels = {}, creationTimestamp, scheduling }: Machine): Standing => ({
  server: name, name: short(id, name), zone: where ? basename(where) : zone, type: basename(machineType ?? "unknown"), state: status, spot: scheduling?.provisioningModel === "SPOT", labels, named: isNamed(id, name), ...(number ? { number } : {}),
  ...(scheduling?.instanceTerminationAction === "DELETE" ? { end: Date.parse(creationTimestamp) + 1000 * Number(scheduling.maxRunDuration?.seconds) } : {}),
});
/** Whether a name has the whole id: it ends there, or a "-" or an "@" follows. */
const isNamed = (id: string, name: string): boolean => new RegExp(`^${label}-${id}([-@]|$)`).test(name);

/** The servers that OpenTofu wrote down as made, now or when `down` began. */
function recorded({ id, made = [] }: Kept): Recorded[] {
  const state = join(folder(id), "servers/terraform.tfstate"), text = existsSync(state) ? readFileSync(state, "utf8") : "";
  if (!text) return made; // OpenTofu makes the file before it writes to it
  const { resources = [] } = JSON.parse(text) as { resources?: { type: string; instances: { attributes: { id?: string; name?: string; instance_id?: string; tags?: Labels } }[] }[] };
  const now = resources.flatMap(({ type, instances }): Recorded[] => instances.flatMap(({ attributes: { id: server, name, instance_id: number, tags } }) => {
    if (type === "aws_instance" && server) return [{ server, name: short(id, tags?.["Name"] ?? server) }];
    return type === "google_compute_instance" && name ? [{ server: name, name: short(id, name), ...(number ? { number } : {}) }] : [];
  }));
  return [...now, ...made.filter((each) => !now.some(({ server, number }) => server === each.server && number === each.number))];
}
/** One server as it is at this moment, or nothing when the cloud doesn't know it. */
function lookUp(keep: Kept, { server, number }: Recorded, zone = keep.zone): Standing | undefined {
  try {
    const found = keep.cloud === "aws" ? onAws(keep, "--instance-ids", server)[0] : onGoogle(keep, gcloud(keep.account, "compute", "instances", "describe", server, "--zone", zone));
    return found && number && found.number && found.number !== number ? undefined : found;
  } catch (error) {
    if (/InvalidInstanceID\.NotFound|\/instances\/[^']*' was not found/.test((error as Error).message)) return undefined;
    throw error;
  }
}
/** The servers that have to do with a deployment by their labels, or by their names. */
function labelled(keep: Kept): Standing[] {
  const all = keep.cloud === "aws" ? onAws(keep, "--filters", `Name=tag-key,Values=${label},${markLabel}`) : (gcloud(keep.account, "compute", "instances", "list") as Machine[]).map((each) => onGoogle(keep, each));
  return all.filter((each) => each.state !== "terminated" && whose(keep, each));
}
/** Every server that has to do with a deployment: by its labels, and by what OpenTofu wrote down, whatever its labels are now. */
function standing(keep: Kept): Standing[] {
  const all = labelled(keep), known = recorded(keep).flatMap((each) => { const found = lookUp(keep, each); return found && found.state !== "terminated" ? [{ ...found, name: each.name, recorded: true }] : []; });
  return [...known, ...all.filter((each) => !known.some(({ server, zone }) => server === each.server && zone === each.zone))];
}

/** After a failure: removes every server that this very `up` made and whose end wasn't checked, and says what there is, what it costs, and how to remove it. */
async function whatIsLeft(keep: Kept, ends: Map<string, number>): Promise<string> {
  attempt(() => hold(keep)); // what `up` began with may have run out by now
  const { id, cloud, region, account, profile } = keep, lines: string[] = [], going = /^(shutting-down|terminated|STOPPING)$/, [worker, control] = servers(keep);
  // Google may well have set an end that nobody could ask for here.
  const ifEndless = (server: Priced): string => `If it has none, it costs ${rate(keep, server)} until you remove it.`;
  // OpenTofu and the cloud each know of servers, and one that can't be read leaves the other. Each server is then asked
  // about and removed on its own, so that nothing about one keeps another.
  const written = attempt(() => recorded(keep)), listed = attempt(() => labelled(keep));
  const all: (Recorded & Priced & { zone?: string })[] = written instanceof Error ? [] : written.map((each) => ({ ...each, type: (each.name === "control" && control || worker!).type, spot: keep.spot }));
  if (!(listed instanceof Error)) all.push(...listed.filter((each) => !going.test(each.state) && whose(keep, each) !== "theirs" && !all.some(({ server, number }) => server === each.server && (!number || !each.number || number === each.number))));
  for (const each of [written, listed]) if (each instanceof Error) lines.push(`Which servers run can't all be told, and they cost money while they do: ${each.message}`);
  for (const each of all.filter(({ name }) => !ends.has(name))) {
    const { server, name } = each;
    // Whose it is gets asked right before. AWS may know a new server only after a while.
    let now: Standing | undefined | Error;
    for (let left = cloud === "aws" ? 6 : 0; ; left--) {
      now = attempt(() => lookUp(keep, each, each.zone));
      if (left === 0 || now instanceof Error || now && Object.keys(now.labels).length > 0) break;
      await sleep(wait);
    }
    if (now === undefined) { lines.push(`${name} (${server}) is written down as made, and ${cloud === "aws" ? "AWS" : "Google Cloud"} doesn't know it now. If it runs, it costs ${rate(keep, each)} until you remove it.`); continue; }
    if (!(now instanceof Error) && going.test(now.state)) { lines.push(`${name} has ended already.`); continue; }
    if (!(now instanceof Error) && whose(keep, now) !== "ours") {
      lines.push(`${name} (${server}) has no end that could be confirmed, and was not removed, as it doesn't carry both labels of this deployment now. ${ifEndless(now)}`);
      continue;
    }
    const zone = now instanceof Error ? "" : now.zone, gone = now instanceof Error ? now : attempt(() => {
      if (cloud === "gcp") return void gcloud(account, "compute", "instances", "delete", server, "--zone", zone);
      const { TerminatingInstances } = aws(region, profile, "ec2", "terminate-instances", "--instance-ids", server) as { TerminatingInstances: { CurrentState: { Name: string } }[] };
      if (!going.test(TerminatingInstances[0]?.CurrentState.Name ?? "")) throw new Error("AWS didn't end it");
    });
    lines.push(gone instanceof Error ? `${name} (${server}) was not removed, and its end could not be confirmed: ${gone.message}\n${ifEndless(each)}` : `${name} had no end that could be confirmed, so it was removed.`);
  }
  const left = attempt(() => inventory(keep));
  if (left instanceof Error) lines.push(`What is left can't be told: ${left.message}`);
  else if (left.length > 0) lines.push(`This is there:\n${left.map(({ line }) => `  ${line}`).join("\n")}`);
  if (ends.size > 0) lines.push(`It costs at most ${dollars(perHour(keep))} an hour while it runs.`, ...[...ends].map(([name, end]) => {
    const server = all.find((each) => each.name === name);
    return `${name}${server ? ` (${server.server}, ${rate(keep, server)})` : ""} ends by itself at about ${when(end)}.`;
  }));
  return [...lines, `Remove it all with: cloud/forkex-cloud down ${id}`].join("\n");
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

/** How AWS is asked for one thing of each kind, and what it says when there is none. */
const kindsOnAws: Record<string, [question: string, by: string, none: string]> = {
  volume: ["describe-volumes", "--volume-ids", "InvalidVolume\\.NotFound"], vpc: ["describe-vpcs", "--vpc-ids", "InvalidVpcI[Dd]\\.NotFound"], subnet: ["describe-subnets", "--subnet-ids", "InvalidSubnetI[Dd]\\.NotFound"],
  "internet-gateway": ["describe-internet-gateways", "--internet-gateway-ids", "InvalidInternetGateway(ID)?\\.NotFound"], "route-table": ["describe-route-tables", "--route-table-ids", "InvalidRouteTableID\\.NotFound"],
  "security-group": ["describe-security-groups", "--group-ids", "Invalid(Group|SecurityGroupID)\\.NotFound"], "key-pair": ["describe-key-pairs", "--key-pair-ids", "InvalidKeyPair\\.NotFound"],
  "network-interface": ["describe-network-interfaces", "--network-interface-ids", "InvalidNetworkInterface(ID)?\\.NotFound"],
};

/**
 * Everything in the cloud that has to do with a deployment, and whose it is, by the labels of each thing. A question that
 * fails is thrown: it must never look like an empty list.
 */
function inventory(keep: Kept): { line: string; theirs: boolean }[] {
  const { id, cloud, region, account, profile, workers } = keep;
  const say = (what: string, thing: Thing, cost = "It may cost money."): { line: string; theirs: boolean }[] => {
    const owner = whose(keep, thing);
    if (!owner) return [];
    return [{ theirs: owner === "theirs", line: owner === "ours" ? what : `${what}: ${owner === "theirs" ? "another `up` that drew the same id made it" : "it doesn't carry both labels of this deployment"}, so it is left alone. ${cost}` }];
  };
  const machines = standing(keep).flatMap((each) => say(`server ${each.server} (${each.type}, ${each.state})`, each, costs(keep, each)));
  if (cloud === "aws") {
    const ask = (...args: string[]): any => aws(region, profile, ...args), rest = new Map<string, Labels>();
    for (const { ResourceId, ResourceType, Key, Value } of ask("ec2", "describe-tags", "--filters", `Name=key,Values=${label},${markLabel}`).Tags as { ResourceId: string; ResourceType: string; Key: string; Value: string }[]) {
      if (ResourceType !== "instance") rest.set(`${ResourceType} ${ResourceId}`, { ...rest.get(`${ResourceType} ${ResourceId}`), [Key]: Value });
    }
    /** What AWS answers, or nothing when it says by this code that there is no such thing. Any other failure stays one. */
    const unless = <Answer>(code: string, ...args: string[]): Answer | undefined => {
      try { return (ask(...args) ?? {}) as Answer; } catch (error) { if (new RegExp(`\\((${code})\\)`).test((error as Error).message)) return undefined; throw error; }
    };
    // AWS goes on listing the labels of a thing for a while after it is gone, so each thing is asked for by its id. One
    // of a kind that isn't here is taken to be there.
    const there = (what: string): boolean => {
      const [kind = "", one = ""] = what.split(" "), known = kindsOnAws[kind];
      return !known || unless(known[2], "ec2", known[0], known[1], one) !== undefined;
    };
    type Tagged = { Tags?: { Key: string; Value: string }[]; TagSet?: { Key: string; Value: string }[] };
    return [
      ...machines, ...[...rest].flatMap(([what, labels]) => { const said = say(what, { labels }); return said.length > 0 && there(what) ? said : []; }),
      ...(ask("iam", "get-account-authorization-details", "--filter", "Role").RoleDetailList as { RoleName: string; Tags?: { Key: string; Value: string }[] }[]).flatMap(({ RoleName, Tags }) => {
        const said = say(`role ${RoleName}`, { labels: labelsOf(Tags), named: isNamed(id, RoleName) });
        return said.length > 0 && unless("NoSuchEntity", "iam", "get-role", "--role-name", RoleName) ? said : [];
      }),
      // Their lists leave the labels out, so each one is asked for them.
      ...(ask("iam", "list-instance-profiles").InstanceProfiles as { InstanceProfileName: string }[]).flatMap(({ InstanceProfileName: name }) => {
        const found = unless<Tagged>("NoSuchEntity", "iam", "list-instance-profile-tags", "--instance-profile-name", name);
        return found ? say(`instance profile ${name}`, { labels: labelsOf(found.Tags), named: isNamed(id, name) }) : [];
      }),
      ...(ask("s3api", "list-buckets").Buckets as { Name: string }[]).flatMap(({ Name }) => {
        let found: Tagged | undefined;
        // One without labels is there all the same.
        try { found = unless<Tagged>("NoSuchBucket", "s3api", "get-bucket-tagging", "--bucket", Name); } catch (error) { if (!/\(NoSuchTagSet\)/.test((error as Error).message)) throw error; found = {}; }
        return found ? say(`bucket ${Name}`, { labels: labelsOf(found.TagSet), named: isNamed(id, Name) }) : [];
      }),
    ];
  }
  interface Row { name?: string; email?: string; labels?: Labels; description?: string }
  const ask = (kind: string, ...args: string[]): { line: string; theirs: boolean }[] => ((gcloud(account, ...args, "list") ?? []) as Row[]).flatMap(({ name, email, labels, description }) => {
    const called = kind === "service account" ? email ?? "" : name ?? "", mark = description?.startsWith(`${markLabel}=`) ? description.slice(markLabel.length + 1) : undefined;
    // What has no labels has the id in its name, and the mark as its description.
    const named = isNamed(id, called), without = { ...(named ? { [label]: id } : {}), ...(mark ? { [markLabel]: mark } : {}) };
    return say(`${kind} ${called}`, { labels: /^(disk|bucket)$/.test(kind) ? labels ?? {} : without, named });
  });
  return [
    ...machines, ...ask("disk", "compute", "disks"), ...ask("firewall rule", "compute", "firewall-rules"), ...ask("subnetwork", "compute", "networks", "subnets"), ...ask("network", "compute", "networks"),
    ...(workers > 1 ? [...ask("bucket", "storage", "buckets"), ...ask("service account", "iam", "service-accounts")] : []),
  ];
}

function status(): void {
  const all = kept();
  if (all.length === 0) console.log(`Nothing is kept in ${home}.`);
  for (const each of all) {
    console.log(`${each.id}  ${each.cloud}, ${each.zone}, ${each.workers} worker${each.workers > 1 ? "s" : ""}, ${dollars(perHour(each))} an hour${each.ends ? `, ends by itself at about ${when(each.ends)}` : ", with no end that was checked"}`);
    const busy = !take(each.id);
    if (!busy) locks.pop()!.close(); // only asked
    const left = attempt(() => { hold(each); return inventory(each).map(({ line }) => line); });
    if (left instanceof Error) {
      console.log(`  what there is can't be told: ${left.message}`);
      process.exitCode = 1;
    } else console.log([...left, ...(busy ? ["`up` or `down` is at work on it"] : left.length === 0 ? [`nothing in the cloud carries this id. Forget it with: cloud/forkex-cloud down ${each.id}`] : [])].map((line) => `  ${line}`).join("\n"));
  }
}

async function down(wanted: string | undefined, yes: boolean): Promise<void> {
  // Only an id that wasn't given lets this choose. An empty one is a mistake, such as "$ID" with nothing in it.
  if (wanted !== undefined && !/^[0-9a-f]{8}$/.test(wanted)) throw new Stop(`"${wanted}" isn't an id, which has 8 digits from 0 to 9 and a to f. Nothing was removed. This names them: cloud/forkex-cloud status`);
  const all = kept(), one = wanted === undefined ? all[0] : all.find(({ id }) => id === wanted);
  if (wanted !== undefined && !one) throw new Stop(`${wanted} isn't one of those in ${home}`);
  if (!one) return void console.log(`Nothing is kept in ${home}, so there is nothing to remove.`);
  if (wanted === undefined && all.length > 1) throw new Stop(`which one: ${all.map(({ id }) => id).join(", ")}?`);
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
    const plan = planned(made), wrong = wrongRemovals(plan, id, each.mark);
    if (wrong.length > 0) {
      const there = attempt(() => inventory(each).map(({ line }) => `  ${line}`).join("\n"));
      throw new Stop(`this would touch more than ${id}, so nothing was removed:\n${wrong.map((line) => `  ${line}`).join("\n")}\nWhat runs goes on costing money. This is there:\n${there instanceof Error ? there.message : there}`);
    }
    return (plan.resource_changes ?? []).filter(({ change }) => change.actions.includes("delete")).map(({ address }) => address);
  };
  hold(each);
  const known = existsSync(state);
  // OpenTofu forgets a server as it removes it. The cloud is asked for each of these after that, by a later `down` too.
  each.made = recorded(each);
  write(join(at, "kept.json"), each);
  if (known) {
    tofu(made, ["init"], acting, false);
    const going = removal();
    if (going.length > 0) {
      console.log(`This removes, from ${cloud === "aws" ? "the AWS account" : "the project"} ${each.account}, with everything on it:\n${going.map((address) => `  ${address}`).join("\n")}`);
      if (!await sure("Remove it?", yes)) return void console.log("Nothing was removed.");
      // The question may have waited for hours, so whose it all is gets asked again, right before.
      const more = removal().filter((address) => !going.includes(address));
      if (more.length > 0) throw new Stop(`there is more now than was shown, so nothing was removed: ${more.join(", ")}\nRun this again: cloud/forkex-cloud down ${id}`);
      await pause();
    }
    try { tofu(made, ["apply", "plan"], acting); } catch (error) { throw new Stop(`${(error as Error).message}\nSome of it is left. Run this again: cloud/forkex-cloud down ${id}`); }
  }
  // AWS goes on listing what is gone for a little while.
  const again = (): string[] => {
    const all = inventory(each);
    theirs = all.filter((one) => one.theirs).map(({ line }) => `  ${line}`);
    return all.filter((one) => !one.theirs).map(({ line }) => `  ${line}`);
  };
  let theirs: string[] = [], left = again();
  for (let tries = 12; left.length > 0 && tries > 0; tries--) { await pause(wait); left = again(); }
  if (left.length > 0) throw new Stop(`these still carry ${id}:\n${left.join("\n")}\n${known ? `Run this again: cloud/forkex-cloud down ${id}` : "OpenTofu didn't write down that it made them, so they are left alone. Remove them yourself, and run this again."}`);
  // The OpenTofu of an `up` that was killed may have gone on, and written down what it made since.
  if (!known && existsSync(state)) throw new Stop(`something was still being made for ${id}. Run this again: cloud/forkex-cloud down ${id}`);
  rmSync(at, { recursive: true, force: true });
  console.log(`Nothing of ${id} is left on ${cloud === "aws" ? "AWS" : "Google Cloud"}. Its keys and state are removed from this computer too.${theirs.length > 0 ? `\nAnother deployment has the same id, and was left alone:\n${theirs.join("\n")}` : ""}`);
}

try {
  const { values, positionals: [command, subject, ...rest], tokens } = parseArgs({ allowPositionals: true, tokens: true, options: {
    workers: { type: "string", default: "1" }, hours: { type: "string", default: "2" }, metal: { type: "boolean", default: false }, "on-demand": { type: "boolean", default: false },
    yes: { type: "boolean", default: false }, help: { type: "boolean", default: false },
  } });
  // An option that a command doesn't take may be a value gone wrong: `down "$ID"` with "--hours=" in it has no id left.
  const wishes = ["workers", "hours", "metal", "on-demand"], takes = new Map<string | undefined, string[]>([["price", wishes], ["up", [...wishes, "yes"]], ["status", []], ["down", ["yes"]]]).get(command), seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind === "option-terminator") throw new Stop('"--" means nothing here');
    if (token.kind !== "option" || token.name === "help") continue;
    if (takes && !takes.includes(token.name)) throw new Stop(`--${token.name} means nothing to ${command}`);
    if (seen.has(token.name)) throw new Stop(`--${token.name} is there twice`);
    seen.add(token.name);
  }
  const extra = command === "status" && subject !== undefined ? [subject, ...rest] : rest;
  if (extra.length > 0) throw new Stop(`${extra.map((each) => `"${each}"`).join(" ")} means nothing here`);
  if (!values.help) filled("FORKEX_CLOUD_HOME", ...(command === "up" ? ["FORKEX_CLOUD_CALLER", "FORKEX_CLOUD_ZONE", "VIRTAX_VERSION", ...(subject === "aws" ? ["AWS_PROFILE"] : [])] : []));
  if (values.help || command === undefined) console.log(help);
  else if (command === "price") { const wish = wishOf(subject, values); console.log(offer(wish, priceOf(wish.cloud).region)); }
  else if (command === "up") await up(wishOf(subject, values), values.yes);
  else if (command === "status") status();
  else if (command === "down") await down(subject, values.yes);
  else throw new Stop(`"${command}" isn't one of price, up, status and down`);
} catch (error) {
  const known = error instanceof Stop || (error as { code?: string }).code?.startsWith("ERR_PARSE_ARGS");
  console.error(known ? (error as Error).message : error);
  process.exitCode = 1;
}
