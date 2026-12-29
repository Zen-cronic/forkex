// What the ledger adds to an operation, measured from inside a machine, before a capture and after it.
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { ForkTallie } from "../client/index.ts";

const { run, forktallie: url } = JSON.parse(readFileSync("/app/config.json", "utf8")) as { run: string; forktallie: string };
const forktallie = new ForkTallie({ url, run });
const at = (sorted: number[], q: number): number => Number(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))]!.toFixed(2));
async function measure(samples: number): Promise<unknown> {
  const took: number[] = [];
  for (let n = 0; n < samples; n++) {
    const from = performance.now();
    await forktallie.operation("nothing", async () => n, { responseId: (value) => `${n}-${value}` });
    took.push(performance.now() - from);
  }
  const first = Number(took[0]!.toFixed(2));
  took.sort((a, b) => a - b);
  return { samples, first, p50: at(took, 0.5), p95: at(took, 0.95), max: at(took, 1) };
}
await measure(50);
const before = await measure(500);
let phase = "barrier", after: unknown;
createServer((request, response) => {
  if (request.method === "POST" && phase === "barrier") {
    phase = "running";
    void measure(500).then((result) => {
      after = result;
      phase = "done";
    });
  }
  response.end(JSON.stringify({ phase, before, after, marker: "", counter: 0 }));
}).listen(8080, "127.0.0.1");
