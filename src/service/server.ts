// The host service: an OTLP/HTTP receiver and the operation ledger, on every worker.
// `whoIs` asks the worker which machine holds the caller's address, so a fork cannot pass for its source.
import { createServer, type IncomingMessage, type Server } from "node:http";
import { gunzipSync } from "node:zlib";
import { Ledger, LedgerError, type ClaimRequest, type PresentRequest, type SettleRequest } from "../core/ledger.ts";
import { repair, toOtlp, type Lineage } from "../core/repair.ts";
import type { Delivery, OtlpTraces } from "../core/otlp.ts";

export type WhoIs = (address: string) => Promise<string | undefined>;
export interface ServeOptions {
  whoIs: WhoIs;
  /** Whether an address is the worker's host. A caller that is neither a machine nor the host gets nothing. */
  isHost: (address: string) => boolean;
  version?: string;
}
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

const refuse = (what: string): never => {
  throw new LedgerError(what);
};
const word = (value: unknown, name: string): string => (typeof value === "string" && value !== "" && value.length <= 512 ? value : refuse(`${name} must be text of 1 to 512 characters`));
const maybeWord = (value: unknown, name: string): string | null => (value === null ? null : word(value, name));
const whole = (value: unknown, name: string): number => (Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : refuse(`${name} must be a whole number`));
const words = (value: unknown, name: string): string[] => (Array.isArray(value) && value.length <= 10_000 ? value.map((item) => word(item, name)) : refuse(`${name} must be a list`));
type Loose = Record<string, unknown>;
const object = (body: string): Loose => {
  const value: unknown = JSON.parse(body);
  return value !== null && typeof value === "object" ? (value as Loose) : refuse("the body must be an object");
};

function claimIn(body: string): ClaimRequest {
  const b = object(body);
  return { run: word(b["run"], "run"), epoch: maybeWord(b["epoch"], "epoch"), last: whole(b["last"], "last"), nonce: word(b["nonce"], "nonce"),
    name: word(b["name"], "name"), input: word(b["input"], "input"), missed: whole(b["missed"], "missed"), open: words(b["open"], "open") };
}
function presentIn(body: string): PresentRequest {
  const b = object(body);
  return { run: word(b["run"], "run"), epoch: maybeWord(b["epoch"], "epoch"), last: whole(b["last"], "last"), nonce: word(b["nonce"], "nonce"),
    missed: whole(b["missed"], "missed"), open: words(b["open"], "open") };
}
function settleIn(body: string): SettleRequest {
  const b = object(body);
  const outcome = b["outcome"] === "ok" || b["outcome"] === "error" ? b["outcome"] : refuse("outcome must be ok or error");
  return { run: word(b["run"], "run"), epoch: word(b["epoch"], "epoch"), seq: whole(b["seq"], "seq"), current: word(b["current"], "current"), last: whole(b["last"], "last"),
    nonce: word(b["nonce"], "nonce"), outcome, response: maybeWord(b["response"], "response") };
}
/** Refuses what could not be read back: a delivery is stored for good, so a bad one would spoil every later read. */
function tracesIn(body: string): void {
  let depth = 0, quoted = false;
  for (let at = 0; at < body.length; at++) {
    const c = body[at];
    if (quoted) {
      if (c === "\\") at++;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === "{" || c === "[") {
      if (++depth > 64) refuse("the traces are nested too deep");
    } else if (c === "}" || c === "]") depth--;
  }
  const list = (value: unknown, name: string): Loose[] =>
    Array.isArray(value) && value.every((item) => item !== null && typeof item === "object") ? (value as Loose[]) : refuse(`${name} must be a list of objects`);
  for (const resource of list(object(body)["resourceSpans"], "resourceSpans")) {
    for (const scope of list(resource["scopeSpans"], "scopeSpans")) {
      for (const span of list(scope["spans"], "spans")) {
        for (const key of ["traceId", "spanId", "name"]) word(span[key], key);
        for (const key of ["startTimeUnixNano", "endTimeUnixNano"]) if (!/^\d{1,20}$/.test(String(span[key]))) refuse(`${key} must be a time`);
        for (const key of ["attributes", "links"]) if (span[key] !== undefined) list(span[key], key);
      }
    }
  }
}

export function serve(ledger: Ledger, { whoIs, isHost, version }: ServeOptions): Server {
  return createServer(async (request, response) => {
    const answer = (status: number, body: unknown): void => {
      const text = JSON.stringify(body);
      response.writeHead(status, { "content-type": "application/json" }).end(text);
    };
    try {
      const url = new URL(request.url ?? "/", "http://forkline");
      const route = `${request.method} ${url.pathname}`;
      const address = (request.socket.remoteAddress ?? "").replace(/^::ffff:/, "");
      const machine = isHost(address) ? undefined : await whoIs(address);

      // Machines may only add evidence. Only the host itself may read it or say what to expect.
      if (machine !== undefined) {
        if (route === "POST /v1/traces") {
          if (!(request.headers["content-type"] ?? "").startsWith("application/json")) return answer(415, { error: "send OTLP as JSON (http/json)" });
          const body = await bodyOf(request);
          tracesIn(body);
          ledger.deliver(machine, body);
          return answer(200, {});
        }
        if (route === "POST /forkline/claim") return answer(200, ledger.claim(machine, claimIn(await bodyOf(request))));
        if (route === "POST /forkline/settle") return answer(200, ledger.settle(machine, settleIn(await bodyOf(request))));
        if (route === "POST /forkline/present") return answer(200, ledger.present(machine, presentIn(await bodyOf(request))));
        return answer(403, { error: "a machine may only send evidence" });
      }
      if (!isHost(address)) return answer(403, { error: `the worker knows no machine at ${address}` });

      const run = url.searchParams.get("run") ?? "";
      if (route === "GET /healthz") return answer(200, { ok: true, version: version ?? null });
      if (route === "POST /forkline/expect") {
        ledger.expect(run, words(JSON.parse(await bodyOf(request)), "machines"));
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
      if (response.headersSent) response.destroy();
      else answer(known ? 400 : 500, { error: known ? (error as Error).message : "forkline failed; its log says why" });
    }
  });
}
