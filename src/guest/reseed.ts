// Probe: how soon after a fork does the kernel's randomness differ? It draws without pause across the capture.
// Two machines run the same instructions up to the capture, so their clock readings agree exactly until then and never after.
import { createServer } from "node:http";
import { kernelHex } from "../client/index.ts";

const began = process.hrtime.bigint();
const draws: string[] = [], times: number[] = [];
let phase = "starting";
const elapsed = (): number => Number((process.hrtime.bigint() - began) / 1_000n);
const draw = (): void => {
  for (const until = elapsed() + 2_000; elapsed() < until;) {
    // The clock first: a draw after a reading the machines do not share was made after the capture.
    times.push(Number(process.hrtime.bigint() - began));
    draws.push(kernelHex(8));
    for (const next = elapsed() + 10; elapsed() < next;);
  }
  if (phase === "starting") phase = "barrier";
  if (phase !== "done" && draws.length < 150_000) setImmediate(draw);
};
draw();
createServer((request, response) => {
  if (request.method === "POST") phase = "done";
  response.end(JSON.stringify({ phase, marker: "", counter: 0, ...(phase === "done" ? { draws: draws.join(","), times: times.join(",") } : {}) }));
}).listen(8080, "127.0.0.1");
