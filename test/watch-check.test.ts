// F1 to F3 and F7 to F11: what `forkex watch --check RUN` says of each machine, whose machines it speaks of, and its
// summary. It runs as a process between a control plane that the test holds in its hand and the real host service.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { Failed } from "virtax/testing";
import { answered, bad, brief, Command, endAll, first, following, honest, key, make, Plane, Service, took, well, within } from "./watch-check-of.ts";

after(endAll);
/** Its waits are real, so the cases run side by side. */
const apart = { concurrency: 6, timeout: 120_000 };

describe("watch --check", apart, () => {
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    test(`F1, F3, F9: a run whose machines are all as Virtax saw them exits 0 after ${signal}`, async () => {
      const scene = await following();
      await honest(scene);
      assert.deepEqual(scene.command.out.trim().split("\n"), ["S made anew", "C came from S at p"], "the lines of forkex watch");
      scene.command.signal(signal);
      await answered(scene, { S: "same", C: "same" }, [well(2)]);
      assert.equal(scene.command.answer.at(-1), well(2), "the summary is the last line");
    });
  }
  test("F9: with one machine the summary is about one", async () => {
    const scene = await following();
    await first(scene);
    scene.command.signal();
    await answered(scene, { S: "same" }, [well(1)]);
  });
  test("F2, F3: a copy that nobody declared is undeclared, though the run is VERIFIED", async () => {
    const scene = await following();
    await first(scene);
    scene.service.work("S");
    assert.equal(scene.service.report().verdict, "VERIFIED", "control: the run's own report knows nothing of the copy");
    await make(scene, 30, "C", "p");
    scene.command.signal();
    await answered(scene, { S: "same", C: "undeclared" }, [bad(1, 2)], "the copy C was not declared");
    assert.match(scene.command.detail("C"), /\bS\b/, "it says of which machine");
    assert.doesNotMatch(scene.command.all, /VERIFIED/, "F10: it says nothing of the verdict");
    assert.equal(scene.service.report().verdict, "VERIFIED", "F10: and doesn't change it");
  });
  test("F2, F3: a machine that was declared with another source differs, and both are named", async () => {
    const scene = await following();
    await first(scene);
    await make(scene, 25, "T", null);
    scene.plane.say(26, took("q", "T"));
    await make(scene, 30, "C", "q");
    scene.service.declare(["T", null], ["C", "S"]);
    scene.command.signal();
    await answered(scene, { S: "same", T: "same", C: "differs" }, [bad(1, 3)], "C came from T, and was declared from S");
    for (const source of [/\bS\b/, /\bT\b/]) assert.match(scene.command.detail("C"), source);
  });
  test("F9: of several machines that don't agree it gives the number", async () => {
    const scene = await following();
    await first(scene);
    await make(scene, 30, "C", "p");
    await make(scene, 40, "D", "p");
    scene.service.declare(["D", null]);
    scene.command.signal();
    await answered(scene, { S: "same", C: "undeclared", D: "differs" }, [bad(2, 3)], "C was not declared, and D was declared as made anew");
  });
  test("F7: a declared machine that it didn't see being made is unknown, and its copies are known all the same", async () => {
    const scene = await following();
    scene.plane.points.set("p", "S");
    scene.service.declare(["S", null], ["C", "S"]);
    await make(scene, 30, "C", "p");
    scene.command.signal();
    await answered(scene, { S: "unknown", C: "same" }, [bad(1, 2)], "nobody saw S being made");
  });
  test("F9: a run without a declared machine doesn't exit 0", async () => {
    const scene = await following();
    await make(scene, 10, "S", null);
    scene.service.work("S");
    assert.deepEqual(scene.service.report().machines, [], "control: it worked, and nobody declared it");
    scene.command.signal();
    await answered(scene, {}, ["The run has no declared machine."], "nothing was compared");
  });

  // F8: whose machines it speaks of

  test("F8: a copy from a point that was not seen being taken is the run's when Virtax names a machine of the run", async () => {
    const scene = await following();
    scene.plane.points.set("before", "S");
    await first(scene);
    await make(scene, 30, "C", "before");
    await make(scene, 40, "D", "before");
    scene.service.declare(["C", "S"]);
    scene.command.signal();
    await answered(scene, { S: "same", C: "same", D: "undeclared" }, [bad(1, 3)], "D is a copy of S, and was not declared");
  });
  test("F8: somebody else's copy is left out when Virtax says whose point it was made from", async () => {
    const scene = await following();
    scene.plane.points.set("theirs", "other");
    await honest(scene);
    await make(scene, 40, "X", "theirs");
    scene.command.signal();
    await answered(scene, { S: "same", C: "same" }, [well(2)]);
  });
  test("F8: somebody else's machines that it saw being made, and their copies, are left out", async () => {
    const scene = await following();
    await honest(scene);
    await make(scene, 40, "X", null);
    scene.plane.say(41, took("q", "X"));
    await make(scene, 42, "Y", "q");
    scene.plane.say(43, took("r", "Y"));
    await make(scene, 44, "Z", "r");
    scene.command.signal();
    await answered(scene, { S: "same", C: "same" }, [well(2)]);
  });
  for (const [what, prepare] of [
    ["whose point Virtax doesn't know any more", async () => {}],
    ["that ran already when Virtax was asked", async ({ plane }) => { plane.forgotten.add("X"); }],
  ] as [string, (scene: { plane: Plane }) => Promise<void>][]) {
    test(`F8: a machine ${what} may be a copy of the run's, so it is unknown`, async () => {
      const scene = await following();
      await honest(scene);
      await prepare(scene);
      await make(scene, 40, "X", "lost");
      scene.command.signal();
      await answered(scene, { S: "same", C: "same", X: "unknown" }, [bad(1, 3)], "X may be a copy of S");
    });
  }
  test("F8: a machine that was gone when Virtax was asked may be a copy of the run's, so it is unknown", async () => {
    const scene = await following();
    await honest(scene);
    scene.plane.say(40, { machine_created: { machine: "X" } });
    assert.ok(await within(() => scene.command.out.includes("X ")), brief(scene.command));
    scene.command.signal();
    await answered(scene, { S: "same", C: "same", X: "unknown" }, [bad(1, 3)], "X may have been a copy of S");
  });
  test("F8: a copy of a copy that nobody declared is the run's too", async () => {
    const scene = await following();
    await first(scene);
    await make(scene, 30, "C", "p");
    scene.plane.say(31, took("q", "C"));
    await make(scene, 32, "D", "q");
    scene.command.signal();
    await answered(scene, { S: "same", C: "undeclared", D: "undeclared" }, [bad(2, 3)], "C and its copy D were not declared");
  });
  test("F8 (derived): a copy of a copy is the run's too when neither point was seen being taken", async () => {
    const scene = await following();
    scene.plane.points.set("one", "S").set("two", "C");
    await first(scene);
    await make(scene, 30, "C", "one");
    await make(scene, 32, "D", "two");
    scene.command.signal();
    await answered(scene, { S: "same", C: "undeclared", D: "undeclared" }, [bad(2, 3)], "C and its copy D were not declared");
  });
  test("F8 (derived): a declared machine whose origin stays unknown is not the same", async () => {
    const scene = await following();
    await first(scene);
    scene.plane.forgotten.add("C");
    await make(scene, 30, "C", "p");
    scene.service.declare(["C", "S"]);
    scene.command.signal();
    await answered(scene, { S: "same", C: "unknown" }, [bad(1, 2)], "nobody knows where C came from");
  });

  // F10

  test("F10: a machine's ID is printed without its control characters, each machine on a line of its own", async () => {
    const scene = await following(), dirty = "D\u001b[31m\nS same\r\u009b1m";
    await first(scene);
    scene.plane.from.set(dirty, "p");
    scene.plane.say(30, { machine_created: { machine: dirty } });
    assert.ok(await within(() => scene.command.out.includes("came from S")), brief(scene.command));
    scene.command.signal();
    assert.equal(await scene.command.code(), 1, "it exits 0, and a copy was not declared");
    const lines = scene.command.out.split("\n").filter((line) => line !== "");
    for (const line of lines) assert.ok(!/[\u0000-\u001f\u007f-\u009f]/.test(line), `no control character in ${JSON.stringify(line)}`);
    assert.equal(scene.command.answer.filter((line) => /^D/.test(line) && line.includes("undeclared")).length, 1);
    assert.equal(scene.command.answer.filter((line) => /^S same/.test(line)).length, 1, "no name can pass for a line");
  });
  test("F10: neither the key nor the token is printed, also when both sides repeat them in a refusal", async () => {
    const token = "token_of_the_test_9876543210";
    const scene = await following(undefined, { env: { FORKEX_COLLECT_TOKEN: token }, handlers: { "Point.Get": (call: any) => { throw new Failed("forbidden", `refused ${call.metadata.get("authorization")[0]}`); } } });
    await first(scene);
    await make(scene, 30, "X", "theirs");
    scene.command.signal();
    await answered(scene, { S: "same", X: "unknown" }, [bad(1, 2)], "X may be a copy of S");
    for (const secret of [key, token]) assert.ok(!scene.command.all.includes(secret), "a secret was printed");
    assert.ok(scene.service.heard.some((one) => one.includes(token)), "F1: the collector gets its token, as with forkex report");
    assert.ok(!scene.service.heard.some((one) => one.includes(key)), "the key went to the service");
    assert.ok(!scene.plane.calls.some((one) => JSON.stringify(one).includes(token)), "the token went to Virtax");
  });
  test("F1: --service names the service, and wins over FORKEX_SERVICE", async () => {
    const service = await Service.start(), { port } = new URL(service.url);
    service.declare(["S", null]);
    // The one in the variable has the run too, and another machine in it.
    const plane = await Plane.start(), other = await Service.start();
    other.declare(["Z", null]);
    const ahead = `data:text/javascript,${encodeURIComponent(`import { allow } from ${JSON.stringify(new URL("only-fake.ts", import.meta.url).href)}; allow(${port});`)}`;
    const command = new Command(["watch", "--check", "r", "--service", service.url], { INSTEAD: String(plane.port), FORKEX_SERVICE: other.url, NODE_OPTIONS: `--import ${ahead}` });
    assert.ok(await within(() => plane.followed > 0 || command.child.exitCode !== null) && plane.followed > 0, `it never followed the cluster: ${command.err.slice(0, 120)}`);
    await make({ plane, service, command }, 10, "S", null);
    command.signal();
    await answered({ plane, service, command }, { S: "same" }, [well(1)]);
    assert.deepEqual(other.heard, []);
  });

  // F11, and how it is called

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    test(`F11: without --check it stays as it is: ${signal} ends it at once with 0, and nothing is compared`, async () => {
      const scene = await following(["watch"]);
      await first(scene);
      await make(scene, 30, "C", "p");
      scene.plane.points.set("before", "S");
      await make(scene, 40, "D", "before");
      scene.command.signal(signal);
      assert.equal(await scene.command.code(), 0);
      assert.ok(scene.command.ended - scene.command.stopped < 1_900, "it doesn't go on watching");
      assert.equal(scene.command.out, "S made anew\nC came from S at p\nD unknown: its point before was not seen being taken\n");
      assert.equal(scene.command.err, "following Virtax's events, machines made from now on are named\n");
      assert.deepEqual(scene.service.heard, [], "it asks Forkex for nothing");
      assert.ok(!scene.plane.asked.some(({ what }) => what === "point" || what === "again"), "and Virtax for nothing more");
    });
  }
  for (const [what, args] of [["without a run", ["watch", "--check"]], ["with one word too many", ["watch", "--check", "r", "s"]]] as const) {
    test(`F1 (derived): --check ${what} exits 2 and says how to call it`, async () => {
      const command = new Command([...args], { VIRTAX_API: "cluster.invalid", FORKEX_SERVICE: "http://127.0.0.1:9" });
      assert.equal(await command.code(), 2);
      assert.match(command.all, /forkex watch\b.*--check/);
    });
  }
  test("F7, F16: the usage names --check, and says where and when to start it", async () => {
    const command = new Command([], {});
    await command.code();
    const about = command.all.slice(command.all.indexOf("--check")).replace(/\s+/g, " ").slice(0, 700);
    assert.match(command.all, /forkex watch\b[^\n]*--check/);
    assert.match(about, /network/);
    assert.match(about, /before/);
    assert.match(command.all, /node_modules\/\.bin\/forkex/, "F16: through npx neither its exit code nor a signal arrives");
  });
});
