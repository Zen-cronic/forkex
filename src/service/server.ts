// The host service: an OTLP/HTTP receiver and the operation ledger, on every worker.
// `whoIs` asks the worker which machine holds the caller's address, so a fork cannot pass for its source.
import { createServer, type IncomingMessage, type Server } from "node:http";
import { gunzipSync } from "node:zlib";
import { Ledger, LedgerError, type ClaimRequest, type PresentRequest, type SettleRequest } from "../core/ledger.ts";
import { repair, toOtlp, type Lineage } from "../core/repair.ts";
import type { Delivery, OtlpTraces } from "../core/otlp.ts";

export type WhoIs = (address: string) => Promise<string | undefined>;
const most = 16 * 1024 * 1024;

async function bodyOf(request: IncomingMessage): Promise<string> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of request as AsyncIterable<Buffer>) {
    if ((size += part.length) > most) throw new LedgerError("the request is larger than 16 MiB");
    parts.push(part);
  }
  const bytes = Buffer.concat(parts);
  return (request.headers["content-encoding"] === "gzip" ? gunzipSync(bytes, { maxOutputLength: most }) : bytes).toString("utf8");
}

export function lineageOf(ledger: Ledger, run: string): Lineage {
  const { epochs } = ledger.report(run);
  const machineOf = new Map(epochs.map(({ id, machine }) => [id, machine]));
  return new Map(epochs.flatMap(({ machine, parent }) => (parent !== null ? [[machine, machineOf.get(parent)!] as const] : [])));
}

export function serve(ledger: Ledger, whoIs: WhoIs): Server {
  return createServer(async (request, response) => {
    const answer = (status: number, body: unknown): void => {
      response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    };
    try {
      const url = new URL(request.url ?? "/", "http://forkline");
      const route = `${request.method} ${url.pathname}`;
      const machine = await whoIs((request.socket.remoteAddress ?? "").replace(/^::ffff:/, ""));
      if (route === "GET /healthz") return answer(200, { ok: true, you: machine ?? null });

      // Machines may only add evidence. Only the host itself may read it or say what to expect.
      if (machine !== undefined) {
        if (route === "POST /v1/traces") {
          if (!(request.headers["content-type"] ?? "").startsWith("application/json")) return answer(415, { error: "send OTLP as JSON (http/json)" });
          const body = await bodyOf(request);
          const traces = JSON.parse(body) as Partial<OtlpTraces>;
          if (!Array.isArray(traces.resourceSpans)) return answer(400, { error: "no resourceSpans" });
          ledger.deliver(machine, body);
          return answer(200, {});
        }
        if (route === "POST /forkline/claim") return answer(200, ledger.claim(machine, JSON.parse(await bodyOf(request)) as ClaimRequest));
        if (route === "POST /forkline/settle") return answer(200, ledger.settle(machine, JSON.parse(await bodyOf(request)) as SettleRequest));
        if (route === "POST /forkline/present") return answer(200, ledger.present(machine, JSON.parse(await bodyOf(request)) as PresentRequest));
        return answer(403, { error: "a machine may only send evidence" });
      }

      const run = url.searchParams.get("run") ?? "";
      if (route === "POST /forkline/expect") {
        ledger.expect(run, JSON.parse(await bodyOf(request)) as string[]);
        return answer(200, {});
      }
      if (route === "GET /forkline/report") return answer(200, ledger.report(run));
      if (route === "GET /forkline/deliveries" || route === "GET /forkline/traces") {
        const machines = new Set(url.searchParams.getAll("machine"));
        const mine = ledger.deliveries().filter((delivery) => machines.size === 0 || machines.has(delivery.machine));
        const deliveries = mine.map(({ n, at, machine: sender, otlp }) => ({ n, at, machine: sender, otlp: JSON.parse(otlp) as OtlpTraces }));
        return answer(200, route.endsWith("deliveries") ? deliveries : toOtlp(repair(deliveries satisfies Delivery[], lineageOf(ledger, run))));
      }
      answer(404, { error: "no such route" });
    } catch (error) {
      const known = error instanceof LedgerError || error instanceof SyntaxError;
      if (!known) console.error(error);
      answer(known ? 400 : 500, { error: known ? (error as Error).message : "forkline failed; its log says why" });
    }
  });
}
