// F3 to F6 and F12 to F15: how `forkex watch --check RUN` ends. It goes on watching for a while after the signal, asks Virtax once more for
// the events it heard, and reads the run's report last. Wherever a copy can have been missed it must not exit 0.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { answered, bad, brief, endAll, first, following, gapLine, honest, key, leader, made, make, nap, openLine, other, took, well, within, type Scene } from "./watch-check-of.ts";

after(endAll);
/** Its waits are real, so the cases run side by side. */
const apart = { concurrency: 7, timeout: 120_000 };
const never = new Promise<void>(() => {});
/** The stream breaks off, and is taken up again. */
async function takenUp({ plane, command }: Scene, lose: () => void): Promise<void> {
  const asked = plane.asked.filter(({ what }) => what === "follow").length;
  lose();
  assert.ok(await within(() => plane.followed > 0 && plane.asked.filter(({ what }) => what === "follow").length > asked), `control: the stream was not taken up again: ${brief(command)}`);
  await nap(100);
}

describe("watch --check, F4: whether the record is whole", apart, () => {
  test("a control node that started again with an empty log, and is quiet", async () => {
    const scene = await following();
    await first(scene);
    await takenUp(scene, () => scene.plane.again());
    scene.command.signal();
    await answered(scene, { S: "same" }, [gapLine], "a copy that was made while the node was away is in no log");
  });
  test("a control node that started again, and has other events since", async () => {
    const scene = await following();
    await first(scene);
    await takenUp(scene, () => scene.plane.again([15, other()], [500, other()]));
    scene.command.signal();
    await answered(scene, { S: "same" }, [gapLine], "a copy that was made before its log begins is in no log");
  });
  for (const [what, began, log] of [
    ["another kind of event", made("S"), other()],
    ["a point of another ID", took("first", "S"), took("other", "S")],
  ] as const) {
    test(`F13: a log that begins with ${what} at the same place`, async () => {
      const scene = await following();
      scene.plane.points.set("first", "S");
      scene.plane.from.set("S", null);
      scene.plane.say(10, began);
      scene.service.declare(["S", null]);
      if (began["point_captured"]) await make(scene, 11, "S", null);
      assert.ok(await within(() => scene.command.out.includes("S made anew")), brief(scene.command));
      await takenUp(scene, () => scene.plane.again([10, log], [11, other()], [500, other()]));
      scene.command.signal();
      await answered(scene, { S: "same" }, [gapLine], "the log isn't the one it followed");
    });
  }
  test("F13: the same events with other times, as another control node gives them, are no gap", async () => {
    const scene = await following();
    await honest(scene);
    scene.plane.time = 9_000;
    await takenUp(scene, () => scene.plane.again([10, made("S")], [20, took("p", "S")], [30, made("C")]));
    scene.command.signal();
    await answered(scene, { S: "same", C: "same" }, [well(2)]);
  });
  test("a machine in the log that the stream never told", async () => {
    const scene = await following();
    await honest(scene);
    scene.plane.note(25, made("X"));
    scene.command.signal();
    await answered(scene, { S: "same", C: "same" }, [gapLine], "the log names X, which it never heard of");
  });
  test("a gap is told beside the machines that don't agree", async () => {
    const scene = await following();
    await first(scene);
    await make(scene, 30, "C", "p");
    scene.plane.note(25, made("X"));
    scene.command.signal();
    await answered(scene, { S: "same", C: "undeclared" }, [bad(1, 2), gapLine], "C was not declared, and X was never heard of");
  });
  test("a stream that broke and was taken up again with nothing lost is no gap", async () => {
    const scene = await following();
    await first(scene);
    await takenUp(scene, () => scene.plane.letGo());
    await make(scene, 30, "C", "p");
    scene.service.declare(["C", "S"]);
    scene.command.signal();
    await answered(scene, { S: "same", C: "same" }, [well(2)]);
  });
  test("who leads the control nodes is left out on both sides", async () => {
    const scene = await following();
    // One that only the stream told, before all else, and one that only the log has, at the place of the first event.
    scene.plane.say(5, leader());
    await honest(scene);
    await takenUp(scene, () => scene.plane.again([10, leader()], [10, made("S")], [20, took("p", "S")], [30, made("C")]));
    scene.command.signal();
    await answered(scene, { S: "same", C: "same" }, [well(2)]);
  });
  test("it asks for the events from the first one on, and doesn't follow them", async () => {
    const scene = await following();
    await honest(scene);
    scene.command.signal();
    await answered(scene, { S: "same", C: "same" }, [well(2)]);
    const again = scene.plane.asked.filter(({ what }) => what === "again");
    assert.deepEqual(again.map(({ request }) => [Number(request["after"]), request["follow"]]), [[9, false]]);
  });
  test("no answer within 10 seconds is a gap, and it ends all the same", async () => {
    const scene = await following();
    await honest(scene);
    scene.plane.held.set("again", never);
    scene.command.signal();
    await answered(scene, { S: "same", C: "same" }, [gapLine], "nobody could say whether the record is whole");
    const [asked] = scene.plane.asked.filter(({ what }) => what === "again");
    assert.ok(scene.command.ended - asked!.at > 9_000, "it waits for the answer");
  });
  test("an answer that takes a while, and comes in time, is taken", async () => {
    const scene = await following();
    await honest(scene);
    scene.plane.held.set("again", nap(6_000));
    scene.command.signal();
    await answered(scene, { S: "same", C: "same" }, [well(2)]);
  });
  test("a refusal is a gap, and the key in it is not printed", async () => {
    const scene = await following();
    await honest(scene);
    scene.plane.refuses = true;
    scene.command.signal();
    await answered(scene, { S: "same", C: "same" }, [gapLine], "nobody could say whether the record is whole");
    assert.ok(!scene.command.all.includes(key), "the key was printed");
  });

  // F12

  /** Holds the answer about the events back, until what the test does meanwhile is done. */
  const meanwhile = async ({ plane, command }: Scene, work: () => Promise<void>): Promise<void> => {
    let answer = (): void => {};
    plane.held.set("again", new Promise((resolve) => { answer = resolve; }));
    command.signal();
    assert.ok(await within(() => plane.asked.some(({ what }) => what === "again")), brief(command));
    await work();
    answer();
  };
  test("F12: a copy that is made while the events are asked for is heard like any other", async () => {
    const scene = await following();
    await first(scene);
    await meanwhile(scene, async () => {
      await nap(700);
      scene.plane.from.set("C", "p");
      scene.plane.say(30, made("C"));
      await nap(300);
    });
    await answered(scene, { S: "same", C: "undeclared" }, [bad(1, 2)], "C was made before the answer was in, and was not declared");
  });
  for (const [what, from, kinds, summary, missed] of [
    ["somebody else's machine", null, { S: "same", C: "same" }, [well(2)], undefined],
    ["a copy of the run's", "p", { S: "same", C: "same", X: "undeclared" }, [bad(1, 3)], "X was not declared"],
  ] as const) {
    test(`F12: ${what} that the answer names, and that is heard of a second later, is no gap`, async () => {
      const scene = await following();
      await honest(scene);
      scene.plane.from.set("X", from);
      await meanwhile(scene, async () => scene.plane.note(40, made("X")));
      await nap(1_000);
      scene.plane.tell(40, made("X"));
      await answered(scene, kinds, summary, missed);
    });
  }
  test("F12: one that is not heard of within those 2 seconds is a gap", async () => {
    const scene = await following();
    await honest(scene);
    scene.plane.from.set("X", null);
    let answeredAt = 0;
    await meanwhile(scene, async () => { scene.plane.note(40, made("X")); answeredAt = performance.now(); });
    await answered(scene, { S: "same", C: "same" }, [gapLine], "the log names X, which it never heard of");
    assert.ok(scene.command.ended - answeredAt >= 1_950, "it gives X 2 seconds");
  });
  test("when it heard no event there is nothing to compare", async () => {
    const scene = await following();
    scene.service.declare(["S", null]);
    scene.command.signal();
    assert.notEqual(await scene.command.code(), 0, "it exits 0, and heard nothing at all");
    assert.equal(scene.command.child.exitCode, 1);
    assert.deepEqual(scene.command.kinds, { S: "unknown" });
    assert.doesNotMatch(scene.command.out, /as Virtax saw/);
  });
});

describe("watch --check, F5 and F6: what it does after the signal, and in which order", apart, () => {
  test("F5: a copy that is made in the 2 seconds after the signal is still heard, and it says that it goes on", async () => {
    const scene = await following();
    await first(scene);
    scene.command.signal();
    const printed = scene.command.all.length;
    assert.ok(await within(() => scene.command.all.slice(printed).trim() !== "", 1_500), "it says nothing of going on");
    await nap(Math.max(0, 1_000 - (performance.now() - scene.command.stopped)));
    // F14: asking goes on too, also about a machine that is heard of only now.
    scene.plane.held.set("C", nap(2_500));
    scene.plane.from.set("C", "p");
    scene.plane.say(30, made("C"));
    await answered(scene, { S: "same", C: "undeclared" }, [bad(1, 2)], "C was made a second after the signal, and was not declared");
  });
  test("F1, F5, F6: it watches for 2 seconds, then asks for the events once more, and reads the report last", async () => {
    const scene = await following();
    await honest(scene);
    scene.command.signal();
    await answered(scene, { S: "same", C: "same" }, [well(2)]);
    const again = scene.plane.asked.find(({ what }) => what === "again")!.at - scene.command.stopped, report = scene.service.reports.at(-1)! - scene.command.stopped;
    assert.ok(again >= 1_950, `it asked for the events ${Math.round(again)} ms after the signal`);
    assert.ok(report > again, "it read the report before it asked for the events");
  });
  test("F6: what is declared while the events are asked for counts", async () => {
    const scene = await following();
    await first(scene);
    await make(scene, 30, "C", "p");
    let answer = (): void => {};
    scene.plane.held.set("again", new Promise((resolve) => { answer = resolve; }));
    scene.command.signal();
    assert.ok(await within(() => scene.plane.asked.some(({ what }) => what === "again")), brief(scene.command));
    await nap(500);
    scene.service.declare(["C", "S"]);
    answer();
    await answered(scene, { S: "same", C: "same" }, [well(2)]);
  });
  test("F5, F14: it waits for the answer about a machine that it heard of", async () => {
    const scene = await following();
    await first(scene);
    scene.plane.held.set("C", nap(7_000));
    scene.plane.from.set("C", "p");
    scene.plane.say(30, made("C"));
    scene.service.declare(["C", "S"]);
    assert.ok(await within(() => scene.plane.asked.some(({ what, request }) => what === "machine" && request["machine"] === "C")));
    scene.command.signal();
    await answered(scene, { S: "same", C: "same" }, [well(2)]);
    assert.equal(scene.plane.asked.filter(({ what, request }) => what === "machine" && request["machine"] === "C").length, 1, "the question was not broken off");
  });
  test("F5: it waits for 10 seconds at most, and then the machine is unknown", async () => {
    const scene = await following();
    await first(scene);
    scene.plane.held.set("C", never);
    scene.plane.from.set("C", "p");
    scene.plane.say(30, made("C"));
    assert.ok(await within(() => scene.plane.asked.some(({ what, request }) => what === "machine" && request["machine"] === "C")));
    scene.command.signal();
    await answered(scene, { S: "same", C: "unknown" }, [bad(1, 2)], "nobody said where C came from");
    assert.ok(scene.command.ended - scene.command.stopped < 20_000, "it waited longer");
  });
  test("F6: a slow report is waited for", async () => {
    const scene = await following();
    await honest(scene);
    scene.service.slow = nap(6_000);
    scene.command.signal();
    await answered(scene, { S: "same", C: "same" }, [well(2)]);
  });
  test("F6: while a fork isn't declared yet, its copies are unknown and not undeclared", async () => {
    const scene = await following();
    await first(scene);
    scene.service.ledger.forking("r", { id: "fork-1", source: "S", count: 1 });
    await make(scene, 30, "C", "p");
    assert.ok(scene.service.report().problems.some(({ kind }) => kind === "forking"), "control");
    scene.command.signal();
    await answered(scene, { S: "same", C: "unknown" }, [bad(1, 2), openLine], "the fork was not declared");
    assert.match(scene.command.detail("C"), /fork/i);
    assert.match(scene.command.detail("C"), /declared/i);
  });
  test("F6: with a report that was shortened, an undeclared copy is unknown", async () => {
    const scene = await following(undefined, { limits: { problems: 1 } });
    await first(scene);
    scene.service.contradict("S");
    await make(scene, 30, "C", "p");
    assert.ok(scene.service.report().problems.some(({ kind }) => kind === "more"), "control");
    scene.command.signal();
    await answered(scene, { S: "same", C: "unknown" }, [bad(1, 2), openLine], "the report doesn't say all");
    assert.match(scene.command.detail("C"), /short/i);
  });
  for (const [what, kind] of [["a fork isn't declared yet", "forking"], ["the report is shortened", "more"]] as const) {
    test(`F15: while ${what} it doesn't exit 0, also when every machine is the same`, async () => {
      const scene = await following(undefined, { limits: kind === "more" ? { problems: 1 } : {} });
      await honest(scene);
      if (kind === "more") scene.service.contradict("S");
      else scene.service.ledger.forking("r", { id: "fork-1", source: "S", count: 1 });
      assert.ok(scene.service.report().problems.some((one) => one.kind === kind), "control");
      scene.command.signal();
      await answered(scene, { S: "same", C: "same" }, [openLine], "a machine may not be declared yet, or not be listed");
    });
  }
});
