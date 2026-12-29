// The negative control: breaks copies of recorded runs in ways a wrong ledger would, and passes only if the check notices each.
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verify } from "../src/verify.ts";
import type { Report } from "../src/core/ledger.ts";

const base = process.argv[2] ?? "runs/live";
const work = mkdtempSync(join(tmpdir(), "forkline-tamper-"));
const breaks: Record<string, (report: Report) => void> = {
  "a fork's work counted as its source's": (report) => { report.operations = report.operations.filter(({ machine }) => machine === report.operations[0]!.machine); report.count = report.operations.length; },
  "one operation lost and another counted twice, with the total unchanged": (report) => { report.operations[0]!.response = report.operations[1]!.response; },
  "one operation too many": (report) => { report.operations.push({ ...report.operations[0]!, response: "msg_invented" }); report.count++; },
};
let missed = 0, tried = 0;
try {
  for (const name of readdirSync(base).filter((entry) => entry.startsWith("forkline-between-"))) {
    if (!verify(join(base, name)).ledgerMatches || new Set((JSON.parse(readFileSync(join(base, name, "ledger.json"), "utf8")) as Report).operations.map(({ machine }) => machine)).size < 2) continue;
    for (const [what, breaking] of Object.entries(breaks)) {
      const copy = join(work, `${tried++}`);
      cpSync(join(base, name), copy, { recursive: true });
      const report = JSON.parse(readFileSync(join(copy, "ledger.json"), "utf8")) as Report;
      breaking(report);
      writeFileSync(join(copy, "ledger.json"), JSON.stringify(report));
      const noticed = verify(copy).ledgerMatches === false;
      if (!noticed) missed++;
      console.log(`- ${noticed ? "noticed" : "MISSED"}: ${what} (${name})`);
    }
  }
} finally {
  rmSync(work, { recursive: true });
}
if (tried === 0) console.error("no matching run with a fork to break");
process.exitCode = tried === 0 || missed > 0 ? 1 : 0;
