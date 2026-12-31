// What a worker's service and the collector have in common: how they answer, and what whoever forks the machines may ask.
import { isUtf8 } from "node:buffer";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import { Limited, LedgerError, TooMuch, type Expected, type Forking, type Report } from "../core/ledger.ts";
import { undoneAnswers } from "../core/memory.ts";
import type { Delivery, OtlpTraces } from "../core/otlp.ts";
import { markUndone, repair, toOtlp, type Lineage } from "../core/repair.ts";
import { Full } from "../core/station.ts";
import { expectedIn, forkingIn, isKeptWhole, mostTold, NotIts, refuse, runName, unkept, word } from "../core/told.ts";
import { cleanStack } from "../lineage/clean-text.ts";

/** Where the evidence of runs is read. */
export interface Evidence {
  now(): number;
  expect(run: string, machines: readonly Expected[], forking?: string): void;
  forking(run: string, forking: Forking): void;
  report(run: string): Report;
  /** The machines the run was said to have. */
  declared(run: string): string[];
  deliveries(machines: readonly string[]): { n: number; at: string; machine: string; otlp: string }[];
  /** Which machine each was forked from. */
  sources(run: string): Map<string, string>;
}
export type Answer = readonly [status: number, body: unknown];
export interface Asked { request: IncomingMessage; url: URL; /** Such as "GET /healthz". */ route: string }

/** A body that was not read whole. `start` is what there is of it. */
export class TooLong extends Limited {
  readonly start: string;
  constructor(most: number, start: string) {
    super(`the request is larger than ${most / 2 ** 20} MiB`);
    this.start = start;
  }
}
const inflated = promisify(gunzip);
/** `unpacked` is the most that a compressed body may hold. */
export async function bodyOf(request: IncomingMessage, most = mostTold, unpacked = most): Promise<string> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of request as AsyncIterable<Buffer>) {
    parts.push(part);
    if ((size += part.length) > most) throw new TooLong(most, request.headers["content-encoding"] === "gzip" ? "" : Buffer.concat(parts).toString("utf8"));
  }
  let bytes = Buffer.concat(parts);
  if (request.headers["content-encoding"] === "gzip") bytes = await inflated(bytes, { maxOutputLength: unpacked }).catch((error: { code?: string }) => { throw error.code === "ERR_BUFFER_TOO_LARGE" ? new TooLong(unpacked, "") : new LedgerError("the body cannot be unpacked"); });
  return isUtf8(bytes) ? bytes.toString("utf8") : refuse("the body is not UTF-8");
}

/** For what names or counts something: two texts that are not kept as they are could be one here. */
export const keptWhole = (body: string): string => (isKeptWhole(body) ? body : refuse(`the request is not taken: ${unkept}`));

export function answering(handle: (asked: Asked) => Promise<Answer>): Server {
  return createServer(async (request, response) => {
    const answer = (status: number, body: unknown): void => {
      const text = JSON.stringify(body);
      response.writeHead(status, { "content-type": "application/json" }).end(text);
    };
    try {
      const url = new URL(request.url ?? "/", "http://forkex");
      answer(...await handle({ request, url, route: `${request.method} ${url.pathname}` }));
    } catch (error) {
      const known = error instanceof LedgerError || error instanceof SyntaxError;
      if (!known) console.error(`forkex failed: ${cleanStack(error)}`);
      if (response.headersSent) response.destroy();
      else answer(error instanceof NotIts ? 403 : error instanceof TooMuch ? 413 : error instanceof Full ? 507 : known ? 400 : 500, { error: known ? (error as Error).message : "forkex failed; its log says why" });
    }
  });
}

/** What whoever forks the machines may ask, and nobody else. */
export async function hostAnswer(kept: Evidence, { request, url, route }: Asked, version?: string): Promise<Answer> {
  const run = url.searchParams.get("run") ?? "";
  keptWhole(JSON.stringify([...url.searchParams]));
  if (route === "GET /healthz") return [200, { ok: true, version: version ?? null, now: kept.now() }];
  if (route === "POST /forkex/expect") {
    const forking = url.searchParams.get("forking");
    const machines = expectedIn(keptWhole(await bodyOf(request)));
    kept.expect(runName(run), machines, forking === null ? undefined : word(forking, "forking"));
    // As with an announcement: what was kept, so that no other 200 passes for it.
    return [200, { expected: machines.map(({ machine }) => machine) }];
  }
  if (route === "POST /forkex/forking") {
    const forking = forkingIn(keptWhole(await bodyOf(request)));
    kept.forking(runName(run), forking);
    // Its id, so that no other 200 passes for the ledger's word.
    return [200, { forking: forking.id }];
  }
  if (route === "GET /forkex/report") return [200, kept.report(run)];
  if (route === "GET /forkex/deliveries" || route === "GET /forkex/traces") {
    const named = url.searchParams.getAll("machine"), asked = named.length > 0 ? named : kept.declared(run);
    if (asked.length === 0) return [400, { error: "name a run with declared machines, or the machines, as machine=ID" }];
    const deliveries = kept.deliveries(asked).map(({ n, at, machine, otlp }) => ({ n, at, machine, otlp: JSON.parse(otlp) as OtlpTraces }));
    if (route.endsWith("deliveries")) return [200, deliveries];
    // Which calls were undone is a matter of the whole run, so only its whole trace says it.
    const undone = named.length > 0 ? new Set<string>() : undoneAnswers(kept.report(run));
    return [200, toOtlp(markUndone(repair(deliveries satisfies Delivery[], kept.sources(run) satisfies Lineage), undone))];
  }
  return [404, { error: "no such route" }];
}
