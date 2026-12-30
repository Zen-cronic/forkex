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

// The fake control plane answers in its own process only, so this is loaded ahead of the command. Its machines run from the
// start, so `Machine.Get` says instead what a real cluster says of each: first the point, and once it runs nothing of it.
const cluster = `
import { writeFileSync } from "node:fs";
import { connect } from "virtax";
import { control, Failed } from "virtax/testing";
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
  ...(process.env.REFUSES ? { "Cluster.Events": (call) => { throw refusal(call); } } : {}),
} });
process.env.VIRTAX_API = "127.0.0.1:" + plane.server.port;
const tell = (facts) => writeFileSync(process.env.FACTS, JSON.stringify(facts));
const given = () => [...new Set(plane.server.calls.filter(({ method }) => method === "Cluster.Events").map(({ authorization }) => authorization))];
(async () => {
  if (process.env.REFUSES) { while (given().length === 0) await pause(20); return tell({ given: given() }); }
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
let started = 0;
async function command(args: string[], env: Record<string, string>, faked = false) {
  await loadLineage();
  const { VIRTAX_API: _, VIRTAX_API_KEY: __, ...rest } = process.env, facts = join(scratch, `facts-${++started}.json`);
  const child = spawn(process.execPath, ["--no-warnings", ...(faked ? ["--import", join(scratch, "cluster.mjs")] : []), cli, ...args], { env: { ...rest, FORKEX_SERVICE: await service, FACTS: facts, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  let out = "", all = "";
  child.stdout.setEncoding("utf8").on("data", (part: string) => { out += part; all += part; });
  child.stderr.setEncoding("utf8").on("data", (part: string) => { all += part; });
  const over = new Promise((resolve) => child.once("close", resolve));
  return {
    child,
    get all() { return all; },
    lineOf: (id: string): string | undefined => out.split("\n").find((line) => line.includes(id)),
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
  const told = await within(() => [inTime, late, calledOff, ranAndStopped, paused, hibernated, refused].every((id) => watch.lineOf(id) !== undefined));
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

test("LI6: with no cluster at the address, what it says does not have the key", { timeout: 30_000 }, async () => {
  const watch = await command(["watch"], { VIRTAX_API: "cluster.invalid", VIRTAX_API_KEY: key });
  await within(() => watch.child.exitCode !== null, 3_000);
  await watch.stop();
  assertNoKey(watch.all);
});

test("LI1 (derived): without a key it stops at once, and names the variable that is missing", { timeout: 30_000 }, async () => {
  const watch = await command(["watch"], { VIRTAX_API: "cluster.invalid" });
  const ended = await within(() => watch.child.exitCode !== null);
  await watch.stop();
  assert.ok(ended, "it goes on without a key");
  assert.equal(watch.child.exitCode, 2);
  assert.match(watch.all, /VIRTAX_API_KEY/);
});
