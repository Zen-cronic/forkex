// The negative control: breaks copies of recorded runs in ways a wrong ledger, repair or provider would, and passes only if the check notices each.
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verify, wrong } from "../src/verify.ts";
import type { Report } from "../src/core/ledger.ts";
import type { OtlpTraces } from "../src/core/otlp.ts";

interface Run { ledger: Report | null; receipts: string[]; traces: string }

const base = process.argv[2] ?? "runs/live";
const work = mkdtempSync(join(tmpdir(), "forktallie-tamper-"));
/** Each changes a run in place, and leaves alone a run it has no way to break. */
const breaks: Record<string, (run: Run) => void> = {
  "a fork's work counted as its source's": ({ ledger }) => { if (ledger) { ledger.operations = ledger.operations.filter(({ machine }) => machine === ledger.operations[0]!.machine); ledger.count = ledger.operations.length; } },
  "one operation lost and another counted twice, with the total unchanged": ({ ledger }) => { if (ledger) ledger.operations[0]!.response = ledger.operations.at(-1)!.response; },
  "one operation too many": ({ ledger }) => { if (ledger) ledger.count = ledger.operations.push({ ...ledger.operations[0]!, response: "msg_invented" }); },
  "one operation listed twice, with the count unchanged": ({ ledger }) => { ledger?.operations.push({ ...ledger.operations[0]! }); },
  "a failed operation under VERIFIED": ({ ledger }) => { if (ledger?.verdict === "VERIFIED") ledger.operations[0]!.outcome = "error"; },
  "no receipts": (run) => { run.receipts = []; },
  "one answered receipt removed": (run) => {
    const attributes = (JSON.parse(run.traces) as OtlpTraces).resourceSpans.flatMap(({ scopeSpans }) => scopeSpans.flatMap(({ spans }) => spans.flatMap((span) => span.attributes ?? [])));
    const answered = run.receipts.findIndex((line) => attributes.some(({ key, value }) => key === "gen_ai.response.id" && value["stringValue"] === (JSON.parse(line) as { id: string }).id));
    run.receipts = run.receipts.filter((_, index) => index !== answered);
  },
  "no repaired traces": (run) => { run.traces = JSON.stringify({ resourceSpans: [] }); },
};

/** What is wrong with a recorded run. One that cannot be read is wrong too. */
function fault(directory: string): string | undefined {
  try {
    return wrong(verify(directory));
  } catch (error) {
    return String(error);
  }
}
function read(directory: string): Run {
  const file = (name: string): string => readFileSync(join(directory, name), "utf8");
  return {
    ledger: existsSync(join(directory, "ledger.json")) ? JSON.parse(file("ledger.json")) as Report : null,
    receipts: file("receipts.jsonl").split("\n").filter(Boolean), traces: file("traces.json"),
  };
}

let missed = 0, tried = 0;
try {
  // Only a run that is right can show that it was the break that was noticed.
  const right = readdirSync(base).sort().filter((name) => fault(join(base, name)) === undefined);
  for (const [what, breaking] of Object.entries(breaks)) {
    const noticed: string[] = [], unnoticed: string[] = [];
    for (const name of right) {
      const run = read(join(base, name)), before = JSON.stringify(run);
      breaking(run);
      if (JSON.stringify(run) === before) continue;
      const copy = join(work, `${tried++}`);
      cpSync(join(base, name), copy, { recursive: true });
      if (run.ledger) writeFileSync(join(copy, "ledger.json"), JSON.stringify(run.ledger));
      writeFileSync(join(copy, "receipts.jsonl"), run.receipts.map((line) => `${line}\n`).join(""));
      writeFileSync(join(copy, "traces.json"), run.traces);
      (fault(copy) === undefined ? unnoticed : noticed).push(name);
    }
    missed += unnoticed.length;
    if (noticed.length > 0) console.log(`- noticed: ${what} (${noticed.length} run(s))`);
    if (unnoticed.length > 0) console.log(`- MISSED: ${what} (${unnoticed.join(", ")})`);
    if (noticed.length + unnoticed.length === 0) console.log(`- not tried, for want of a run it could break: ${what}`);
  }
} finally {
  rmSync(work, { recursive: true });
}
if (tried === 0) console.error("no run that is right to break");
process.exitCode = tried === 0 || missed > 0 ? 1 : 0;
