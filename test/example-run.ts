// Runs a program that forks machines, given by its path, against Virtax's fake control plane and a real ledger, and prints what the ledger says at the end.
// Each machine is a process here that runs the agent.mjs it was given. One made from a point starts anew, and hears again what the first one heard before the point, so that it holds the same memory.
import { spawn, type ChildProcess } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { control } from "virtax/testing";
import { Ledger } from "../src/core/ledger.ts";
import { undoneIn } from "../src/core/memory.ts";
import { serve, tell } from "../src/service/server.ts";
import { allow } from "./only-fake.ts";

const [folder, program] = process.argv.slice(2) as [string, string];
/** The claim and the answer of the call before the point. */
const beforePoint = 2;
const ledger = new Ledger(":memory:"), plane = await control(), agents: ChildProcess[] = [], started = new Set<string>();
allow(plane.server.port);
plane.state["controls"][0].at = "control.invalid";
const host = serve(ledger, { isHost: () => true, whoIs: async () => undefined });
await new Promise<void>((resolve) => host.listen(0, "127.0.0.1", resolve));
const { port } = host.address() as AddressInfo;
allow(port);
Object.assign(process.env, { VIRTAX_API: `127.0.0.1:${plane.server.port}`, VIRTAX_API_KEY: "a-test-key" });

const heard: string[] = [];
async function play(id: string, machine: { labels: Record<string, string>; phase: string; wanted: string }, before: string[]): Promise<void> {
  const service = createServer(async (request, response) => {
    let body = "";
    for await (const part of request) body += part;
    const known = before.shift(), answer = known ?? JSON.stringify(tell(ledger, id, request.url!, body, machine.labels["forkex.run"]));
    if (started.size === 1) heard.push(answer);
    response.writeHead(200, { "content-type": "application/json" }).end(answer);
  });
  await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve));
  const agent = join(folder, id, "agent.mjs");
  writeFileSync(agent, readFileSync(agent, "utf8").replace("http://10.64.255.201:4318", `http://127.0.0.1:${(service.address() as AddressInfo).port}`));
  const child = spawn(process.execPath, [agent], { stdio: "ignore" });
  agents.push(child);
  child.on("exit", () => { machine.phase = machine.wanted = "PHASE_STOPPED"; });
}
setInterval(() => {
  for (const [id, machine] of plane.state["machines"]) {
    if (started.has(id)) continue;
    const files = plane.files(id), [first] = started, at = join(folder, id);
    if (first === undefined && !files.has("/app/ready")) continue;
    started.add(id);
    if (first === undefined) {
      mkdirSync(at);
      writeFileSync(join(at, "agent.mjs"), files.get("/app/agent.mjs")!.bytes!);
    } else cpSync(join(folder, "agent.mjs"), join(at, "agent.mjs"), { recursive: true });
    void play(id, machine, first === undefined ? [] : heard.slice(0, beforePoint));
  }
}, 20);

const stop = (): void => { for (const agent of agents) agent.kill("SIGKILL"); };
// A program that waits for ever leaves no process behind.
setTimeout(() => {
  stop();
  console.error("it was still running after 45 seconds");
  process.exit(1);
}, 45_000);
process.chdir(folder);
writeFileSync(program, readFileSync(program, "utf8").replace("SERVICE", `http://127.0.0.1:${port}`));
let failure: string | undefined;
try {
  await import(pathToFileURL(program).href);
} catch (error) {
  failure = String(error);
}
stop();
const report = ledger.report("nightly-review"), undone = undoneIn(report);
console.log(JSON.stringify({ failure, verdict: report.verdict, count: report.count, undone: undone.sure ? undone.undone.length : null }));
process.exit(0);
