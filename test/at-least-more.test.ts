// What else the calls that are certainly undone have to hold: many machines that came from one line, a long line, the
// client's own method, and a run's name as a shell takes it.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Carried, Report } from "../src/core/ledger.ts";
import { atLeast } from "../src/core/memory.ts";
import { Run } from "../src/virtax.ts";

interface Made { machine: string; from?: string; at?: number; replaces?: string; closed?: 0 | 1 }
/** Each machine has one epoch and made `calls` calls, unless it says otherwise. */
const report = (made: Made[], carried: Carried[] = [], calls = 3): Report => ({
  run: "r", verdict: "UNVERIFIED", count: made.length * calls, carried, problems: [{ kind: "unclosed", detail: "one has not said it is done" }],
  machines: made.map(({ machine, from = null, replaces = null }) => ({ machine, from, replaces })),
  epochs: made.map(({ machine, from, at = 1, closed = 1 }) => ({ id: `r/${machine}`, machine, parent: from === undefined ? null : `r/${from}`, at: from === undefined ? null : at, closed, operations: calls, lacks: [] })),
  operations: made.flatMap(({ machine }) => Array.from({ length: calls }, (_, index) => ({ epoch: `r/${machine}`, seq: index + 1, machine, name: "chat", outcome: "ok" as const, response: `${machine}${index + 1}`, from: null }))),
});
const undone = (said: Report): string => {
  const answer = atLeast(said);
  assert.ok(answer.sure, answer.sure ? "" : answer.why);
  return answer.undone.map(({ response }) => response).join(" ");
};

const line: Made[] = [{ machine: "A" }, { machine: "B", from: "A", replaces: "A" }];
const exact: Made = { machine: "C", from: "B", replaces: "B" }, over: Made[] = [{ machine: "X", from: "B", closed: 0 }, { machine: "D", from: "X", replaces: "X" }];
for (const [what, made] of [["first", [...line, exact, ...over]], ["last", [...line, ...over, exact]]] as const) {
  test(`what a machine may remember over a crash counts, also when the one that came straight down the same line is asked ${what}`, () => {
    assert.equal(undone(report([...line, exact])), "A2 A3 B2 B3", "control");
    assert.equal(undone(report([...made])), "X2 X3");
  });
}
test("an answer that was carried from an epoch that the machine never came from makes the list shorter, and not unsure", () => {
  const made: Made[] = [...line, { machine: "S", from: "A", replaces: "B" }];
  assert.equal(undone(report(made)), "A2 A3 B1 B2 B3", "control");
  assert.equal(undone(report(made, [{ machine: "S", origin: "r/B#2", response: "other" }])), "A2 A3 B3");
});
test("a line of 20,000 machines, and as many copies of one, take no longer than their size asks for", () => {
  const long = Array.from({ length: 20_000 }, (_, index): Made => (index === 0 ? { machine: "m0", closed: 0 } : { machine: `m${index}`, from: `m${index - 1}`, replaces: `m${index - 1}` }));
  const wide = [...long.slice(0, 10_000), ...Array.from({ length: 10_000 }, (_, index): Made => ({ machine: `copy${index}`, from: "m9999" }))];
  for (const made of [long, wide]) {
    const said = report(made), began = performance.now();
    assert.ok(atLeast(said).sure);
    // Passing the whole line for each machine takes minutes.
    assert.ok(performance.now() - began < 5_000, `${Math.round(performance.now() - began)} ms`);
  }
});

const names = ["night_1.a-b", "my run", "it's", "$(date)", "a\nb"];
/** The runs that the service was asked about. */
const asked: string[] = [];
const server = createServer(({ url }, answer) => {
  const run = new URL(url!, "http://x.invalid").searchParams.get("run")!;
  asked.push(run);
  answer.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ...report([...line]), run }));
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
after(() => server.close());
const service = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
test("the client answers what atLeast does of the run's report", async () => {
  const run = new Run({} as ConstructorParameters<typeof Run>[0], { run: "r", service });
  assert.deepEqual(await run.undoneAtLeast(), atLeast(report([...line])));
});
test("the line about --at-least has the run's name as a shell takes it", async () => {
  for (const [index, as] of ["night_1.a-b", "'my run'", "'it'\\''s'", "'$(date)'", "'a\\nb'"].entries()) {
    const out = await new Promise<string>((resolve) => void execFile(process.execPath, [fileURLToPath(new URL("../src/cli.ts", import.meta.url)), "undone", names[index]!], { env: { ...process.env, FORKEX_SERVICE: service }, timeout: 20_000 }, (_error, said) => resolve(said)));
    assert.equal(out, `not sure: the run is UNVERIFIED\nforkex undone ${as} --at-least lists those that are certain\n`);
  }
});
test("the command in that line works as it is printed", async () => {
  const bin = mkdtempSync(join(tmpdir(), "forkex-bin-"));
  after(() => rmSync(bin, { recursive: true, force: true }));
  writeFileSync(join(bin, "forkex"), `#!/bin/sh\nexec "${process.execPath}" --no-warnings "${fileURLToPath(new URL("../src/cli.ts", import.meta.url))}" "$@"\n`, { mode: 0o755 });
  const typed = (command: string, ...args: string[]): Promise<{ code: number | null; out: string }> => new Promise((resolve) => {
    const child = execFile("/bin/sh", ["-c", command, "sh", ...args], { env: { ...process.env, PATH: `${bin}:${process.env["PATH"]}`, FORKEX_SERVICE: service }, timeout: 20_000 }, (_error, out, err) => resolve({ code: child.exitCode, out: out + err }));
  });
  for (const name of ["night", "it's my run", "-night", "--json", "-it's my run"]) {
    asked.length = 0;
    const plain = await typed('forkex undone -- "$1"', name), command = /^(forkex undone .*) lists those that are certain$/m.exec(plain.out)?.[1];
    assert.ok(command, `${name}: ${plain.out}`);
    const { code, out } = await typed(command);
    assert.equal(code, 0, `${command}: ${out}`);
    assert.match(out, /^At least 2 calls are undone: /m);
    assert.deepEqual(asked, [name, name], command);
  }
  assert.match((await typed("forkex undone -- -night")).out, /^forkex undone --at-least -- -night lists/m);
});
