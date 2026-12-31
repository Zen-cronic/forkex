// L3 for points: when a clean-up's removal of the point throws at once, the first failure is still the one that is thrown.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Client, OciMachine } from "virtax";
import { Run } from "../src/virtax.ts";

type Orchestrated = Pick<Client, "machine" | "image" | "point" | "disk">;
const source = { id: "mch_a", kind: "oci", on: "worker-1", devices: [] } as unknown as OciMachine;

/** A run in which no disk can be copied. The clock answers so many times, and removing a point fails at once or later. */
function setting(clockAnswers: number, atOnce: boolean) {
  const removed: string[] = [];
  const point = { id: "pnt_a", of: source.id, disks: { boot: "dsk_a" } };
  const client = {
    machine: { capture: async () => point, get: async () => source, list: async () => [] },
    disk: { copy: async () => { throw Object.assign(new Error("there is no room"), { failure: { class: "exhausted", code: "no-room" } }); }, list: async () => [] },
    image: {},
    point: {
      remove: ({ id }: { id: string }) => {
        removed.push(id);
        const failure = new Error("the removal failed");
        if (atOnce) throw failure;
        return Promise.reject(failure);
      },
    },
  } as unknown as Orchestrated;
  let asked = 0;
  const answer = (path: string, body: any): object => {
    if (path === "/healthz") return ++asked > clockAnswers ? {} : { now: 1_000 + asked };
    return path.endsWith("/forking") ? { forking: body.id } : { expected: body.map(({ machine }: { machine: string }) => machine) };
  };
  const send = (async (url: string, init?: RequestInit) =>
    new Response(JSON.stringify(answer(new URL(url).pathname, JSON.parse(String(init?.body ?? "null")))))) as unknown as typeof fetch;
  return { removed, run: new Run(client, { run: "nightly", service: "http://forkex.invalid:4318", fetch: send }) };
}

for (const atOnce of [false, true]) {
  const how = atOnce ? "at once" : "later";
  test(`point() throws the clock's failure when the point's removal fails ${how}`, async () => {
    const { run, removed } = setting(1, atOnce);
    await assert.rejects(run.point(source), /\/healthz/);
    assert.deepEqual(removed, ["pnt_a"]);
  });

  test(`fork() throws the clock's failure when the point's removal fails ${how}`, async () => {
    const { run, removed } = setting(1, atOnce);
    await assert.rejects(run.fork(source, 2), /\/healthz/);
    assert.deepEqual(removed, ["pnt_a"]);
  });

  test(`fork() throws the failure to make a machine when the point's removal fails ${how}`, async () => {
    const { run, removed } = setting(Infinity, atOnce);
    await assert.rejects(run.fork(source, 2), /no-room/);
    assert.deepEqual(removed, ["pnt_a"]);
  });
}
