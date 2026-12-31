// What a collector answers may repeat the token, and only a part of the answer is told. No part of the token may be in it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { loadHandOver, loadStation } from "./workers.ts";

/** Made for this test, and of use nowhere. */
const token = "Kq7-Zw3_Xv9.Tn5-Hb2_Rm8.Lc4-Pd6_";
const parts = Array.from({ length: token.length - 5 }, (_, at) => token.slice(at, at + 6));
/** Answers in which the token is at every place around the end of what is told. */
const around = Array.from({ length: token.length + 2 }, (_, at) => `${"x".repeat(400 - at)}${token} and more`);
const noPart = (said: string, why: string): void => {
  for (const part of parts) assert.ok(!said.includes(part), `${why}: a part of the token is told`);
};

/** What the service writes when the collector answers so. */
async function saidOf(status: number, body: string): Promise<string> {
  const [handOver, Station] = [await loadHandOver(), await loadStation()], station = new Station(":memory:", { worker: "one" }), stop = new AbortController(), said: string[] = [], { error } = console;
  console.error = (...all: unknown[]): void => { said.push(all.join(" ")); };
  try {
    await handOver(station, { url: "http://collector.test", token, signal: stop.signal, wait: async () => { stop.abort(); }, send: async () => new Response(body, { status }) });
  } finally {
    console.error = error;
    station.close();
  }
  assert.ok(said.length > 0, "control: it says what is wrong");
  return said.join("\n");
}
for (const [what, status] of [["a refusal", 401], ["an error", 500], ["a 200 that is no JSON", 200]] as const) {
  test(`${what} that repeats the token leaves no part of it in the service's log`, async () => {
    for (const body of [...around, token, `${token}${token}`, ...Array.from({ length: 40 }, (_, at) => `{"a":${"1".repeat(at)}${token}`)]) noPart(await saidOf(status, body), `${status} ${body.length}`);
  });
}

test("an answer that is no JSON and repeats the token leaves no part of it in what `forkex workers` says", async () => {
  const bodies = [token, ...Array.from({ length: 8 }, (_, at) => `{"a":${"1".repeat(at * 5)}${token}`)];
  let answer = "";
  const server = createServer((_, response) => void response.end(answer));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    for (answer of bodies) {
      const child = spawn(process.execPath, ["--no-warnings", join(import.meta.dirname, "../src/cli.ts"), "workers", "--service", `http://127.0.0.1:${(server.address() as AddressInfo).port}`], { env: { PATH: "", FORKEX_COLLECT_TOKEN: token }, stdio: ["ignore", "pipe", "pipe"] });
      let said = "";
      for (const stream of [child.stdout, child.stderr]) stream.on("data", (part) => (said += part));
      assert.equal(await new Promise((resolve) => child.on("close", resolve)), 2, said.length > 0 ? "" : "it says nothing");
      assert.match(said, /did not answer in JSON/);
      noPart(said, `an answer of ${answer.length}`);
    }
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
