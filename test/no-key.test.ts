// No error has a key or a token in it, in whatever form it comes back: not what the package throws, and not what the service
// writes to its log.
import { test } from "node:test";
import assert from "node:assert/strict";
import { inspect } from "node:util";
import { ask, excerpt, forward } from "../src/ask.ts";
import { cleanText, without } from "../src/lineage/clean-text.ts";
import { Run, type RunClient } from "../src/virtax.ts";
import { loadHandOver, loadStation } from "./workers.ts";

/** Made for this test, and of use nowhere. */
const token = "Kq7/Zw3+Xv9=Tn5-Hb2_Rm8c", address = "http://collector.invalid";
const asCode = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, "-");
const forms = [token, asCode(token), encodeURIComponent(token), Buffer.from(token).toString("hex"), Buffer.from(token).toString("base64")];
/** Looks for the first and the last letters of each form, as a part would tell some of it too. */
function assertNone(said: string, why: string): void {
  for (const form of forms) for (const part of [form.slice(0, 10), form.slice(-10)]) assert.ok(!said.toLowerCase().includes(part.toLowerCase()), `${why}: ${said}`);
}
const thrownBy = (work: () => Promise<unknown>): Promise<Error> => work().then(() => assert.fail("it did not fail"), (error: unknown) => error as Error);

for (const form of forms) test(`an answer that repeats what it was sent as ${form.slice(0, 6)}… is told without it`, async () => {
  const said = `refused ${form} here`, headers = { authorization: `Bearer ${token}` };
  assert.equal(excerpt(said, token), "refused [token] here");
  assert.match((await thrownBy(() => ask(async () => new Response(said, { status: 403 }), address, { headers }))).message, /answered 403: refused \[token\] here$/);
  assertNone(inspect(await thrownBy(() => ask(async () => { throw new TypeError(said, { cause: new Error(said) }); }, address, { headers })), { depth: null }), "no answer");
  for (const answer of [said, JSON.stringify({ error: said })]) {
    const run = new Run({} as RunClient, { run: "r", collect: { url: address, token }, fetch: async () => new Response(answer) });
    assert.match((await thrownBy(() => run.expect({ id: "mch_a" } as never))).message, /refused \[token\] here/);
  }

  const [handOver, Station] = [await loadHandOver(), await loadStation()], logged: string[] = [], { error } = console;
  console.error = (...all: unknown[]): void => { logged.push(all.join(" ")); };
  try {
    for (const send of [async () => new Response(said, { status: 401 }), async () => { throw new TypeError(said, { cause: new Error(said) }); }]) {
      const station = new Station(":memory:", { worker: "one" }), stop = new AbortController();
      await handOver(station, { url: address, token, signal: stop.signal, wait: async () => { stop.abort(); }, send });
      station.close();
    }
  } finally {
    console.error = error;
  }
  assert.equal(logged.length, 2, "control: it says what is wrong");
  for (const line of logged) assert.match(line, /refused \[token\] here/);
});

test("the headers that a trace is sent with are not told either", async () => {
  const said = await thrownBy(() => forward(async () => new Response(`no team has ${token}`, { status: 401 }), { resourceSpans: [] }, address, { "x-team-key": token }));
  assert.match(said.message, /answered 401: no team has \[token\]$/);
});

test("all texts lose the key of the environment, any other bearer, and each part of a secret that has 12 letters or more", () => {
  const before = process.env["VIRTAX_API_KEY"], secrets = new Map([[token, "[token]"]]);
  process.env["VIRTAX_API_KEY"] = "vx_key_made_up_0123456789";
  try {
    assert.equal(excerpt("vx_key_made_up_0123456789, bearer another-one and more", token), "[key], Bearer [key] and more");
    for (const said of [`Bearer ${token}`, `Bearer ${token.slice(5)}`, `Bearer ${token.slice(0, 12)}`]) assert.equal(without(said, secrets), "Bearer [token]");
    assert.equal(cleanText(new Error("refused key_made_up_01")), "Error: refused [key]");
    assert.equal(without("the token is missing or wrong", secrets), "the token is missing or wrong");
  } finally {
    if (before === undefined) delete process.env["VIRTAX_API_KEY"];
    else process.env["VIRTAX_API_KEY"] = before;
  }
});
