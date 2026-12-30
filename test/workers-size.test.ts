// P2: one run of 200 journals, 1,000 machines and 20,000 operations. It prints how long the report takes and how much memory
// the process that makes it needs at most. Neither is promised, so this runs only when it is asked for:
//   FORKEX_SIZE=yes node --test test/workers-size.test.ts
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertVerified, Cluster, loadCollector, Memory, type Reported } from "./workers.ts";

const [workers, machines, each] = [200, 1_000, 20] as const;
const scratch = mkdtempSync(join(tmpdir(), "forkex-size-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

test("P2: a run of 200 journals, 1,000 machines and 20,000 operations", { skip: process.env["FORKEX_SIZE"] !== "yes" && "takes a while: FORKEX_SIZE=yes" }, async (context) => {
  const names = Array.from({ length: workers }, (_, index) => `worker-${index}`), cluster = await Cluster.of(...names), Collector = await loadCollector();
  const all: Memory[] = [new Memory(cluster, "m0")];
  cluster.expect("r", ["m0", null]);
  for (let index = 0; index < machines; index++) {
    // Each machine is a fork of an earlier one, and does its work on three workers.
    const memory = all[index]!;
    for (let call = 0; call < each; call++) {
      memory.call(names[(index * 7 + Math.floor(call / 7) * 61) % workers]!, `${memory.machine} ${call}`);
      if (call !== each / 2) continue;
      for (let child = index * 4 + 1; child <= index * 4 + 4 && child < machines; child++) {
        all[child] = memory.copy(`m${child}`);
        cluster.expect("r", [`m${child}`, memory.machine]);
      }
    }
    memory.close(names[(index * 13) % workers]!);
  }
  const file = join(scratch, "collected.sqlite"), collector = new Collector(file), entries = cluster.all().length;
  for (const { run, machines: declared } of cluster.declared) collector.expect(run, declared);
  let from = performance.now();
  for (const name of names) cluster.deliver(name, { to: collector });
  const taking = performance.now() - from;
  collector.close();
  // A process of its own, so that nothing of what was needed to make this run is counted.
  const program = `
    const { Collector } = await import(${JSON.stringify(new URL("../src/core/collector.ts", import.meta.url).href)});
    const from = performance.now(), collector = new Collector(${JSON.stringify(file)}), opened = performance.now();
    const report = collector.report("r"), done = performance.now();
    const { verdict, count, problems, workers, epochs } = report;
    process.stdout.write(JSON.stringify({ verdict, count, problems: problems.slice(0, 5), journals: workers.length, each: [...new Set(epochs.map(({ operations }) => operations))], epochs: epochs.length, opening: opened - from, reporting: done - opened, peak: process.resourceUsage().maxRSS * 1024 }));`;
  from = performance.now();
  const { stdout, stderr, status } = spawnSync(process.execPath, ["--input-type=module", "-e", program], { encoding: "utf8", timeout: 600_000 });
  assert.equal(status, 0, stderr.slice(0, 1_000));
  const said = JSON.parse(stdout) as Reported & { journals: number; each: number[]; epochs: unknown; opening: number; reporting: number; peak: number };
  context.diagnostic(`${entries} entries, ${Math.round(statSync(file).size / 2 ** 20)} MiB in the collector's file, taken in ${Math.round(taking)} ms`);
  context.diagnostic(`opened in ${Math.round(said.opening)} ms, reported in ${Math.round(said.reporting)} ms, at most ${Math.round(said.peak / 2 ** 20)} MiB of memory`);
  assertVerified(said, machines * each);
  assert.deepEqual([said.journals, said.epochs, said.each], [workers, machines, [each]]);
});
