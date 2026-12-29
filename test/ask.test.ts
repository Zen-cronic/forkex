// F4 and F5: which answers of a service are final, which are asked for again, and what a failure says.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ask, forward } from "../src/ask.ts";

const address = "http://forktallie.invalid:4318/forktallie/expect?run=nightly";
/** An answer whose status arrives and whose body does not. */
const cutOff = (status: number, why: unknown = new Error("the connection was cut")): Response =>
  new Response(new ReadableStream({ pull: (body) => body.error(why) }), { status });

/** Asks up to `attempts` times. `answer` is given how often it was asked, from 1. */
async function asking(answer: (nth: number) => Response | Promise<Response>, attempts = 3): Promise<{ asked: number; text?: string; failure?: unknown }> {
  let asked = 0;
  try {
    const text = await ask(async () => answer(++asked), address, { method: "POST", body: "[]" }, attempts);
    return { asked, text };
  } catch (failure) {
    return { asked, failure };
  }
}
/** The failure is an Error that names the address, and what else is given. */
function assertSays(failure: unknown, ...words: string[]): void {
  assert.ok(failure instanceof Error, `an Error is thrown, not ${typeof failure}`);
  for (const word of [address, ...words]) assert.ok(failure.message.includes(word), `it says ${word}; it starts: ${failure.message.slice(0, 160)}`);
}

// F4

for (const status of [400, 403, 413]) {
  test(`F4: a ${status} whose body cannot be read is final`, { timeout: 10_000 }, async () => {
    const { asked, failure } = await asking(() => cutOff(status));
    assert.equal(asked, 1, "asked once");
    assertSays(failure, String(status));
  });
}

test("F4: a 500 whose body cannot be read is asked again, and given up after the last attempt", { timeout: 10_000 }, async () => {
  const { asked, failure } = await asking(() => cutOff(500));
  assert.equal(asked, 3);
  assertSays(failure);
});

for (const status of [200, 503]) {
  test(`F4: after a ${status} whose body cannot be read, the next answer counts`, { timeout: 10_000 }, async () => {
    assert.deepEqual(await asking((nth) => (nth === 1 ? cutOff(status) : new Response("here"))), { asked: 2, text: "here" });
  });
}

test("F4: a 200 whose body cannot be read is no answer", { timeout: 10_000 }, async () => {
  const { asked, failure } = await asking(() => cutOff(200));
  assert.equal(asked, 3);
  assertSays(failure);
});

test("F4 (derived): a 400 after a 500 is final too, whether or not its body can be read", { timeout: 10_000 }, async () => {
  for (const refused of [() => cutOff(400), () => new Response("refused", { status: 400 })]) {
    const { asked, failure } = await asking((nth) => (nth === 1 ? cutOff(500) : refused()));
    assert.equal(asked, 2);
    assertSays(failure, "400");
  }
});

// F5

for (const [what, value] of [
  ["null", null], ["undefined", undefined], ["a string", "no route"],
  ["an empty string (derived)", ""], ["a number (derived)", 7], ["a symbol (derived)", Symbol("no route")],
  ["an object that has no text (derived)", Object.create(null)], ["an Error with a null cause (derived)", new TypeError("fetch failed", { cause: null })],
] as const) {
  test(`F5: a fetch that rejects with ${what} is tried again, and ends in an Error that names the address`, { timeout: 10_000 }, async () => {
    const { asked, failure } = await asking(() => Promise.reject(value));
    assert.equal(asked, 3);
    assertSays(failure);
  });

  test(`F5: after a fetch that rejects with ${what}, the next answer counts`, { timeout: 10_000 }, async () => {
    assert.deepEqual(await asking((nth) => (nth === 1 ? Promise.reject(value) : new Response("here"))), { asked: 2, text: "here" });
  });
}

test("F5 (derived): a body that fails with null is a failure like any other", { timeout: 10_000 }, async () => {
  const lost = await asking(() => cutOff(200, null));
  assert.equal(lost.asked, 3);
  assertSays(lost.failure);
  const refused = await asking(() => cutOff(400, null));
  assert.equal(refused.asked, 1);
  assertSays(refused.failure, "400");
});

test("F5 (derived): a collector that rejects with null is named as well", async () => {
  await assert.rejects(forward(() => Promise.reject(null), { resourceSpans: [] }, "http://collector.invalid:4318"), (failure) => {
    assert.ok(failure instanceof Error, "an Error is thrown");
    assert.ok(failure.message.includes("http://collector.invalid:4318"), "it names the collector");
    return true;
  });
});
