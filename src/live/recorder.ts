// The mock model provider, in a machine of its own that is never captured. It knows nothing of ForkTallie.
import { appendFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";

// The first process of a machine gets no default for this signal, and would be waited for. Each receipt is on disk by then.
process.on("SIGTERM", () => process.exit(0));

// Connections are kept open for a minute, as a provider behind a load balancer does.
createServer({ keepAliveTimeout: 60_000 }, async (request, response) => {
  const parts: Buffer[] = [];
  for await (const part of request) parts.push(part as Buffer);
  const asked = JSON.parse(Buffer.concat(parts).toString("utf8")) as { delay?: number };
  // The receipt is written before the caller hears anything, so it stands even when the caller is gone.
  const receipt = { id: `msg_${randomUUID()}`, at: new Date().toISOString(), from: request.socket.remoteAddress, cents: 10, asked };
  appendFileSync("/data/receipts.jsonl", JSON.stringify(receipt) + "\n");
  setTimeout(() => response.setHeader("content-type", "application/json").end(JSON.stringify({ id: receipt.id, text: "ok" })), asked.delay ?? 0);
}).listen(9101, "0.0.0.0");
