// LI1, LI3 and LI6: `forkex watch`, run as a process against Virtax's own fake control plane, also when the cluster repeats
// the key it was given in its errors.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadLineage } from "./lineage-of.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url)), key = "vx_key_of_the_test_0123456789";
const scratch = mkdtempSync(join(tmpdir(), "forkex-watch-")), children: ChildProcess[] = [];
/** Keeps each command on this machine, away from any real cluster, and writes down where else it wanted to go. */
const onlyFake = new URL("only-fake.ts", import.meta.url).href, left = join(scratch, "left.txt");

// The fake control plane answers in its own process only, so this is loaded ahead of the command. Its machines run from the
// start, so `Machine.Get` says instead what a real cluster says of each: first the point, and once it runs nothing of it.
const cluster = `
import { writeFileSync } from "node:fs";
import { connect } from "virtax";
import { control, Failed } from "virtax/testing";
import { allow } from "${onlyFake}";
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref());
const says = new Map(), refusal = (call) => new Failed("forbidden", "refused " + call.metadata.get("authorization")[0]);
const plane = await control({ handlers: {
  "Machine.Get": async (call) => {
    const id = call.request.machine;
    while (!says.has(id)) await pause(5);
    if (says.get(id) === "refused") throw refusal(call);
    const { from: _, called_off: __, ...machine } = plane.state.machines.get(id);
    return { ...machine, ...says.get(id) };
  },
  ...(process.env.REFUSES ? { "Cluster.Events": (call) => { tell({ given: given() }); throw refusal(call); } } : {}),
} });
allow(plane.server.port);
plane.state.controls[0].at = "control.invalid";
process.env.VIRTAX_API = "127.0.0.1:" + plane.server.port;
const tell = (facts) => writeFileSync(process.env.FACTS, JSON.stringify(facts));
const given = () => [...new Set(plane.server.calls.filter(({ method }) => method === "Cluster.Events").map(({ authorization }) => authorization))];
(async () => {
  if (process.env.REFUSES) return;
  while (plane.state.listeners.size === 0) await pause(20);
  const authorizations = given();
  const client = await connect({ endpoint: process.env.VIRTAX_API, apiKey: "another-key" });
  const disk = async () => (await client.disk.create({ size: 2 ** 30 }, { wait: true })).id;
  const machine = async (options, answer) => { const { id } = await client.machine.create(options); says.set(id, answer); return id; };
  const starting = { phase: "PHASE_STOPPED", wanted: "PHASE_RUNNING" };
  const source = await machine({ from: { kind: "oci", disk: await disk() }, command: ["node"], cpus: 1, memory: 2 ** 28 }, starting);
  const point = (await client.machine.capture(source, {}, { wait: true })).id;
  const fork = async (answer) => machine({ from: { kind: "point", point, disk: await disk() } }, answer);
  tell({
    given: authorizations, source, point,
    inTime: await fork({ ...starting, from: point }),
    late: await fork({ phase: "PHASE_RUNNING", wanted: "PHASE_RUNNING" }),
    calledOff: await fork({ phase: "PHASE_STOPPED", wanted: "PHASE_STOPPED", called_off: { doing: "DOING_START", why: "its point failed", at: { seconds: 1 } } }),
    ranAndStopped: await fork({ phase: "PHASE_STOPPED", wanted: "PHASE_STOPPED" }),
    paused: await fork({ phase: "PHASE_PAUSED", wanted: "PHASE_RUNNING" }),
    hibernated: await fork({ phase: "PHASE_HIBERNATED", wanted: "PHASE_RUNNING" }),
    refused: await fork("refused"),
  });
})().catch((error) => tell({ failed: String(error) }));
`;
writeFileSync(join(scratch, "cluster.mjs"), cluster);
symlinkSync(fileURLToPath(new URL("../node_modules", import.meta.url)), join(scratch, "node_modules"));

/** Forkex's host service, which keeps all that it is told. */
const heard: string[] = [];
const host = createServer((asked, answer) => {
  let body = "";
  asked.setEncoding("utf8").on("data", (part: string) => { body += part; }).on("end", () => {
    heard.push(`${asked.method} ${asked.url} ${asked.rawHeaders.join(" ")} ${body}`);
    answer.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
});
const service = new Promise<string>((resolve) => { host.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(host.address() as AddressInfo).port}`)); });
after(() => {
  for (const child of children) child.kill("SIGKILL");
  host.closeAllConnections();
  host.close();
  rmSync(scratch, { recursive: true, force: true });
});

const within = async (done: () => boolean, ms = 10_000): Promise<boolean> => {
  for (const until = performance.now() + ms; !done() && performance.now() < until;) await new Promise((resolve) => setTimeout(resolve, 25));
  return done();
};
/** The line about this machine, which its own ID begins. It can also be named in the line of a fork of it. */
const lineAbout = (out: string, id: string): string | undefined => out.split("\n").find((line) => line.split(" ")[0] === id);
let started = 0;
async function command(args: string[], env: Record<string, string>, faked = false) {
  await loadLineage();
  const { VIRTAX_API: _, VIRTAX_API_KEY: __, ...rest } = process.env, facts = join(scratch, `facts-${++started}.json`);
  const child = spawn(process.execPath, ["--no-warnings", "--import", onlyFake, ...(faked ? ["--import", join(scratch, "cluster.mjs")] : []), cli, ...args], { env: { ...rest, FORKEX_SERVICE: await service, FACTS: facts, LEFT: left, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  let out = "", all = "";
  child.stdout.setEncoding("utf8").on("data", (part: string) => { out += part; all += part; });
  child.stderr.setEncoding("utf8").on("data", (part: string) => { all += part; });
  const over = new Promise((resolve) => child.once("close", resolve));
  return {
    child,
    get all() { return all; },
    lineOf: (id: string): string | undefined => lineAbout(out, id),
    facts: async (): Promise<Record<string, any>> => {
      assert.ok(await within(() => existsSync(facts) && readFileSync(facts, "utf8") !== ""), `it never followed the stream: ${all.replaceAll(key, "KEY").slice(0, 300)}`);
      const told = JSON.parse(readFileSync(facts, "utf8")) as Record<string, any>;
      assert.equal(told["failed"], undefined, "control: the cluster of the test works");
      return told;
    },
    stop: async (): Promise<void> => { child.kill("SIGKILL"); await over; },
  };
}
/** Neither as it is, nor as a header or a body might encode it. */
const assertNoKey = (printed: string): void => {
  for (const [where, text] of [["what it printed", printed], ["what it told the host service", heard.join("\n")]] as const) {
    for (const form of [key, Buffer.from(key).toString("base64").replace(/=+$/, ""), Buffer.from(key).toString("hex")]) assert.ok(!text.includes(form), `the key is in ${where}`);
  }
};

test("control: a machine's own line is found, whether it comes before or after the line of its fork", () => {
  const source = "mch_a made anew", fork = "mch_b came from mch_a at pnt_1";
  for (const lines of [[source, fork], [fork, source]]) assert.deepEqual([lineAbout(lines.join("\n"), "mch_a"), lineAbout(lines.join("\n"), "mch_b")], [source, fork]);
  assert.equal(lineAbout(fork, "mch_a"), undefined, "the fork's line is not the source's");
});

test("LI1: the command line names `forkex watch`", async () => {
  const help = await command(["--help"], {});
  await within(() => help.child.exitCode !== null);
  await help.stop();
  assert.match(help.all, /forkex watch\b/);
});

test("LI1, LI3, LI6: it follows the cluster's stream, says of each machine what it knows, and keeps the key to itself", { timeout: 60_000 }, async () => {
  const watch = await command(["watch"], { VIRTAX_API_KEY: key }, true);
  const { given, source, point, inTime, late, calledOff, ranAndStopped, paused, hibernated, refused } = await watch.facts();
  assert.deepEqual(given, [`Bearer ${key}`], "control: the cluster was given the key");
  const told = await within(() => [source, inTime, late, calledOff, ranAndStopped, paused, hibernated, refused].every((id) => watch.lineOf(id) !== undefined));
  await watch.stop();
  assertNoKey(watch.all);
  assert.ok(told, `not all were told: ${watch.all.slice(0, 400)}`);
  assert.ok(watch.lineOf(source)?.includes("made anew"), "the first machine");
  assert.ok(watch.lineOf(inTime)!.includes(`came from ${source} at ${point}`), "a fork that was asked for in time");
  // Virtax forgets the point once the machine runs, and also when it calls the start off.
  for (const [what, id] of [["too late", late], ["called off before it ran", calledOff], ["stopped after it ran", ranAndStopped], ["paused", paused], ["hibernated", hibernated], ["refused", refused]] as const) {
    assert.match(watch.lineOf(id)!, /unknown/, what);
    assert.doesNotMatch(watch.lineOf(id)!, /made anew|came from/, what);
  }
});

test("LI6: a cluster that repeats the key in its refusal does not get it printed or passed on", { timeout: 30_000 }, async () => {
  const watch = await command(["watch"], { VIRTAX_API_KEY: key, REFUSES: "yes" }, true);
  assert.deepEqual((await watch.facts())["given"], [`Bearer ${key}`], "control: the cluster was given the key");
  await within(() => watch.child.exitCode !== null, 2_000);
  await watch.stop();
  assertNoKey(watch.all);
});

for (const [what, address] of [["whose name nobody knows", "cluster.invalid"], ["where nobody answers", "127.0.0.1"]] as const) {
  test(`LI4, LI6: with a cluster ${what} it ends by itself, exits 2 and says why, without the key`, { timeout: 40_000 }, async () => {
    // Nothing of the test is in this process, so whether it ends is its own doing.
    const watch = await command(["watch"], { VIRTAX_API: address, VIRTAX_API_KEY: key, LEFT: join(scratch, "nobody.txt") });
    // It gives up after 10 s. The rest is for a busy computer.
    const ended = await within(() => watch.child.exitCode !== null, 25_000), { exitCode } = watch.child;
    await watch.stop();
    assertNoKey(watch.all);
    assert.ok(ended, `it was still trying after 25 s: ${watch.all.slice(0, 300)}`);
    assert.equal(exitCode, 2);
    assert.match(watch.all, /VIRTAX_API\b|connect|reach|address/i);
  });
}

// A cluster in a process of its own, which can be taken away and brought back.
writeFileSync(join(scratch, "apart.mjs"), `
import { connect } from "virtax";
import { control } from "virtax/testing";
const plane = await control(process.argv[2] ? { port: Number(process.argv[2]) } : {});
plane.state.controls[0].at = "control.invalid";
console.log(plane.server.port);
while (plane.state.listeners.size === 0) await new Promise((resolve) => setTimeout(resolve, 20));
console.log("followed");
const client = await connect({ endpoint: "127.0.0.1:" + plane.server.port, apiKey: "another-key" });
const disk = await client.disk.create({ size: 2 ** 30 }, { wait: true });
console.log((await client.machine.create({ from: { kind: "oci", disk: disk.id }, command: ["node"], cpus: 1, memory: 2 ** 28 })).id);
`);
async function apart(port = "") {
  const child = spawn(process.execPath, ["--no-warnings", join(scratch, "apart.mjs"), port], { stdio: ["ignore", "pipe", "inherit"] });
  children.push(child);
  let out = "";
  child.stdout.setEncoding("utf8").on("data", (part: string) => { out += part; });
  const line = async (nth: number, ms: number): Promise<string> => { assert.ok(await within(() => out.split("\n").length > nth + 1, ms), `the cluster did not get as far as its line ${nth + 1}`); return out.split("\n")[nth]!; };
  return { port: await line(0, 10_000), machine: (ms: number) => line(2, ms), kill: async () => { const over = new Promise((resolve) => child.once("close", resolve)); child.kill("SIGKILL"); await over; } };
}
test("LI4: once it has followed a stream, it goes on trying for as long as the cluster is away, and follows it again", { timeout: 90_000 }, async () => {
  const first = await apart(), watch = await command(["watch"], { VIRTAX_API: "127.0.0.1", VIRTAX_API_KEY: key, INSTEAD: first.port });
  const before = await first.machine(10_000);
  assert.ok(await within(() => watch.lineOf(before) !== undefined), "control: it follows the first cluster");
  await first.kill();
  // Longer than it may take to give up a cluster that never answered.
  assert.equal(await within(() => watch.child.exitCode !== null, 16_000), false, `it ended with ${watch.child.exitCode}: ${watch.all.slice(0, 300)}`);
  const second = await apart(first.port), machine = await second.machine(30_000);
  const told = await within(() => watch.lineOf(machine) !== undefined);
  await watch.stop();
  await second.kill();
  assertNoKey(watch.all);
  assert.ok(told, `a machine made after that was not told: ${watch.all.slice(0, 400)}`);
});

test("LI1 (derived): without a key it stops at once, and names the variable that is missing", { timeout: 30_000 }, async () => {
  const watch = await command(["watch"], { VIRTAX_API: "cluster.invalid" });
  const ended = await within(() => watch.child.exitCode !== null);
  await watch.stop();
  assert.ok(ended, "it goes on without a key");
  assert.equal(watch.child.exitCode, 2);
  assert.match(watch.all, /VIRTAX_API_KEY/);
});

test("control: a command of these tests reaches nothing but the fake", async () => {
  assert.equal(existsSync(left) ? readFileSync(left, "utf8") : "", "", "it wanted to go elsewhere");
  const other = createServer(() => assert.fail("it was reached")), { port } = await new Promise<AddressInfo>((resolve) => { other.listen(0, "127.0.0.1", () => resolve(other.address() as AddressInfo)); });
  const tried = join(scratch, "tried.txt"), script = `import http from "node:http"; http.get("http://127.0.0.1:${port}", () => console.log("there")).on("error", ({ code }) => console.log(code));`;
  const child = spawn(process.execPath, ["--no-warnings", "--import", onlyFake, "--input-type=module", "-e", script], { env: { ...process.env, LEFT: tried }, stdio: ["ignore", "pipe", "inherit"] });
  let out = "";
  child.stdout.setEncoding("utf8").on("data", (part: string) => { out += part; });
  await new Promise((resolve) => child.once("close", resolve));
  other.close();
  assert.deepEqual([out.trim(), readFileSync(tried, "utf8").trim()], ["ECONNREFUSED", `127.0.0.1:${port}`]);
});
