// The recorded run on OpenAI: what `npm run replay` says of it, that it notices a change, and that the recording has
// nothing in it that is not for everybody. And the script of the guide that fetches OpenAI's list, against a stand-in.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordsIn } from "../src/core/compare-list.ts";

const root = join(import.meta.dirname, ".."), evidence = join(root, "evidence/2026-12-31-openai"), script = join(root, "scripts/compare-recorded.ts");
const scratch = mkdtempSync(join(tmpdir(), "forkex-recorded-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
const [run] = readdirSync(evidence) as [string];
const replay = (folder: string): { status: number | null; stdout: string; stderr: string } => spawnSync(process.execPath, ["--no-warnings", script, folder], { encoding: "utf8" });

describe("the recorded run on OpenAI", () => {
  test("it is as it must be: 8 calls in both lists, and one that went past Forkex", () => {
    const { status, stdout } = replay(evidence);
    assert.equal(status, 0, stdout);
    assert.match(stdout, /: VERIFIED, 8 calls, 2 of them undone\. OpenAI's list has 9\.\n {2}the whole list: 8 are the same, and 1 went past Forkex on purpose/);
  });
  let copies = 0;
  const changes: [string, string, (text: string) => string][] = [
    ["a call taken out of OpenAI's list", "provider-list.jsonl", (text) => text.replace(/\{"id":[^}]+\}\},/, "")],
    ["another answer ID in OpenAI's list", "provider-list.jsonl", (text) => text.replace(/"id":"chatcmpl-\w/, "\"id\":\"chatcmpl-")],
    ["a list that isn't complete", "provider-list.jsonl", (text) => text.replace("\"has_more\":false", "\"has_more\":true")],
    ["the call past Forkex under the key of another", "provider-list.jsonl", (text) => text.replace(/(.*)("run":"[^"]+")\}/s, (_, before: string, its: string) => `${before}${its},"forkex":"${/"forkex":"([^"]+)"/.exec(before)![1]}"}`)],
    ["an answer's text in the list", "provider-list.jsonl", (text) => text.replace("\"created\"", "\"choices\":[],\"created\"")],
    ["a call taken out of the report", "report.json", (text) => { const report = JSON.parse(text); report.operations.pop(); report.count--; return JSON.stringify(report); }],
    ["another thing beside a page's calls", "provider-list.jsonl", (text) => text.replace("{\"data\"", "{\"choices\":[\"CANARY\"],\"data\"")],
    ["a text in place of an answer ID", "provider-list.jsonl", (text) => text.replace(/"id":"[^"]+"/, "\"id\":\"CANARY said this\"")],
    ["a page that isn't a list", "provider-list.jsonl", (text) => `"CANARY"\n${text}`],
    ["one machine twice in the memories, and another not at all", "memory.json", (text) => { const said = JSON.parse(text); said.second = said.first; return JSON.stringify(said); }],
    ["a machine more in the memories", "memory.json", (text) => { const said = JSON.parse(text); said.third = said.first; return JSON.stringify(said); }],
    ["a report that is UNVERIFIED", "report.json", (text) => text.replace("\"VERIFIED\"", "\"UNVERIFIED\"")],
    ["another list of undone calls", "undone.json", (text) => { const said = JSON.parse(text); said.undone.pop(); return JSON.stringify(said); }],
    ["a machine that remembers less", "memory.json", (text) => { const said = JSON.parse(text); said.second.remembered.pop(); return JSON.stringify(said); }],
    ["no call past Forkex in the manifest", "manifest.json", (text) => text.replace("\"what\": \"outside\"", "\"what\": \"wrapped\"")],
    ["a file that is cut off", "report.json", (text) => text.slice(0, 500)],
  ];
  for (const [what, file, change] of changes) {
    test(`it notices ${what}`, () => {
      const folder = join(scratch, String(++copies)), path = join(folder, run, file);
      cpSync(join(evidence, run), join(folder, run), { recursive: true });
      const text = readFileSync(path, "utf8"), changed = change(text);
      assert.notEqual(changed, text, "control: something is changed");
      writeFileSync(path, changed);
      const { status, stdout } = replay(folder);
      assert.equal(status, 1, stdout);
      assert.match(stdout, /is not as it must be/);
      assert.doesNotMatch(stdout, /CANARY/);
    });
  }
  test("of a file that is no JSON it says which one and which line, and repeats nothing of it", () => {
    for (const [file, change, said] of [
      ["provider-list.jsonl", (text: string) => text.replace("\"has_more\":false", "\"content\":CANARY"), "provider-list.jsonl is not JSON, see line 2"],
      ["provider-list.jsonl", (text: string) => `CANARY\n${text}`, "provider-list.jsonl is not JSON, see line 1"],
      ["report.json", (text: string) => text.replace(/("verdict": )"VERIFIED"/, "$1CANARY"), "report.json is not JSON"],
      ["undone.json", (text: string) => text.replace(/("sure": true),/, "$1 \"CANARY\""), "undone.json is not JSON, see line 2"],
      ["manifest.json", () => "CANARY", "manifest.json is not JSON"],
    ] as const) {
      const folder = join(scratch, String(++copies)), path = join(folder, run, file);
      cpSync(join(evidence, run), join(folder, run), { recursive: true });
      writeFileSync(path, change(readFileSync(path, "utf8")));
      assert.match(readFileSync(path, "utf8"), /CANARY/, "control");
      const { status, stdout, stderr } = replay(folder);
      assert.equal(status, 1);
      assert.doesNotMatch(stdout + stderr, /CANARY/);
      assert.equal(stdout, `${run} is not as it must be:\n  ${said}\n`);
    }
  });
  test("its files have no key, no text of a prompt or an answer, no path and no address", () => {
    assert.deepEqual(readdirSync(join(evidence, run)).sort(), ["manifest.json", "memory.json", "provider-list.jsonl", "report.json", "undone.json"]);
    for (const file of readdirSync(join(evidence, run))) assert.doesNotMatch(readFileSync(join(evidence, run, file), "utf8"), /\bsk-|bearer|"(content|messages|choices|input|request_id|organization|system_fingerprint)"|\/(home|Users|root|tmp)\/|\b\d+\.\d+\.\d+\.\d+\b|@/i, file);
  });
});

test("the guide's script fetches every page of the list, and writes nothing of the prompts and answers", async () => {
  const [, code] = /```js\n( *\/\/ list\.mjs[^]*?)```/.exec(readFileSync(join(root, "docs/USING.md"), "utf8"))!, asked: string[] = [];
  const one = (id: string) => ({ id, object: "chat.completion", created: 1, model: "m", metadata: { run: "nightly-review", forkex: `r/a/1#1-${"0".repeat(16)}` }, choices: [{ message: { content: "ANSWER" } }], input: [{ content: "PROMPT" }] });
  const server = createServer((request, response) => {
    asked.push(decodeURIComponent(request.url!));
    const isLast = request.url!.includes("after=");
    response.setHeader("content-type", "application/json").end(JSON.stringify({ object: "list", data: isLast ? [one("c-3")] : [one("c-1"), one("c-2")], has_more: !isLast }));
  });
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  try {
    const project = join(scratch, "project");
    mkdirSync(join(project, "node_modules"), { recursive: true });
    symlinkSync(join(root, "node_modules/openai"), join(project, "node_modules/openai"));
    writeFileSync(join(project, "list.mjs"), code!);
    const text = await new Promise<string>((resolve, reject) => {
      execFile(process.execPath, ["list.mjs", "nightly-review"], { cwd: project, timeout: 20_000, env: { PATH: process.env["PATH"], OPENAI_API_KEY: "made-up", OPENAI_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` } }, (error, out) => (error ? reject(error) : resolve(out)));
    });
    assert.deepEqual(asked, ["/v1/chat/completions?metadata[run]=nightly-review&limit=100", "/v1/chat/completions?metadata[run]=nightly-review&limit=100&after=c-2"]);
    assert.doesNotMatch(text, /PROMPT|ANSWER/);
    const { records, complete } = recordsIn(text, "nightly-review");
    assert.deepEqual([records.map(({ id }) => id), complete], [["c-1", "c-2", "c-3"], true]);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
