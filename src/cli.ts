#!/usr/bin/env node
// Asks Forkallie's host service about a run, from the worker it is on.
import { parseArgs } from "node:util";
import { forward } from "./ask.ts";
import { Run } from "./virtax.ts";

const usage = `usage:
  forkallie report RUN [--json]     says whether the run's count can be relied on: exits 0 for VERIFIED, 1 for UNVERIFIED
  forkallie undone RUN [MACHINE] [--json]
                                     lists the calls undone in the run, or when MACHINE took another's place: exits 1 when
                                     it cannot be sure
  forkallie traces RUN [--to URL]   prints the run's repaired spans as OTLP JSON, or sends them to a collector
All take --service URL, or FORKALLIE_SERVICE, for Forkallie's host service. Any failure exits 2.`;

/** On one line: a name may have line breaks, and whatever else a terminal acts on. Written as JSON escapes them. */
const oneLine = (text: string): string =>
  text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, (char) => (char < " " ? JSON.stringify(char).slice(1, -1) : `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`));

function read() {
  try {
    const { values, positionals: [command, run, machine, ...more] } = parseArgs({
      allowPositionals: true, options: { json: { type: "boolean" }, to: { type: "string" }, service: { type: "string" } },
    });
    const wrong = command === "report" || command === "undone" ? values.to : command === "traces" ? values.json : true;
    if (!run || more.length > 0 || wrong !== undefined || machine === "" || (machine !== undefined && command !== "undone")) return undefined;
    return { ...values, command, run, machine };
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
  const service = asked.service ?? process.env["FORKALLIE_SERVICE"];
  // Only a fork needs the Virtax client.
  const run = new Run({} as ConstructorParameters<typeof Run>[0], { run: asked.run, ...(service ? { service } : {}) });
  if (asked.command === "report") {
    const report = await run.report();
    const { verdict, count, problems } = report;
    console.log(asked.json ? JSON.stringify(report, null, 1) : [`${verdict}: ${count} operation(s)`, ...problems.map(({ kind, detail }) => `  ${kind}: ${detail}`)].map(oneLine).join("\n"));
    return verdict === "VERIFIED" ? 0 : 1;
  }
  if (asked.command === "undone") {
    const answer = asked.machine === undefined ? await run.undone() : await run.memory(asked.machine);
    const said = !answer.sure ? [`not sure: ${answer.why}`] : answer.undone === null ? [`${asked.machine} replaced no machine`] : [
      `${answer.undone.length} undone call${answer.undone.length === 1 ? "" : "s"}`,
      ...answer.undone.map(({ epoch, seq, name, machine, response }) => `  ${epoch}#${seq}  ${name}  ${machine}  ${response ?? "no answer id"}`),
    ];
    console.log(asked.json ? JSON.stringify(answer, null, 1) : said.map(oneLine).join("\n"));
    return answer.sure ? 0 : 1;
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
