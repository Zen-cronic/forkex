// The progress lines of a live run, which a viewer of the film reads. The runner really runs, against Virtax's fake control
// plane and a real ledger. The machines are made up: they are done as soon as they are released. `sudo` does nothing here.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { control } from "virtax/testing";
import { Ledger } from "../src/core/ledger.ts";
import type { RunOptions } from "../src/live/experiment.ts";
import { serve } from "../src/service/server.ts";

const scratch = mkdtempSync(join(tmpdir(), "forkex-live-lines-")), cwd = process.cwd();
let service: Server | undefined, closeCluster = async (): Promise<void> => {}, runExperiment: (options: RunOptions) => Promise<string>;
after(async () => {
  await closeCluster();
  service?.closeAllConnections();
  service?.close();
  process.chdir(cwd);
  rmSync(scratch, { recursive: true, force: true });
});
before(async () => {
  service = serve(new Ledger(":memory:"), { whoIs: async () => undefined, isHost: () => true });
  await new Promise<void>((resolve) => service!.listen(0, "127.0.0.1", resolve));
  const released = new Set<string>();
  const cluster = await control({ exec: ({ machine, command }) => {
    const machines = [...(cluster.state["machines"] as Map<string, { id: string; name: string }>).values()];
    for (const { id, name } of machines) if (name.endsWith("-provider")) cluster.files(id).set("/data/receipts.jsonl", { type: "ENTRY_TYPE_FILE", bytes: Buffer.from("") });
    if (/method:\s*"POST"/.test(command.join(" "))) released.add(machine);
    return { output: JSON.stringify({ phase: released.has(machine) ? "done" : "barrier", pid: 1, wall: Date.now(), marker: "marker", startedAt: 1, counter: 1, answers: [] }) };
  } });
  closeCluster = () => cluster.close();
  for (const folder of ["bin", "dist"]) mkdirSync(join(scratch, folder));
  writeFileSync(join(scratch, "bin/sudo"), "#!/bin/sh\n", { mode: 0o755 });
  for (const bundle of ["guest", "recorder"]) writeFileSync(join(scratch, `dist/${bundle}.mjs`), "// nothing\n");
  Object.assign(process.env, {
    PATH: `${join(scratch, "bin")}:${process.env["PATH"]}`, VIRTAX_API: `127.0.0.1:${cluster.server.port}`, VIRTAX_API_KEY: "a-test-key",
    FORKEX_URL: `http://127.0.0.1:${(service.address() as AddressInfo).port}`,
  });
  process.chdir(scratch);
  ({ runExperiment } = await import("../src/live/experiment.ts"));
});

/** What a run says, without the seconds that each line begins with. */
async function said(options: Partial<RunOptions>): Promise<string[]> {
  const { error } = console, lines: string[] = [];
  console.error = (line: string) => void lines.push(line);
  try {
    await runExperiment({ agent: "forkex", checkpoint: "between", children: 2, flush: false, directory: join(scratch, "runs"), ...options });
  } finally { console.error = error; }
  return lines.map((line) => /^\d+\.\ds (.+)$/.exec(line)?.[1] ?? assert.fail(`no seconds before: ${line}`));
}
const first = ["machines booted", "agent paused, ready for the point"];

test("a fork is a point that was saved and copies that run", async () => {
  assert.deepEqual(await said({}), [...first, "point saved, copies made", "copies running", "released", "done"]);
  assert.deepEqual(await said({ agent: "stock" }), [...first, "point saved", "copies made", "copies running", "released", "done"]);
});

test("a viewer sees that Forkex is killed and that it is back", async () => {
  const lines = await said({ kill: { what: "service", after: 50 } });
  assert.deepEqual(lines.filter((line) => /Forkex/.test(line)), ["killing Forkex", "Forkex is back"]);
  assert.ok((await said({ kill: { what: "fork", after: 50 } })).includes("killing one copy"));
});
