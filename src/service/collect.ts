// The collector over HTTP. It is on no worker, so nobody can say who a caller is: whoever has the token may do everything.
import { createHash, timingSafeEqual } from "node:crypto";
import type { Server } from "node:http";
import type { Collector, From } from "../core/collector.ts";
import type { Entry } from "../core/station.ts";
import { object, runName } from "../core/told.ts";
import { answering, bodyOf, hostAnswer } from "./http.ts";
import { checked } from "./token.ts";

export const journalPath = "/forkex/journal";
/** In bytes: one request of a worker. */
export const mostHandedOver = 24 * 1024 * 1024;
/** The same once it is unpacked. A machine's largest request, of 16 MiB, can become twice as long when it is written as JSON again. */
const mostUnpacked = 40 * 1024 * 1024;

const hashed = (text: string): Buffer => createHash("sha256").update(text).digest();

export function serveCollector(collector: Collector, { token, version }: { token: string; version?: string }): Server {
  const wanted = hashed(checked(token));
  /** The journals that called since this server was made. */
  const called = new Set<string>(), started = collector.now();
  return answering(async (asked) => {
    const { request, url, route } = asked;
    const [, given = ""] = /^Bearer (.+)$/i.exec(request.headers.authorization ?? "") ?? [];
    if (route !== "GET /healthz" && !timingSafeEqual(hashed(given), wanted)) return [401, { error: "the collector's token is missing or wrong" }];
    if (route === `POST ${journalPath}`) {
      const { journal, worker, entries, upto, last } = object(await bodyOf(request, mostHandedOver, mostUnpacked)) as Partial<From & { entries: Entry[]; upto: number; last: number }>;
      const taken = collector.take({ journal: journal!, worker: worker! }, entries!, upto, last);
      called.add(journal!);
      return [200, taken];
    }
    if (route === "GET /forkex/workers") return [200, { now: collector.now(), workers: collector.workers().map((one) => (called.has(one.journal) ? one : { ...one, started })) }];
    if (route === "GET /forkex/report") runName(url.searchParams.get("run"));
    return hostAnswer(collector, asked, version);
  });
}
