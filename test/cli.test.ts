// D17, E6, G10 and K2: the command line, run as a process against a service on a loopback port.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import type { Report } from "../src/core/ledger.ts";
import type { OtlpTraces } from "../src/core/otlp.ts";
import { loadMemoryOf, loadUndoneIn } from "./memory-of.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const verified = { run: "good", verdict: "VERIFIED", count: 47, operations: [], epochs: [], problems: [], machines: [{ machine: "mch_a", from: null, replaces: null }] } as Report;
const unverified = {
  run: "bad", verdict: "UNVERIFIED", count: 31, operations: [], epochs: [], machines: [],
  problems: [{ kind: "silent", detail: "mch_b was expected and never heard of" }, { kind: "unclosed", detail: "bad/5f7d665fbee1 has not said it is done" }],
} as Report;
const awkward = "nightly/review 1&machine=x#ü";
const made = (machine: string, seq: number, response: string, name = "chat") => ({ epoch: `rolled/${machine}`, seq, machine, name, outcome: "ok" as const, response, from: null });
const epoch = (machine: string, parent: string | null, at: number | null, operations: number) => ({ id: `rolled/${machine}`, machine, parent, at, closed: 1 as const, operations, lacks: [] });
/** mch_b replaced mch_a, which had done two more calls, and mch_c replaced mch_b, which had done nothing. */
const rolled = {
  run: "rolled", verdict: "VERIFIED", count: 3, problems: [], carried: [],
  operations: [made("mch_a", 1, "msg-1"), made("mch_a", 2, "msg-2"), made("mch_a", 3, "msg-3", "charge")],
  epochs: [epoch("mch_a", null, null, 3), epoch("mch_b", "rolled/mch_a", 1, 0), epoch("mch_c", "rolled/mch_a", 3, 0)],
  machines: [{ machine: "mch_a", from: null, replaces: null }, { machine: "mch_b", from: "mch_a", replaces: "mch_a" }, { machine: "mch_c", from: "mch_a", replaces: "mch_b" }],
} as Report;
/** The same without mch_c, so that mch_b stands and two calls are undone. */
const once = { ...rolled, run: "once", epochs: rolled.epochs.slice(0, 2), machines: rolled.machines.slice(0, 2) } as Report;
/** Nothing was rolled back in this one. */
const straight = { ...rolled, run: "straight", epochs: rolled.epochs.slice(0, 1), machines: rolled.machines.slice(0, 1) } as Report;
/** As it stands in a name, a machine or an answer id, and as it is printed: as JSON writes a control character, also DEL and 0x80 to 0x9f, which JSON itself leaves as they are. */
const raw = "a\nb\tc\u001b[31m\r\u007fd\u0080e\u0085f\u009b1mg\u009f", escaped = "a\\nb\\tc\\u001b[31m\\r\\u007fd\\u0080e\\u0085f\\u009b1mg\\u009f";
const messy = {
  ...rolled, run: "messy", count: 2, operations: [made("mch_a", 1, "msg-1"), { ...made(`mch_${raw}`, 2, `msg_${raw}`, `chat_${raw}`), epoch: "rolled/mch_a" }],
  epochs: [{ ...epoch("mch_a", null, null, 2), machine: `mch_${raw}` }, epoch("mch_b", "rolled/mch_a", 1, 0)],
  machines: [{ machine: `mch_${raw}`, from: null, replaces: null }, { machine: "mch_b", from: `mch_${raw}`, replaces: `mch_${raw}` }],
} as Report;
const reports: Record<string, Report> = { once, straight, messy, "messy-bad": { ...unverified, run: "messy-bad", problems: [{ kind: "silent", detail: `mch_${raw} was expected` }, { kind: "unclosed", detail: "caf\u00e9 \u6771\u4eac" }] }, rolled, "rolled-unsure": { ...rolled, verdict: "UNVERIFIED", problems: [{ kind: "silent", detail: "mch_b was expected and never heard of" }] }, good: verified, bad: unverified, [awkward]: { ...verified, run: awkward } };
const span = (spanId: string) => ({ traceId: "0af7651916cd43dd8448eb211c80319c", spanId, name: "chat", startTimeUnixNano: "1", endTimeUnixNano: "2" });
const traces: OtlpTraces = {
  resourceSpans: [
    { scopeSpans: [{ spans: [span("00000000000000a1"), span("00000000000000a2")] }, { spans: [span("00000000000000a3")] }] },
    { scopeSpans: [{ spans: [span("00000000000000b1"), span("00000000000000b2"), span("00000000000000b3"), span("00000000000000b4")] }] },
  ],
};

const servers: Server[] = [];
const listen = async (server: Server): Promise<string> => {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};
let service = "", collector = "", nobody = "";
let collectorSays = 200;
const collected: { path: string; type: string; body: string }[] = [];
before(async () => {
  service = await listen(createServer((asked, answer) => {
    const { pathname, searchParams } = new URL(asked.url ?? "/", "http://service.invalid");
    const run = searchParams.get("run") ?? "";
    const body = asked.method !== "GET" ? undefined : pathname === "/forktallie/report" ? reports[run] : pathname === "/forktallie/traces" && run in reports ? traces : undefined;
    answer.writeHead(body ? 200 : 400, { "content-type": "application/json" }).end(JSON.stringify(body ?? { error: "refused" }));
  }));
  collector = await listen(createServer((asked, answer) => {
    let body = "";
    asked.setEncoding("utf8").on("data", (part: string) => { body += part; }).on("end", () => {
      collected.push({ path: `${asked.method} ${asked.url}`, type: asked.headers["content-type"] ?? "", body });
      answer.writeHead(collectorSays, { "content-type": "application/json" }).end("{}");
    });
  }));
  // A port that was just free, with nobody behind it.
  const gone = createServer();
  nobody = await listen(gone);
  await new Promise((resolve) => gone.close(resolve));
});
after(() => { for (const server of servers) server.close(); });

const forktallie = (args: string[], env: Record<string, string> = { FORKTALLIE_SERVICE: service }): Promise<{ code: number | null; out: string; all: string }> =>
  new Promise((resolve) => {
    const { FORKTALLIE_SERVICE: _, ...rest } = process.env;
    const child = execFile(process.execPath, [cli, ...args], { env: { ...rest, ...env }, timeout: 10_000 }, (_error, out, err) => resolve({ code: child.exitCode, out, all: out + err }));
  });

test("D17: report of a VERIFIED run prints the verdict and the count, and exits 0", async () => {
  const { code, out } = await forktallie(["report", "good"]);
  assert.match(out, /\bVERIFIED\b/);
  assert.match(out, /\b47\b/);
  assert.equal(code, 0);
});

test("D17: report of an UNVERIFIED run prints one line for each problem, and exits 1", async () => {
  const { code, out } = await forktallie(["report", "bad"]);
  assert.match(out, /\bUNVERIFIED\b/);
  assert.match(out, /\b31\b/);
  for (const { kind, detail } of unverified.problems) {
    const lines = out.split("\n").filter((line) => line.includes(detail));
    assert.equal(lines.length, 1, kind);
    assert.ok(lines[0]!.includes(kind), `the line says ${kind}`);
  }
  assert.equal(code, 1);
});

for (const [run, code] of [["good", 0], ["bad", 1]] as const) {
  test(`D17: report --json prints the report as JSON and nothing else, and exits ${code} for ${run}`, async () => {
    const answer = await forktallie(["report", run, "--json"]);
    assert.equal(answer.code, code);
    assert.deepEqual(JSON.parse(answer.out), reports[run]);
  });
}

test("D17: traces prints the repaired OTLP as JSON", async () => {
  const { code, out } = await forktallie(["traces", "good"]);
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(out), traces);
});

test("D17: traces --to forwards them instead, and says how many spans went", async () => {
  collected.length = 0;
  const { code, out, all } = await forktallie(["traces", "good", "--to", collector]);
  assert.equal(code, 0);
  assert.deepEqual(collected.map(({ path }) => path), ["POST /v1/traces"]);
  assert.match(collected[0]!.type, /^application\/json/);
  assert.deepEqual(JSON.parse(collected[0]!.body), traces);
  assert.match(all, /\b7\b/);
  assert.ok(!out.includes("00000000000000a1"), "the traces are not printed as well");
});

for (const [given, used] of [["/otlp?tenant=a", "/otlp/v1/traces?tenant=a"], ["/v1/traces?tenant=a", "/v1/traces?tenant=a"]] as const) {
  test(`E6: traces --to an address ending in ${given} posts to ${used}`, async () => {
    collected.length = 0;
    const { code } = await forktallie(["traces", "good", "--to", `${collector}${given}`]);
    assert.equal(code, 0);
    assert.deepEqual(collected.map(({ path }) => path), [`POST ${used}`]);
  });
}

test("D17 (derived): traces --to a collector that refuses exits 2", async () => {
  collectorSays = 503;
  try {
    collected.length = 0;
    assert.equal((await forktallie(["traces", "good", "--to", collector])).code, 2);
    assert.equal(collected.length, 1);
  } finally {
    collectorSays = 200;
  }
});

test("D17: --service replaces the address, and wins over FORKTALLIE_SERVICE", async () => {
  assert.equal((await forktallie(["report", "good", "--service", service], {})).code, 0);
  assert.equal((await forktallie(["report", "good", "--service", service], { FORKTALLIE_SERVICE: nobody })).code, 0);
});

test("D17 (derived): a run's name reaches the service as it was given", async () => {
  const { code, out } = await forktallie(["report", awkward, "--json"]);
  assert.equal(code, 0);
  assert.equal((JSON.parse(out) as Report).run, awkward);
});

for (const [what, args] of [
  ["nothing", []], ["an unknown command", ["frobnicate"]], ["report without a run", ["report"]], ["traces without a run", ["traces"]],
  ["an unknown option", ["report", "good", "--frobnicate"]],
  ["undone without a run (G10)", ["undone"]], ["undone with one word too many (G10)", ["undone", "rolled", "mch_b", "mch_c"]], ["--to without a URL", ["traces", "good", "--to"]],
] as const) {
  test(`D17: a wrong call exits 2 and says how to call it: ${what}`, async () => {
    const { code, all } = await forktallie([...args]);
    assert.equal(code, 2);
    assert.match(all, /forktallie report/);
    assert.match(all, /forktallie traces/);
  });
}

for (const command of ["report", "traces"]) {
  test(`D17: ${command} exits 2 when the service cannot be reached, and prints no verdict`, async () => {
    const { code, out } = await forktallie([command, "good"], { FORKTALLIE_SERVICE: nobody });
    assert.equal(code, 2);
    assert.doesNotMatch(out, /VERIFIED/);
  });

  test(`D17 (derived): ${command} exits 2 when the service answers an error`, async () => {
    const { code, out } = await forktallie([command, "refused"]);
    assert.equal(code, 2);
    assert.doesNotMatch(out, /VERIFIED/);
  });
}

// G10

test("G10: undone prints how many calls were undone and a line for each, and exits 0", async () => {
  const { code, out } = await forktallie(["undone", "rolled", "mch_b"]);
  assert.match(out, /^2 undone call(s|\(s\))/m);
  for (const [id, name, answer] of [["rolled/mch_a#2", "chat", "msg-2"], ["rolled/mch_a#3", "charge", "msg-3"]] as const) {
    const lines = out.split("\n").filter((line) => line.includes(id));
    assert.equal(lines.length, 1, id);
    for (const word of [name, "mch_a", answer]) assert.ok(lines[0]!.replace(id, "").includes(word), `the line says ${word}`);
  }
  assert.ok(!out.includes("msg-1"), "what was kept is not listed");
  assert.equal(code, 0);
});

test("G10: undone exits 0 when nothing was undone", async () => {
  const { code, out } = await forktallie(["undone", "rolled", "mch_c"]);
  assert.match(out, /^0 undone call(s|\(s\))/m);
  assert.equal(code, 0);
});

test("G10: undone says when a machine replaced none, and exits 0", async () => {
  const { code, out } = await forktallie(["undone", "rolled", "mch_a"]);
  assert.match(out, /^mch_a replaced no machine$/m);
  assert.equal(code, 0);
});

for (const [what, run, machine] of [["the run is UNVERIFIED", "rolled-unsure", "mch_b"], ["the machine is not declared", "rolled", "mch_z"]] as const) {
  test(`G10: undone is not sure when ${what}, says why, and exits 1`, async () => {
    const { code, out } = await forktallie(["undone", run, machine]);
    assert.match(out, /^not sure: \S/m);
    assert.doesNotMatch(out, /undone call/);
    assert.equal(code, 1);
  });
}

for (const [run, machine, exit] of [["rolled", "mch_b", 0], ["rolled", "mch_a", 0], ["rolled-unsure", "mch_b", 1]] as const) {
  test(`G10: undone --json prints the answer of memoryOf and nothing else: ${machine} of ${run}, and exits ${exit}`, async () => {
    const { code, out } = await forktallie(["undone", run, machine, "--json"]);
    assert.equal(code, exit);
    assert.deepEqual(JSON.parse(out), (await loadMemoryOf())(reports[run]!, machine));
  });
}

test("G10: undone exits 2 when the service cannot be reached or answers an error, and says nothing of calls", async () => {
  for (const [run, env] of [["rolled", { FORKTALLIE_SERVICE: nobody }], ["refused", { FORKTALLIE_SERVICE: service }]] as const) {
    const { code, out, all } = await forktallie(["undone", run, "mch_b"], env);
    assert.equal(code, 2);
    assert.doesNotMatch(out, /undone call|not sure/);
    assert.match(all, /\/forktallie\/report/, "it has asked for the report");
  }
});

test("G10: the usage names the command", async () => {
  const { code, all } = await forktallie([]);
  assert.equal(code, 2);
  assert.match(all, /forktallie undone/);
});

// K2

test("K2: undone without a machine lists the calls undone in the run, in the report's order, and exits 0", async () => {
  const { code, out } = await forktallie(["undone", "once"]);
  assert.match(out, /^2 undone call(s|\(s\))/m);
  const lines = out.split("\n").filter((line) => line.includes("rolled/mch_a#"));
  assert.equal(lines.length, 2);
  for (const [index, words] of [["rolled/mch_a#2", "chat", "msg-2"], ["rolled/mch_a#3", "charge", "msg-3"]].entries()) {
    for (const word of words) assert.ok(lines[index]!.includes(word), `line ${index + 1} says ${word}`);
  }
  assert.ok(!out.includes("msg-1"), "what was kept is not listed");
  assert.equal(code, 0);
});

test("K2: undone without a machine prints the lines that it prints for the only machine that stands", async () => {
  const [run, machine] = [await forktallie(["undone", "once"]), await forktallie(["undone", "once", "mch_b"])];
  assert.equal(run.code, 0);
  assert.equal(run.out, machine.out);
});

for (const [what, run] of [["the last rollback brought every call back", "rolled"], ["nothing was rolled back", "straight"]] as const) {
  test(`K2: undone without a machine says 0 and exits 0 when ${what}`, async () => {
    const { code, out } = await forktallie(["undone", run]);
    assert.match(out, /^0 undone call(s|\(s\))/m);
    assert.doesNotMatch(out, /msg-|replaced no machine/);
    assert.equal(code, 0);
  });
}

test("K2: undone without a machine is not sure of an UNVERIFIED run, says why, and exits 1", async () => {
  const { code, out } = await forktallie(["undone", "rolled-unsure"]);
  assert.match(out, /^not sure: \S/m);
  assert.doesNotMatch(out, /undone call/);
  assert.equal(code, 1);
});

for (const [run, exit] of [["once", 0], ["straight", 0], ["rolled-unsure", 1]] as const) {
  test(`K2: undone ${run} --json prints the answer of undoneIn and nothing else, and exits ${exit}`, async () => {
    const { code, out } = await forktallie(["undone", run, "--json"]);
    assert.equal(code, exit);
    assert.deepEqual(JSON.parse(out), (await loadUndoneIn())(reports[run]!));
  });
}

test("K2: undone without a machine exits 2 when the service cannot be reached or answers an error", async () => {
  for (const [run, env] of [["once", { FORKTALLIE_SERVICE: nobody }], ["refused", { FORKTALLIE_SERVICE: service }]] as const) {
    const { code, out, all } = await forktallie(["undone", run], env);
    assert.equal(code, 2);
    assert.doesNotMatch(out, /undone call|not sure/);
    assert.match(all, /\/forktallie\/report/, "it has asked for the report");
  }
});

// L6

/** Its lines, none of which has a control character. */
const cleanLines = (out: string): string[] => {
  const lines = out.replace(/\n$/, "").split("\n");
  for (const line of lines) assert.ok(!/[\u0000-\u001f\u007f-\u009f]/.test(line), `no control character in ${JSON.stringify(line)}`);
  return lines;
};
test("L6: undone prints one line for a call whose name, machine and answer id have line breaks and other control characters", async () => {
  const { code, out } = await forktallie(["undone", "messy", "mch_b"]);
  assert.equal(code, 0);
  const lines = cleanLines(out).filter((line) => line.includes("rolled/mch_a#2"));
  assert.equal(lines.length, 1);
  for (const word of ["chat_", "mch_", "msg_"]) assert.ok(lines[0]!.includes(word + escaped), `it has ${word} as JSON writes it`);
});

test("L6 (derived): undone without a machine prints the same line", async () => {
  const [run, machine] = [await forktallie(["undone", "messy"]), await forktallie(["undone", "messy", "mch_b"])];
  assert.deepEqual([run.code, run.out], [0, machine.out]);
  assert.ok(cleanLines(run.out).some((line) => line.includes(`chat_${escaped}`)));
});

test("L6 (derived): letters beyond ASCII are printed as they are", async () => {
  assert.ok((await forktallie(["report", "messy-bad"])).out.includes("caf\u00e9 \u6771\u4eac"));
});

test("L6: report prints one line for a problem whose detail has line breaks and other control characters", async () => {
  const { code, out } = await forktallie(["report", "messy-bad"]);
  assert.equal(code, 1);
  assert.equal(cleanLines(out).filter((line) => line.includes("silent") && line.includes(`mch_${escaped} was expected`)).length, 1);
});

test("L6: --json keeps the values as they are", async () => {
  const undone = await forktallie(["undone", "messy", "mch_b", "--json"]);
  assert.deepEqual((JSON.parse(undone.out) as { undone: object[] }).undone, [messy.operations[1]]);
  const report = await forktallie(["report", "messy-bad", "--json"]);
  assert.deepEqual(JSON.parse(report.out), reports["messy-bad"]);
});

test("L6 (derived): a machine given with control characters is printed escaped too", async () => {
  const { code, out } = await forktallie(["undone", "messy", `mch_${raw}`]);
  assert.equal(code, 0);
  assert.deepEqual(cleanLines(out), [`mch_${escaped} replaced no machine`]);
});
