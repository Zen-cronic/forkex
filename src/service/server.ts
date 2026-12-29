// The host service: an OTLP/HTTP receiver and the operation ledger, on every worker.
// `whoIs` asks the worker which machine holds the caller's address, so a fork cannot pass for its source.
import { createServer, type IncomingMessage, type Server } from "node:http";
import { gunzipSync } from "node:zlib";
import { Ledger, LedgerError, TooMuch, type ClaimRequest, type Expected, type Forking, type PresentRequest, type SettleRequest } from "../core/ledger.ts";
import { undoneAnswers } from "../core/memory.ts";
import { markUndone, repair, toOtlp, type Lineage } from "../core/repair.ts";
import type { Delivery, OtlpTraces } from "../core/otlp.ts";

export interface Caller { id: string; labels?: Readonly<Record<string, string>> | undefined }
export type WhoIs = (address: string) => Promise<Caller | undefined>;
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

const refuse = (what: string): never => {
  throw new LedgerError(what);
};
const word = (value: unknown, name: string, longest = 512): string => (typeof value === "string" && value !== "" && value.length <= longest ? value : refuse(`${name} must be text of 1 to ${longest} characters`));
/** Shorter than other words, because the ledger makes epoch and operation ids out of it. */
const runName = (value: unknown): string => word(value, "run", 128);
const maybeWord = (value: unknown, name: string): string | null => (value === null ? null : word(value, name));
const whole = (value: unknown, name: string, least = 0): number => (Number.isSafeInteger(value) && (value as number) >= least ? (value as number) : refuse(`${name} must be a whole number of at least ${least}`));
const words = (value: unknown, name: string): string[] => (Array.isArray(value) && value.length <= 10_000 ? value.map((item) => word(item, name)) : refuse(`${name} must be a list`));
type Loose = Record<string, unknown>;
const object = (body: string): Loose => {
  const value: unknown = JSON.parse(body);
  return value !== null && typeof value === "object" ? (value as Loose) : refuse("the body must be an object");
};

function claimIn(body: string): ClaimRequest {
  const b = object(body);
  return { run: runName(b["run"]), epoch: maybeWord(b["epoch"], "epoch"), last: whole(b["last"], "last"), nonce: word(b["nonce"], "nonce"),
    name: word(b["name"], "name"), input: word(b["input"], "input"), missed: whole(b["missed"], "missed"), open: words(b["open"], "open") };
}
function presentIn(body: string): PresentRequest {
  const b = object(body), came = b["came"] as Loose | null | undefined;
  return { run: runName(b["run"]), epoch: maybeWord(b["epoch"], "epoch"), last: whole(b["last"], "last"), nonce: word(b["nonce"], "nonce"),
    missed: whole(b["missed"], "missed"), open: words(b["open"], "open"),
    came: came === null ? null : { epoch: word(came?.["epoch"], "came.epoch"), last: whole(came?.["last"], "came.last") } };
}
function settleIn(body: string): SettleRequest {
  const b = object(body);
  const outcome = b["outcome"] === "ok" || b["outcome"] === "error" ? b["outcome"] : refuse("outcome must be ok or error");
  return { run: runName(b["run"]), epoch: word(b["epoch"], "epoch"), seq: whole(b["seq"], "seq"), current: word(b["current"], "current"), last: whole(b["last"], "last"),
    nonce: word(b["nonce"], "nonce"), outcome, response: maybeWord(b["response"], "response") };
}
function expectedIn(body: string): Expected[] {
  const list: unknown = JSON.parse(body);
  if (!Array.isArray(list)) return refuse("send a list of { machine, from, at, replaces }");
  return (list as (Loose | null)[]).map((item) => {
    const machine = word(item?.["machine"], "machine");
    // Said outright, never assumed: a fork taken for a machine of its own would hide what it inherited.
    const from = maybeWord(item?.["from"], "from");
    const replaces = item?.["replaces"] === undefined ? undefined : word(item["replaces"], "replaces");
    if (from === null) return replaces === undefined ? { machine, from } : refuse("a machine that replaces another needs a from");
    return { machine, from, at: whole(item?.["at"], "at"), ...(replaces === undefined ? {} : { replaces }) };
  });
}
function forkingIn(body: string): Forking {
  const b = object(body);
  return { id: word(b["id"], "id"), source: word(b["source"], "source"), count: whole(b["count"], "count", 1) };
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
    const about = resource["resource"];
    if (about !== undefined && (about === null || typeof about !== "object")) refuse("resource must be an object");
    if ((about as Loose | undefined)?.["attributes"] !== undefined) list((about as Loose)["attributes"], "attributes");
    for (const scope of list(resource["scopeSpans"], "scopeSpans")) {
      for (const span of list(scope["spans"], "spans")) {
        for (const key of ["traceId", "spanId", "name"]) word(span[key], key);
        for (const key of ["startTimeUnixNano", "endTimeUnixNano"]) if (!/^\d{1,20}$/.test(String(span[key]))) refuse(`${key} must be a time`);
        for (const key of ["attributes", "links"]) if (span[key] !== undefined) list(span[key], key);
      }
    }
  }
}

class NotIts extends LedgerError {}
/** What a machine may say to the ledger, in the run `only` when it is labelled for one. Undefined for any other path. */
export function tell(ledger: Ledger, machine: string, path: string, body: string, only?: string): object | undefined {
  const its = <Request extends { run: string }>(request: Request): Request => {
    if (only !== undefined && request.run !== only) throw new NotIts(`${machine} is labelled for another run`);
    return request;
  };
  if (path === "/forktallie/claim") return ledger.claim(machine, its(claimIn(body)));
  if (path === "/forktallie/settle") return ledger.settle(machine, its(settleIn(body)));
  if (path === "/forktallie/present") return ledger.present(machine, its(presentIn(body)));
  return undefined;
}

export function serve(ledger: Ledger, { whoIs, isHost, version }: ServeOptions): Server {
  return createServer(async (request, response) => {
    const answer = (status: number, body: unknown): void => {
      const text = JSON.stringify(body);
      response.writeHead(status, { "content-type": "application/json" }).end(text);
    };
    try {
      const url = new URL(request.url ?? "/", "http://forktallie");
      const route = `${request.method} ${url.pathname}`;
      const address = (request.socket.remoteAddress ?? "").replace(/^::ffff:/, "");
      const machine = isHost(address) ? undefined : await whoIs(address);

      // Machines may only add evidence. Only the host itself may read it or say what to expect.
      if (machine !== undefined) {
        if (route === "POST /v1/traces") {
          if (!(request.headers["content-type"] ?? "").startsWith("application/json")) return answer(415, { error: "send OTLP as JSON (http/json)" });
          const body = await bodyOf(request);
          tracesIn(body);
          ledger.deliver(machine.id, body);
          return answer(200, {});
        }
        const told = request.method === "POST" ? tell(ledger, machine.id, url.pathname, await bodyOf(request), machine.labels?.["forktallie.run"]) : undefined;
        if (told) return answer(200, told);
        return answer(403, { error: "a machine may only send evidence" });
      }
      if (!isHost(address)) return answer(403, { error: `the worker knows no machine at ${address}` });

      const run = url.searchParams.get("run") ?? "";
      if (route === "GET /healthz") return answer(200, { ok: true, version: version ?? null, now: ledger.now() });
      if (route === "POST /forktallie/expect") {
        const forking = url.searchParams.get("forking");
        const machines = expectedIn(await bodyOf(request));
        ledger.expect(runName(run), machines, forking === null ? undefined : word(forking, "forking"));
        // As with an announcement: what was kept, so that no other 200 passes for it.
        return answer(200, { expected: machines.map(({ machine }) => machine) });
      }
      if (route === "POST /forktallie/forking") {
        const forking = forkingIn(await bodyOf(request));
        ledger.forking(runName(run), forking);
        // Its id, so that no other 200 passes for the ledger's word.
        return answer(200, { forking: forking.id });
      }
      if (route === "GET /forktallie/report") return answer(200, ledger.report(run));
      if (route === "GET /forktallie/deliveries" || route === "GET /forktallie/traces") {
        const named = url.searchParams.getAll("machine"), asked = named.length > 0 ? named : ledger.declared(run);
        if (asked.length === 0) return answer(400, { error: "name a run with declared machines, or the machines, as machine=ID" });
        const mine = ledger.deliveries(asked);
        const deliveries = mine.map(({ n, at, machine: sender, otlp }) => ({ n, at, machine: sender, otlp: JSON.parse(otlp) as OtlpTraces }));
        if (route.endsWith("deliveries")) return answer(200, deliveries);
        // Which calls were undone is a matter of the whole run, so only its whole trace says it.
        const undone = named.length > 0 ? new Set<string>() : undoneAnswers(ledger.report(run));
        return answer(200, toOtlp(markUndone(repair(deliveries satisfies Delivery[], ledger.sources(run) satisfies Lineage), undone)));
      }
      answer(404, { error: "no such route" });
    } catch (error) {
      const known = error instanceof LedgerError || error instanceof SyntaxError;
      if (!known) console.error(error);
      if (response.headersSent) response.destroy();
      else answer(error instanceof NotIts ? 403 : error instanceof TooMuch ? 413 : known ? 400 : 500, { error: known ? (error as Error).message : "forktallie failed; its log says why" });
    }
  });
}
