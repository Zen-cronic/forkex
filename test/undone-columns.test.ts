// How `forkex undone` lays out its calls: in columns, where one very long name doesn't make every line as long.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import type { Report } from "../src/core/ledger.ts";

const names = ["chat", "x".repeat(60), "y".repeat(5_000), "chat"], run = `${"a-long-name-of-a-run-".repeat(5)}1`;
/** A machine whose calls after the first are undone, for another took its place and closed. */
const report: Report = {
  run, verdict: "VERIFIED", count: 5, carried: [], problems: [],
  machines: [{ machine: "mch_a", from: null, replaces: null }, { machine: "mch_b", from: "mch_a", replaces: "mch_a" }],
  epochs: [{ id: `${run}/mch_a/1`, machine: "mch_a", parent: null, at: null, closed: 1, operations: 5, lacks: [] }, { id: `${run}/mch_b/1`, machine: "mch_b", parent: `${run}/mch_a/1`, at: 1, closed: 1, operations: 0, lacks: [] }],
  operations: ["kept", ...names].map((name, index) => ({ epoch: `${run}/mch_a/1`, seq: index + 1, machine: "mch_a", name, outcome: "ok", response: `msg_${index + 1}`, from: null })),
};
const server = createServer((_, answer) => answer.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(report)));
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
after(() => server.close());

test("a column is padded to 60 at most, the run's own name aside, and a longer name sticks out", async () => {
  const service = `http://127.0.0.1:${(server.address() as AddressInfo).port}`, cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const out = await new Promise<string>((resolve) => void execFile(process.execPath, [cli, "undone", run], { env: { ...process.env, FORKEX_SERVICE: service }, timeout: 20_000 }, (_error, said) => resolve(said)));
  const line = (call: string, name: string, machine: string, seq: string, id: string): string => `  ${call.padEnd(`${run}/mch_a/1#2`.length)}  ${name.padEnd(60)}  ${machine.padEnd(7)}  ${seq.padEnd(12)}  ${id}`;
  assert.deepEqual(out.split("\n"), ["4 undone calls", line("Call", "Name", "Machine", "Its call no.", "ID of the answer"), ...names.map((name, index) => line(`${run}/mch_a/1#${index + 2}`, name, "mch_a", `${index + 2}`, `msg_${index + 2}`)), ""]);
});
