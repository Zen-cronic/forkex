// Probe: which "random" values does a forked Node process repeat?
import { createServer } from "node:http";
import { readSync, openSync } from "node:fs";
import { randomBytes, randomUUID, randomInt } from "node:crypto";
import { RandomIdGenerator } from "@opentelemetry/sdk-trace";

const ids = new RandomIdGenerator();
const kernel = () => { const b = Buffer.alloc(16); const f = openSync("/dev/urandom", "r"); readSync(f, b); return b.toString("hex"); };
const draw = () => ({ kernel: kernel(),
  mathRandom: Math.random(), otelSpanId: ids.generateSpanId(), otelTraceId: ids.generateTraceId(),
  uuid: randomUUID(), uuidUncached: randomUUID({ disableEntropyCache: true }),
  bytes: randomBytes(16).toString("hex"), int: randomInt(2 ** 40), webcrypto: Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("hex"),
});
const before = draw();
let after: unknown;
let machine = "unreleased";
let phase = "barrier";
createServer((request, response) => {
  if (request.method === "POST") {
    machine = new URL(request.url ?? "/", "http://guest").searchParams.get("machine") ?? "";
    after ??= [draw(), draw()];
    phase = "done";
  }
  response.end(JSON.stringify({ phase, machine, held: 0, pid: process.pid, marker: before.uuid, startedAt: 0, counter: 0, wall: Date.now(), after }));
}).listen(8080, "127.0.0.1");
