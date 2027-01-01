// F3 and F5: when `forkex watch --check RUN` is stopped early, or cannot ask, it exits 2 and sums nothing up.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { Failed } from "virtax/testing";
import { brief, Command, endAll, following, honest, made, nap, Plane, Service, within, type Scene } from "./watch-check-of.ts";

after(endAll);
/** Its waits are real, so the cases run side by side. */
const apart = { concurrency: 6, timeout: 120_000 };
const never = new Promise<void>(() => {});

describe("watch --check, F3 and F5: when it is stopped early, or cannot ask", apart, () => {
  /** It ends with 2, soon, and sums nothing up. */
  const cutOff = async ({ command }: { command: Command }, why: string, since = performance.now()): Promise<void> => {
    assert.equal(await command.code(), 2, `${why}: ${brief(command)}`);
    assert.ok(command.ended - since < 1_500, `it went on for ${Math.round(command.ended - since)} ms`);
    noSummary(command);
  };
  const noSummary = (command: Command): void => assert.doesNotMatch(command.out, /as Virtax saw|see above|have a gap|missing here|no declared machine/, "it sums up");
  for (const [one, two] of [["SIGINT", "SIGINT"], ["SIGTERM", "SIGINT"]] as const) {
    test(`F5: a second signal ends it at once while it goes on watching: ${one}, then ${two}`, async () => {
      const scene = await following();
      await honest(scene);
      scene.command.signal(one);
      await nap(700);
      assert.equal(scene.command.child.exitCode, null, "control: it was still watching");
      scene.command.signal(two);
      await cutOff(scene, "the second signal came before it had compared");
    });
  }
  for (const [what, wait] of [
    ["it waits for an answer about a machine", async ({ plane, command }: Scene) => {
      plane.held.set("D", never);
      plane.from.set("D", "p");
      plane.say(40, made("D"));
      await within(() => plane.asked.some(({ request }) => request["machine"] === "D"));
      command.signal();
      await nap(3_000);
    }],
    ["it asks for the events once more", async ({ plane, command }: Scene) => {
      plane.held.set("again", never);
      command.signal();
      assert.ok(await within(() => plane.asked.some(({ what: one }) => one === "again")));
    }],
    ["it waits for the report", async ({ service, command }: Scene) => {
      service.slow = never;
      command.signal();
      assert.ok(await within(() => service.reports.length > 0));
    }],
  ] as const) {
    test(`F5: a second signal ends it at once while ${what}`, async () => {
      const scene = await following();
      await honest(scene);
      await wait(scene);
      assert.equal(scene.command.child.exitCode, null, "control: it was still at it");
      scene.command.signal();
      await cutOff(scene, "the second signal came before it had compared");
    });
  }
  for (const [what, handlers] of [
    ["Virtax answers its first question", { "Cluster.Nodes": () => never }],
    ["the first stream stands", { "Cluster.Events": Object.assign(async () => {}, { startsLate: 8_000 }) }],
  ] as const) {
    test(`F3: a signal before ${what} ends it with 2, and it sums nothing up`, async () => {
      const plane = await Plane.start(handlers), service = await Service.start();
      service.declare(["S", null]);
      const command = new Command(["watch", "--check", "r"], { INSTEAD: String(plane.port), FORKEX_SERVICE: service.url }), method = Object.keys(handlers)[0];
      assert.ok(await within(() => command.child.exitCode !== null || plane.calls.some((call) => call.method === method)) && command.child.exitCode === null, `control: it never asked: ${command.err.slice(0, 120)}`);
      await nap(100);
      assert.equal(command.child.exitCode, null, "control: it was still connecting");
      command.signal();
      assert.equal(await command.code(), 2, "nothing was watched");
      assert.ok(command.ended - command.stopped < 3_000, "it went on trying");
      noSummary(command);
    });
  }
  test("F3: when Virtax can't be reached it ends by itself with 2", async () => {
    const service = await Service.start(), command = new Command(["watch", "--check", "r"], { FORKEX_SERVICE: service.url });
    assert.equal(await command.code(), 2);
    assert.match(command.all, /reach Virtax/);
    noSummary(command);
  });
  test("F3: when Virtax refuses the key it ends by itself with 2", async () => {
    const plane = await Plane.start({ "Cluster.Events": () => { throw new Failed("forbidden", "the call does not prove who is calling"); } }), service = await Service.start();
    const command = new Command(["watch", "--check", "r"], { INSTEAD: String(plane.port), FORKEX_SERVICE: service.url });
    assert.equal(await command.code(), 2);
    assert.match(command.all, /refused the key/);
    noSummary(command);
  });
  test("F3: when Forkex's service is gone at the end it exits 2, and says so", async () => {
    const scene = await following();
    await honest(scene);
    await scene.service.gone();
    scene.command.signal();
    assert.equal(await scene.command.code(), 2, "nothing could be compared");
    noSummary(scene.command);
    assert.match(scene.command.err, /\/forkex\/report/, "it has asked for the report");
  });
  test("F3 (derived): an answer that nobody can read is no agreement: with its output closed it doesn't exit 0", async () => {
    const scene = await following();
    await honest(scene);
    scene.command.child.stdout!.destroy();
    scene.command.signal();
    assert.notEqual(await scene.command.code(), 0, "the summary was never printed");
  });
});
