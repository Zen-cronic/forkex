// Quiet points and the service as its worker starts it: switched off, with a collector, and after a restart. A stand-in for
// the worker says who is at an address: each machine has an address of its own, and the host is at 127.0.0.1.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as grpc from "@grpc/grpc-js";
import { loadSync } from "@grpc/proto-loader";
import { askAt, nonce, pause, until, waits, type Said } from "./quiet-of.ts";

const main = fileURLToPath(new URL("../src/service/main.ts", import.meta.url)), scratch = mkdtempSync(join(tmpdir(), "forkex-quiet-")), socket = join(scratch, "worker.sock");
const machineAt: Record<string, string> = { "127.0.0.2": "mch_a", "127.0.0.3": "mch_b" };
const children: ChildProcess[] = [], worker = new grpc.Server();
const definition = loadSync("virtax/cluster/hosted.proto", { includeDirs: [fileURLToPath(new URL("../proto", import.meta.resolve("virtax")))], keepCase: true });
worker.addService(definition["virtax.cluster.Hosted"] as grpc.ServiceDefinition, {
  WhoIs: ({ request: { address } }: { request: { address: string } }, reply: grpc.sendUnaryData<object>) =>
    address in machineAt ? reply(null, { id: machineAt[address], labels: {}, shape: { cpus: 1, memory: 2 ** 28 }, made: { seconds: 1 } }) : reply({ code: grpc.status.NOT_FOUND, details: "no such caller" }),
});
const working = new Promise<void>((resolve, reject) => worker.bindAsync(`unix://${socket}`, grpc.ServerCredentials.createInsecure(), (error) => (error ? reject(error) : resolve())));
const collector = createServer((asked, answer) => {
  let body = "";
  asked.setEncoding("utf8").on("data", (part: string) => { body += part; }).on("end", () => {
    handed.push(body);
    answer.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ through: Math.max(0, ...(JSON.parse(body).entries as { n: number }[]).map(({ n }) => n)) }));
  });
});
/** What the services handed over, as text. */
const handed: string[] = [];
after(() => {
  for (const child of children) child.kill("SIGKILL");
  worker.forceShutdown();
  collector.closeAllConnections();
  collector.close();
  rmSync(scratch, { recursive: true, force: true });
});

interface Service { ask(from: "host" | "machine" | "copy", method: string, path: string, body?: object, headers?: Record<string, string>): Promise<Said>; kill(): Promise<void> }
async function start(database: string, env: Record<string, string> = {}, config: object = {}): Promise<Service> {
  await working;
  const free = createServer();
  await new Promise<void>((resolve) => free.listen(0, "127.0.0.1", resolve));
  const { port } = free.address() as AddressInfo, file = join(scratch, `${port}.json`), { FORKEX_QUIET: _, ...rest } = process.env;
  await new Promise((resolve) => free.close(resolve));
  writeFileSync(file, JSON.stringify({ port, database: join(scratch, database), ...config }));
  const child = spawn(process.execPath, ["--no-warnings", main, "--listen=127.0.0.1:0", `--config=${file}`, `--worker=${socket}`], { env: { ...rest, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  let said = "", up = false;
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", (part: string) => { said += part; });
  const ask: Service["ask"] = (from, method, path, body, headers) => askAt(port, { host: "127.0.0.1", machine: "127.0.0.2", copy: "127.0.0.3" }[from], method, path, body && JSON.stringify(body), headers);
  for (const end = performance.now() + 15_000; !up;) {
    assert.ok(child.exitCode === null && performance.now() < end, `the service is not up: ${said.slice(0, 300)}`);
    up = await ask("host", "GET", "/healthz").then(({ status }) => status === 200, () => false);
    if (!up) await pause(50);
  }
  return { ask, kill: async () => { const over = new Promise((resolve) => child.once("exit", resolve)); child.kill("SIGKILL"); await over; } };
}
const gate = { machine: "mch_a", id: "gate-1", for: 60_000 };
/** A process of the machine claims its first operation and says that it waits, and which calls it still has open. */
const claims = async ({ ask }: Service, open: string[] = []): Promise<{ epoch: string; seq: number }> => {
  const { status, text, json } = await ask("machine", "POST", "/forkex/claim", { run: "r", epoch: null, last: 0, nonce: nonce(), name: "chat", input: "h", missed: 0, open, attempt: 1, seen: {} }, waits);
  assert.equal(status, 200, text);
  return json.granted;
};
const settles = async ({ ask }: Service, { epoch, seq }: { epoch: string; seq: number }, from: "machine" | "copy" = "machine"): Promise<void> => {
  const { status, text } = await ask(from, "POST", "/forkex/settle", { run: "r", epoch, seq, current: epoch, last: seq, nonce: nonce(), outcome: "ok", response: `msg-${epoch}-${seq}`, attempt: 1, seen: {} });
  assert.equal(status, 200, text);
};
const isRefused = ({ status, text, json }: Said): void => {
  assert.equal(status, 409, text);
  assert.ok(typeof json.error === "string" && json.error.trim().split(/\s+/).length >= 4, `no sentence: ${text}`);
};

test("after a restart the service has no gate, and gives none to a machine that the ledger knows from before", { timeout: 60_000 }, async () => {
  const first = await start("restarted.sqlite");
  const { epoch, seq } = await claims(first);
  assert.deepEqual((await first.ask("host", "POST", "/forkex/gate?run=r", gate)).json, { gate: "gate-1", open: 1 });
  assert.equal((await first.ask("machine", "GET", "/forkex/gate?run=r&id=gate-1")).status, 403);
  await first.kill();
  const second = await start("restarted.sqlite");
  for (const method of ["GET", "DELETE"]) {
    const { status, json } = await second.ask("host", method, "/forkex/gate?run=r&id=gate-1");
    assert.equal(status, 404);
    assert.doesNotMatch(json.error, /no such route/);
  }
  const refused = async (): Promise<void> => {
    const said = await second.ask("host", "POST", "/forkex/gate?run=r", gate);
    isRefused(said);
    assert.match(said.json.error, /started again/);
  };
  await refused();
  // Not even once it claims again, and names the call it had: who knows what else it had.
  const again = await claims(second, [`${epoch}#${seq}`]);
  assert.equal(again.seq, 1);
  await refused();
  await settles(second, again);
  await settles(second, { epoch, seq });
  await refused();
  await second.kill();
});

test("after a restart a machine that is new to the run gets a gate: a fork made since then, and one that was in another run only (derived)", { timeout: 60_000 }, async () => {
  const first = await start("forked.sqlite"), { epoch, seq } = await claims(first);
  await first.kill();
  const second = await start("forked.sqlite"), closes = (machine: string, run: string): Promise<Said> => second.ask("host", "POST", `/forkex/gate?run=${run}`, { ...gate, machine });
  const open = [`${epoch}#${seq}`], claim = async (memory: { epoch: string; last: number }): Promise<any> => (await second.ask("copy", "POST", "/forkex/claim", { run: "r", ...memory, nonce: nonce(), name: "chat", input: "h", missed: 0, open, attempt: 1, seen: {} }, waits)).json;
  const { forked } = await claim({ epoch, last: seq });
  assert.equal(forked?.parent, epoch, "control: it is a copy");
  const own = (await claim({ epoch: forked.epoch, last: 0 })).granted;
  assert.deepEqual((await closes("mch_b", "r")).json, { gate: "gate-1", open: 2 }, "its own call, and the one it has from its source");
  await settles(second, own, "copy");
  await settles(second, { epoch, seq }, "copy");
  assert.deepEqual((await second.ask("host", "GET", "/forkex/gate?run=r&id=gate-1")).json, { gate: "gate-1", open: 0, held: true });
  const said = await second.ask("machine", "POST", "/forkex/claim", { run: "another", epoch: null, last: 0, nonce: nonce(), name: "chat", input: "h", missed: 0, open: [], attempt: 1, seen: {} }, waits);
  assert.equal(said.status, 200, said.text);
  assert.deepEqual((await closes("mch_a", "another")).json, { gate: "gate-1", open: 1 });
  await second.kill();
});

test("with FORKEX_QUIET=0 every gate is refused with a sentence, and calls go on as ever", { timeout: 60_000 }, async () => {
  const off = await start("off.sqlite", { FORKEX_QUIET: "0" });
  await claims(off);
  isRefused(await off.ask("host", "POST", "/forkex/gate?run=r", gate));
  assert.equal((await off.ask("host", "GET", "/forkex/gate?run=r&id=gate-1")).status, 404);
  assert.equal((await claims(off)).seq, 1);
  assert.equal((await off.ask("machine", "POST", "/forkex/gate?run=r", gate)).status, 403, "a machine still learns nothing");
  await off.kill();
});

test("a service that hands over to a collector refuses every gate, and hands over nothing of who waits", { timeout: 60_000 }, async () => {
  await new Promise<void>((resolve) => collector.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(collector.address() as AddressInfo).port}`;
  const service = await start("handing.sqlite", { TOKEN_OF_THIS_TEST: "token-of-this-test-0123456789" }, { collect: { url, token: "TOKEN_OF_THIS_TEST" } });
  await claims(service);
  isRefused(await service.ask("host", "POST", "/forkex/gate?run=r", gate));
  await claims(service);
  await until("both claims at the collector", () => handed.join("").split("/forkex/claim").length > 2, 20_000);
  assert.doesNotMatch(handed.join(""), /waits/i);
  await service.kill();
});
