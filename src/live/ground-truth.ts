// Runs OUTSIDE every captured machine: a mock model provider and a raw OTLP recorder.
// Each writes its own append-only file; neither reads the other's.
import { appendFileSync, mkdirSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

async function bodyOf(request: IncomingMessage): Promise<string> {
  const parts: Buffer[] = [];
  for await (const part of request) parts.push(part as Buffer);
  return Buffer.concat(parts).toString("utf8");
}

function listen(server: Server, host: string, port: number): Promise<Server> {
  return new Promise((resolve, reject) => server.once("error", reject).listen(port, host, () => resolve(server)));
}

export async function startGroundTruth(options: { directory: string; host: string; providerPort: number; receiverPort: number }): Promise<{ close(): void }> {
  mkdirSync(options.directory, { recursive: true });
  let receipts = 0;
  const provider = createServer(async (request, response) => {
    const asked: unknown = JSON.parse(await bodyOf(request));
    // The receipt is on disk before the caller hears anything.
    const receipt = { receipt: randomUUID(), n: ++receipts, at: new Date().toISOString(), from: request.socket.remoteAddress, cents: 10, asked };
    appendFileSync(join(options.directory, "receipts.jsonl"), JSON.stringify(receipt) + "\n");
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ receipt: receipt.receipt, text: "ok" }));
  });
  let deliveries = 0;
  const receiver = createServer(async (request, response) => {
    const raw = await bodyOf(request);
    const delivery = { n: ++deliveries, at: new Date().toISOString(), from: request.socket.remoteAddress, machine: request.headers["x-forkline-machine"], otlp: JSON.parse(raw) as unknown };
    appendFileSync(join(options.directory, "deliveries.jsonl"), JSON.stringify(delivery) + "\n");
    response.setHeader("content-type", "application/json");
    response.end("{}");
  });
  await listen(provider, options.host, options.providerPort);
  await listen(receiver, options.host, options.receiverPort);
  return {
    close: () => {
      provider.close();
      receiver.close();
    },
  };
}
