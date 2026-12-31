// Y2: the guide's code for when a report is complete, run as it is printed, against a real collector and a real journal.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OciMachine } from "virtax";
import { Collector } from "../src/core/collector.ts";
import { Station } from "../src/core/station.ts";
import { serveCollector } from "../src/service/collect.ts";
import { Run, type RunClient } from "../src/virtax.ts";
import { Memory, type Cluster } from "./workers.ts";

const token = "token-of-this-test-0123456789", scratch = mkdtempSync(join(tmpdir(), "forkex-guide-")), servers: Server[] = [];
after(() => {
  for (const server of servers) { server.closeAllConnections(); server.close(); }
  rmSync(scratch, { recursive: true, force: true });
});
const guide = readFileSync(new URL("../docs/USING.md", import.meta.url), "utf8"), section = guide.slice(guide.indexOf("### When a report is complete"));
const [, code] = /```ts\n(.*?)```/s.exec(section)!;
const file = join(scratch, "guide.ts");
writeFileSync(file, `export async function follow(run, console) {\n${code}\nreturn { report, complete: isComplete() };\n}\n`);
const { follow } = await import(file) as { follow: (run: Run, out: { log: (...said: unknown[]) => void }) => Promise<{ report: { verdict: string; count: number }; complete: boolean }> };

/** A machine that has called and closed, and all of that is with the collector. Then it calls and closes again, and that is not. */
async function world() {
  let ago = 3_000;
  const collector = new Collector(":memory:"), station = new Station(":memory:", { worker: "worker-1", now: () => Date.now() - ago }), server = serveCollector(collector, { token });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const run = new Run({} as RunClient, { run: "r", collect: { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token } });
  await run.expect({ id: "A" } as unknown as OciMachine);
  let handed = 0;
  const handOver = (): void => {
    const entries = station.entries(handed, 1_000);
    handed += entries.length;
    collector.take({ journal: station.journal, worker: "worker-1" }, entries, station.now(), handed);
  };
  const memory = new Memory({ tell: (_worker: string, machine: string, path: string, body: string) => station.tell(machine, path, body) } as unknown as Cluster, "A");
  memory.call("worker-1");
  memory.close("worker-1");
  // It has had nothing more for 3 s, and says so.
  ago = 0;
  handOver();
  memory.call("worker-1");
  memory.close("worker-1");
  return { run, handOver };
}

test("the guide's loop doesn't take a VERIFIED report of the calls that had arrived by then for the whole run", { timeout: 60_000 }, async () => {
  const { run, handOver } = await world(), early = await run.report();
  assert.deepEqual([early.verdict, early.count], ["VERIFIED", 1], "control: this is what a loop that asks for the verdict alone would take");
  const start = Date.now(), handing = setInterval(() => { if (Date.now() - start > 1_500) handOver(); }, 300);
  const { report, complete } = await follow(run, { log: () => {} }).finally(() => clearInterval(handing));
  assert.deepEqual([report.verdict, report.count, complete], ["VERIFIED", 2, true]);
});

test("when the rest never arrives, the guide's code says that the report is not complete, though it is VERIFIED", { timeout: 60_000 }, async () => {
  const { run } = await world(), said: unknown[][] = [];
  const { report, complete } = await follow(run, { log: (...parts) => void said.push(parts) });
  assert.deepEqual([report.verdict, report.count, complete], ["VERIFIED", 1, false]);
  assert.match(String(said.at(-1)![0]), /not complete/);
});

test("the guide says that a report can be VERIFIED before the next call has arrived", () => {
  assert.match(section.slice(0, section.indexOf("```ts")), /`VERIFIED` for a while/);
});
