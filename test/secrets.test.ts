// Y7: a secret is taken out of a text before the text is cut, or a part of it stays and nobody finds it any more.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ask } from "../src/ask.ts";
import { HelperFailed, runs, without } from "../src/live/helper.ts";
import { Run, type RunClient } from "../src/virtax.ts";

const scratch = mkdtempSync(join(tmpdir(), "forkex-secrets-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
/** Made for this test, and of use nowhere. */
const token = "0a1b2c3d4e5f60718293a4b5c6d7e8f90112233445566778899aabbccddeeff0", secrets = new Map([[token, "[token]"]]);
const parts = (text: string): string[] => Array.from({ length: token.length - 11 }, (_, at) => token.slice(at, at + 12)).filter((part) => text.includes(part));

test("a secret is taken out in whole, and each part of it that has 12 characters or more", () => {
  assert.equal(without(`a ${token} b`, secrets), "a [token] b");
  for (let from = 0; from <= token.length - 12; from++) {
    assert.equal(without(`<${token.slice(from)}>`, secrets), "<[token]>");
    assert.equal(without(`<${token.slice(0, token.length - from)}>`, secrets), "<[token]>");
  }
  assert.equal(without(`${token.slice(0, 40)}\n${token.slice(40)}`, secrets), "[token]\n[token]");
  assert.equal(without("nothing of it", secrets), "nothing of it");
  assert.equal(without("a short one, and more", new Map([["short", "[token]"], ["", "[key]"]])), "a [token] one, and more");
});

test("whatever a program says before and after a token, no part of it is left in what is kept of its output", async () => {
  const path = join(scratch, "helper");
  for (const after of [0, 330, 350, 390, 399, 5_000, 70_000]) {
    writeFileSync(path, `#!${process.execPath}\nconst t = process.env.HELPER_TOKEN; process.stderr.write("x".repeat(500) + t + " ".repeat(${after}) + "the end"); process.exitCode = 3;\n`, { mode: 0o755 });
    process.env["HELPER_TOKEN"] = token;
    const failed = await runs(path, "worker", { ms: 20_000, secrets }).then(() => assert.fail("it failed"), (error: unknown) => error as HelperFailed);
    delete process.env["HELPER_TOKEN"];
    assert.ok(failed instanceof HelperFailed);
    assert.equal(failed.message, "helper ended with 3");
    assert.deepEqual(parts(failed.said), [], `${after} characters after it`);
    assert.ok(failed.said.endsWith("the end") && failed.said.length <= 400);
  }
});

test("a program that can't be run, that takes too long, or that prints no JSON is named without its path or its output", async () => {
  const path = join(scratch, "not-a-program");
  writeFileSync(path, token, { mode: 0o644 });
  await assert.rejects(runs(path, "x", { ms: 5_000, secrets }), (error: Error) => error.message === "not-a-program can't be run (EACCES)");
  writeFileSync(path, "#!/bin/sh\nexec sleep 20\n");
  chmodSync(path, 0o755);
  await assert.rejects(runs(path, "x", { ms: 200, secrets }), (error: Error) => error.message === "not-a-program did not end within 0.2 s");
});

test("an answer that repeats the token is cut only after the token was taken out", async () => {
  const headers = { authorization: `Bearer ${token}` };
  for (const before of [0, 330, 345, 380, 395]) {
    const text = `${"x".repeat(before)}${token} and more`;
    for (const status of [401, 502]) {
      const { message } = await ask(async () => new Response(text, { status }), "http://collector.invalid", { headers }).then(() => assert.fail(), (error: Error) => error);
      assert.deepEqual(parts(message), [], `${status} after ${before}`);
    }
    // Not JSON, and JSON that is no confirmation
    for (const answer of [text, JSON.stringify({ error: text })]) {
      const run = new Run({} as RunClient, { run: "r", collect: { url: "http://collector.invalid", token }, fetch: async () => new Response(answer) });
      const { message } = await run.expect({ id: "mch_a" } as never).then(() => assert.fail(), (error: Error) => error);
      assert.deepEqual(parts(message), [], message);
    }
  }
});
