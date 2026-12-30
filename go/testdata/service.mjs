// Starts the real service with a ledger in memory, for the Go tests. It ends when its input is closed.
//
// `agent` and `peer` take every caller for the machine that was last named at `control`. To the service, a process
// that is taken for another machine from some moment on is a copy. `host` takes every caller for the worker's host.
import { createServer } from "node:http";
import { Ledger } from "../../src/core/ledger.ts";
import { serve } from "../../src/service/server.ts";

const ledger = new Ledger(":memory:");
const listen = (server) => new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${server.address().port}`));
});

const machines = { agent: undefined, peer: undefined };
const machineAt = (name) => serve(ledger, {
  whoIs: async () => (machines[name] === undefined ? undefined : { id: machines[name] }),
  isHost: () => false,
});
const control = createServer((request, response) => {
  const url = new URL(request.url, "http://control");
  machines[url.pathname.slice(1)] = url.searchParams.get("machine");
  response.end("ok");
});

const urls = {
  agent: await listen(machineAt("agent")),
  peer: await listen(machineAt("peer")),
  host: await listen(serve(ledger, { whoIs: async () => undefined, isHost: () => true })),
  control: await listen(control),
};
process.stdin.on("end", () => process.exit(0)).resume();
console.log(JSON.stringify(urls));
