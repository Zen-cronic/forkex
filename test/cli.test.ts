// D17 and E6: the command line, run as a process against a service on a loopback port.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import type { Report } from "../src/core/ledger.ts";
import type { OtlpTraces } from "../src/core/otlp.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const verified = { run: "good", verdict: "VERIFIED", count: 47, operations: [], epochs: [], problems: [], machines: [{ machine: "mch_a", from: null, replaces: null }] } as Report;
const unverified = {
  run: "bad", verdict: "UNVERIFIED", count: 31, operations: [], epochs: [], machines: [],
  problems: [{ kind: "silent", detail: "mch_b was expected and never heard of" }, { kind: "unclosed", detail: "bad/5f7d665fbee1 has not said it is done" }],
} as Report;
const awkward = "nightly/review 1&machine=x#ü";
const reports: Record<string, Report> = { good: verified, bad: unverified, [awkward]: { ...verified, run: awkward } };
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
  ["an unknown option", ["report", "good", "--frobnicate"]], ["--to without a URL", ["traces", "good", "--to"]],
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
