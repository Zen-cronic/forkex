// The mock model provider, in a machine of its own that is never captured. It knows nothing of Forkallie.
import { appendFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";

// The first process of a machine gets no default for this signal, and would be waited for. Each receipt is on disk by then.
process.on("SIGTERM", () => process.exit(0));

// Connections are kept open for a minute, as a provider behind a load balancer does.
createServer({ keepAliveTimeout: 60_000 }, async (request, response) => {
  const parts: Buffer[] = [];
  for await (const part of request) parts.push(part as Buffer);
  const body = JSON.parse(Buffer.concat(parts).toString("utf8")) as { delay?: number; model?: string; metadata?: { run: string; task: string; delay: string } };
  // A model SDK's chat request says in its metadata what the hand-written agents say outright. Its receipt is the same.
  const isChat = request.url === "/v1/chat/completions";
  const asked = isChat ? { run: body.metadata?.run, task: body.metadata?.task, delay: Number(body.metadata?.delay ?? 0) } : body;
  // The receipt is written before the caller hears anything, so it stands even when the caller is gone.
  const receipt = { id: `msg_${randomUUID()}`, at: new Date().toISOString(), from: request.socket.remoteAddress, cents: 10, asked };
  appendFileSync("/data/receipts.jsonl", JSON.stringify(receipt) + "\n");
  const answer = !isChat ? { id: receipt.id, text: "ok" } : {
    id: receipt.id, object: "chat.completion", created: Math.floor(Date.now() / 1000), model: body.model,
    choices: [{ index: 0, finish_reason: "stop", logprobs: null, message: { role: "assistant", content: "ok", refusal: null } }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  };
  setTimeout(() => response.setHeader("content-type", "application/json").end(JSON.stringify(answer)), asked.delay ?? 0);
}).listen(9101, "0.0.0.0");
