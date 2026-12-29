#!/usr/bin/env node
// Asks ForkTallie's host service about a run, from the worker it is on.
import { parseArgs } from "node:util";
import { forward } from "./ask.ts";
import { Run } from "./virtax.ts";

const usage = `usage:
  forktallie report RUN [--json]     says whether the run's count can be relied on: exits 0 for VERIFIED, 1 for UNVERIFIED
  forktallie undone RUN MACHINE [--json]
                                     lists the calls undone when MACHINE took another's place: exits 1 when it cannot be sure
  forktallie traces RUN [--to URL]   prints the run's repaired spans as OTLP JSON, or sends them to a collector
All take --service URL, or FORKTALLIE_SERVICE, for ForkTallie's host service. Any failure exits 2.`;

function read() {
  try {
    const { values, positionals: [command, run, machine, ...more] } = parseArgs({
      allowPositionals: true, options: { json: { type: "boolean" }, to: { type: "string" }, service: { type: "string" } },
    });
    const wrong = command === "report" || command === "undone" ? values.to : command === "traces" ? values.json : true;
    if (!run || more.length > 0 || wrong !== undefined || (command === "undone") !== Boolean(machine)) return undefined;
    return { ...values, command, run, machine: machine ?? "" };
  } catch {
    return undefined;
  }
}

async function main(): Promise<number> {
  const asked = read();
  if (!asked) {
    console.error(usage);
    return 2;
  }
  const service = asked.service ?? process.env["FORKTALLIE_SERVICE"];
  // Only a fork needs the Virtax client.
  const run = new Run({} as ConstructorParameters<typeof Run>[0], { run: asked.run, ...(service ? { service } : {}) });
  if (asked.command === "report") {
    const report = await run.report();
    const { verdict, count, problems } = report;
    console.log(asked.json ? JSON.stringify(report, null, 1) : [`${verdict}: ${count} operation(s)`, ...problems.map(({ kind, detail }) => `  ${kind}: ${detail}`)].join("\n"));
    return verdict === "VERIFIED" ? 0 : 1;
  }
  if (asked.command === "undone") {
    const memory = await run.memory(asked.machine);
    const said = !memory.sure ? [`not sure: ${memory.why}`] : memory.undone === null ? [`${asked.machine} replaced no machine`] : [
      `${memory.undone.length} undone call${memory.undone.length === 1 ? "" : "s"}`,
      ...memory.undone.map(({ epoch, seq, name, machine, response }) => `  ${epoch}#${seq}  ${name}  ${machine}  ${response ?? "no answer id"}`),
    ];
    console.log(asked.json ? JSON.stringify(memory, null, 1) : said.join("\n"));
    return memory.sure ? 0 : 1;
  }
  const traces = await run.traces();
  if (asked.to === undefined) console.log(JSON.stringify(traces));
  else {
    await forward(fetch, traces, asked.to);
    const sent = traces.resourceSpans.flatMap(({ scopeSpans }) => scopeSpans.flatMap(({ spans }) => spans)).length;
    console.log(`${sent} span(s) sent to ${asked.to}`);
  }
  return 0;
}

// Set rather than exited with, so that all of a long answer is written.
process.exitCode = await main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  return 2;
});
