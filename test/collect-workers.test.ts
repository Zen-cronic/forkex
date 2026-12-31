// SW5: `forkex workers` says which workers reach the collector, before there is any run.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { Collector } from "../src/core/collector.ts";
import { Ledger } from "../src/core/ledger.ts";
import { serveCollector } from "../src/service/collect.ts";
import { serve } from "../src/service/server.ts";

const token = "token-of-this-test-0123456789", cli = join(import.meta.dirname, "../src/cli.ts");
const servers: Server[] = [];
after(() => { for (const server of servers) { server.closeAllConnections(); server.close(); } });
const listen = async (server: Server): Promise<string> => {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};
/** A collector whose clock the test sets. */
async function collector() {
  const time = { now: 1_800_000_000_000 }, url = await listen(serveCollector(new Collector(":memory:", { now: () => time.now }), { token }));
  const call = async (worker: string, journal: string): Promise<void> => {
    const { status } = await fetch(`${url}/forkex/journal`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ journal, worker, entries: [], upto: time.now, last: 0 }) });
    assert.equal(status, 200);
  };
  return { time, url, call };
}
const forkex = (url: string, args: string[] = [], env: Record<string, string> = { FORKEX_COLLECT_TOKEN: token }) => new Promise<{ status: number | null; out: string; err: string }>((resolve) => {
  const child = spawn(process.execPath, ["--no-warnings", cli, "workers", "--service", url, ...args], { env: { PATH: "", ...env }, stdio: ["ignore", "pipe", "pipe"] });
  let out = "", err = "";
  child.stdout.on("data", (part) => (out += part));
  child.stderr.on("data", (part) => (err += part));
  child.on("close", (status) => resolve({ status, out, err }));
});

test("each worker that called is printed with the time since, and the command exits 0 (SW5)", async () => {
  const { time, url, call } = await collector();
  await call("worker-1", "journal-b");
  time.now += 1_500;
  await call("worker-0", "journal-a");
  time.now += 400;
  assert.deepEqual(await forkex(url), { status: 0, out: "worker-0 (journal-): heard 0.4 s ago\nworker-1 (journal-): heard 1.9 s ago\n", err: "" });
});

test("a worker that has been silent for more than 10 s is named so, and the command exits 1 (SW5)", async () => {
  const { time, url, call } = await collector();
  await call("worker-1", "journal-b");
  time.now += 10_000;
  await call("worker-0", "journal-a");
  assert.equal((await forkex(url)).status, 0, "10 s are not more than 10 s");
  time.now += 1;
  const { status, out } = await forkex(url);
  assert.equal(status, 1);
  assert.match(out, /^worker-0 .*heard 0\.0 s ago\nworker-1 .*silent for 10\.0 s\n$/);
});

test("a worker that got another journal is judged by the one it has now (SW5)", async () => {
  const { time, url, call } = await collector();
  await call("worker-0", "old-journal");
  time.now += 60_000;
  await call("worker-0", "new-journal");
  assert.deepEqual(await forkex(url), { status: 0, out: "worker-0 (new-jour): heard 0.0 s ago\n", err: "" });
});

test("when no worker has called, it says so and exits 1 (SW5)", async () => {
  const { url } = await collector(), { status, out } = await forkex(url);
  assert.deepEqual([status, out], [1, "no worker has called since the collector was started\n"]);
});

test("--json prints the collector's answer (SW5)", async () => {
  const { time, url, call } = await collector();
  await call("worker-0", "journal-a");
  const { status, out } = await forkex(url, ["--json"]);
  assert.deepEqual([status, JSON.parse(out)], [0, { now: time.now, workers: [{ journal: "journal-a", worker: "worker-0", heard: time.now }] }]);
});

test("the route needs the token, and a host service has none (SW5)", async () => {
  const { url } = await collector();
  assert.equal((await fetch(`${url}/forkex/workers`)).status, 401);
  const wrong = await forkex(url, [], { FORKEX_COLLECT_TOKEN: "another-token-with-enough-letters" });
  assert.equal(wrong.status, 2);
  assert.match(wrong.err, /answered 401/);
  const service = await listen(serve(new Ledger(":memory:"), { whoIs: async () => undefined, isHost: () => true }));
  assert.deepEqual([(await forkex(service)).status, (await fetch(`${service}/forkex/workers`)).status], [2, 404]);
});

test("without the token it says what it needs, and it takes no run (SW5)", async () => {
  const { url } = await collector(), without = await forkex(url, [], {});
  assert.equal(without.status, 2);
  assert.match(without.err, /forkex workers asks the collector, and needs its token in FORKEX_COLLECT_TOKEN/);
  const more = await forkex(url, ["a-run"]);
  assert.equal(more.status, 2);
  assert.match(more.err, /^usage:/);
});
