// The code that the README, its guide and the page print, run as it stands there. Changed are only the addresses, the length of the waits, and what the model answers.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "../src/core/ledger.ts";
import { tell } from "../src/service/server.ts";

const root = join(import.meta.dirname, ".."), scratch = mkdtempSync(join(tmpdir(), "forkex-examples-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
const read = (path: string): string => readFileSync(join(root, path), "utf8");
const [agent, rollback, ...others] = [...read("README.md").matchAll(/```js\n(.*?)```/gs)].map(([, code]) => code!);
const once = (code: string, from: string, to: string): string => {
  assert.equal(code.split(from).length, 2, `the example has this once: ${from}`);
  return code.replace(from, () => to);
};
const client = (code: string): string => once(code, 'from "forkex"', `from ${JSON.stringify(new URL("../src/client/index.ts", import.meta.url).href)}`);
const promptsOf = (code: string): string[] => [...code.matchAll(/await ask\("([^"]+)"\)/g)].map(([, prompt]) => prompt!);
/** Without a status when the program had to be ended. */
const run = (args: string[], timeout: number): Promise<{ status: number | null; out: string; err: string }> => new Promise((resolve) => {
  const child = execFile(process.execPath, args, { timeout, killSignal: "SIGKILL" }, (_error, out, err) => resolve({ status: child.exitCode, out, err }));
});

test("the page's block makes the README agent's calls, in the same order, before it closes", async () => {
  const [, block] = /<pre[^>]*><code>(<span>import \{ Forkex \}.*?)<\/code>/s.exec(read("site/public/index.html"))!;
  const code = block!.replace(/<\/span>/g, "\n").replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  const ledger = new Ledger(":memory:");
  const service = createServer(async (request, response) => {
    let body = "";
    for await (const part of request) body += part;
    response.end(JSON.stringify(tell(ledger, "machine", request.url!, body)));
  });
  await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve));
  try {
    const file = join(scratch, "page.mjs");
    writeFileSync(file, `const callModel = async (prompt) => { console.log(prompt); return { id: "answer to " + prompt }; };\n${once(client(code), "http://10.64.255.201:4318", `http://127.0.0.1:${(service.address() as AddressInfo).port}`)}`);
    const { status, out, err } = await run([file], 30_000);
    assert.equal(status, 0, err);
    assert.equal(promptsOf(agent!).length, 2, "control: the README's agent makes two calls");
    assert.deepEqual(out.trim().split("\n"), promptsOf(agent!));
    ledger.expect("nightly-review", [{ machine: "machine", from: null }]);
    const { verdict, count } = ledger.report("nightly-review");
    assert.deepEqual([verdict, count], ["VERIFIED", 2]);
  } finally { service.close(); }
});

let plays = 0;
/** Runs rollback.mjs with this agent. */
async function play(itsAgent: string, program = rollback!): Promise<{ failure?: string; verdict: string; count: number; undone: number | null }> {
  const folder = join(scratch, `play-${++plays}`), file = join(folder, "rollback.mjs");
  mkdirSync(join(folder, "node_modules"), { recursive: true });
  symlinkSync(join(root, "node_modules/virtax"), join(folder, "node_modules/virtax"));
  writeFileSync(join(folder, "forkex-0.1.0.tgz"), "");
  writeFileSync(join(folder, "agent.mjs"), once(client(itsAgent), "pause(20_000)", "pause(4_000)"));
  writeFileSync(file, once(once(program, '"forkex/virtax"', JSON.stringify(new URL("../src/virtax.ts", import.meta.url).href)), '{ run: "nightly-review" }', '{ run: "nightly-review", service: "SERVICE" }'));
  const { status, out, err } = await run(["--no-warnings", join(root, "test/example-run.ts"), folder, file], 60_000);
  assert.equal(status, 0, `rollback.mjs did not end: ${err}`);
  return JSON.parse(out.trim().split("\n").at(-1)!);
}
const answering = "async (prompt) => ({ id: `answer-${Date.now()}` })";

test("the README has two programs, and they give the report that it prints", async () => {
  assert.equal(others.length, 0);
  const { failure, ...rest } = await play(agent!);
  assert.equal(failure, undefined);
  assert.deepEqual(rest, { verdict: "VERIFIED", count: 3, undone: 1 });
});

test("rollback.mjs ends with an error when the first call fails", async () => {
  const { failure } = await play(once(agent!, answering, 'async () => { throw new Error("no such key"); }'));
  assert.match(failure!, /Call 1 gave no answer ID, and mch_\w+ is \w+\.\nSee npx forkex report nightly-review\./);
});

test("rollback.mjs ends with an error when the first answer has no ID", async () => {
  assert.match((await play(once(agent!, answering, "async () => ({})"))).failure!, /Call 1 gave no answer ID/);
});

test("rollback.mjs ends with an error when the agent stops before its first call", async () => {
  assert.match((await play(`${agent!.split("\n").slice(0, 2).join("\n")}\nprocess.exit(1);\nawait pause(20_000);\n`)).failure!, /Call 1 gave no answer ID, and mch_\w+ is stopped/);
});

test("rollback.mjs gives up when the first call never ends", async () => {
  const waiting = once(agent!, answering, "() => new Promise(() => setInterval(() => {}, 1_000))");
  assert.match((await play(waiting, once(rollback!, "AbortSignal.timeout(300_000)", "AbortSignal.timeout(8_000)"))).failure!, /Call 1 gave no answer ID, and mch_\w+ is running/);
});

test("the guide's waits for an agent that keeps running see its second call, and the new machine's", async () => {
  const [, first, second] = /( *await answers\(2, current\);[^\n]*)\n( *await answers\(3, newMachine\);[^\n]*)\n/.exec(read("docs/USING.md"))!;
  const waits = [...rollback!.matchAll(/^await machine\.until\(\w+, "stopped".*$/gm)].map(([line]) => line);
  assert.equal(waits.length, 2);
  const { failure, count } = await play(once(agent!, "await forkex.close();", "setInterval(() => {}, 1_000);"), once(once(rollback!, waits[0]!, first!), waits[1]!, second!));
  assert.equal(failure, undefined);
  assert.equal(count, 3);
});
