// The host service: an OTLP/HTTP receiver and the operation ledger, on every worker.
// `whoIs` asks the worker which machine holds the caller's address, so a fork cannot pass for its source.
import type { Server } from "node:http";
import { Ledger } from "../core/ledger.ts";
import { isEvidence, runName, tell, tracesPath, word } from "../core/told.ts";
import { Gates, waitsHeader } from "./gate.ts";
import { answering, bodyOf, hostAnswer, keptWhole, TooLong, type Evidence } from "./http.ts";
export { tell };

const gatePath = "/forkex/gate";

export interface Caller { id: string; labels?: Readonly<Record<string, string>> | undefined }
export type WhoIs = (address: string) => Promise<Caller | undefined>;
export interface ServeOptions {
  whoIs: WhoIs;
  /** Whether an address is the worker's host. A caller that is neither a machine nor the host gets nothing. */
  isHost: (address: string) => boolean;
  version?: string;
  /** Why no gate may be closed here, when that is so. */
  noGates?: string | undefined;
}
/** Evidence that also takes what machines tell, as `tell` in told.ts does for a ledger. */
export interface Telling extends Evidence {
  tell(machine: string, path: string, body: string, only?: string): object | undefined;
  /** Notes that a request was too long to be read. `start` is the beginning of it. */
  overflowed?(machine: string, path: string, start: string, why: string, only?: string): void;
}

export function serve(kept: Ledger | Telling, { whoIs, isHost, version, noGates }: ServeOptions): Server {
  const gates = new Gates({ report: (run) => kept.report(run), never: noGates });
  const told: Telling["tell"] = kept instanceof Ledger ? (...all) => tell(kept, ...all) : (...all) => kept.tell(...all);
  return answering(async (asked) => {
    const { request, url, route } = asked;
    const address = (request.socket.remoteAddress ?? "").replace(/^::ffff:/, "");
    const machine = isHost(address) ? undefined : await whoIs(address);

    // Machines may only add evidence. Only the host itself may read it or say what to expect.
    if (machine !== undefined) {
      if (route === `POST ${tracesPath}` && !(request.headers["content-type"] ?? "").startsWith("application/json")) return [415, { error: "send OTLP as JSON (http/json)" }];
      const only = machine.labels?.["forkex.run"];
      const body = request.method === "POST" ? await bodyOf(request).catch((error: unknown) => {
        if (error instanceof TooLong && !(kept instanceof Ledger)) kept.overflowed?.(machine.id, url.pathname, error.start, error.message, only);
        throw error;
      }) : undefined;
      if (body !== undefined && isEvidence(url.pathname)) keptWhole(body);
      // Nothing is awaited from here to the ledger's answer, so a gate is closed before all of this or after it.
      const waits = request.headers[waitsHeader] === "1", wait = body === undefined ? undefined : gates.holds(machine.id, url.pathname, body, waits);
      if (wait) return [200, wait];
      const answer = body === undefined ? undefined : told(machine.id, url.pathname, body, only);
      if (answer) gates.heard(machine.id, url.pathname, body!, waits, answer);
      return answer ? [200, answer] : [403, { error: "a machine may only send evidence" }];
    }
    if (!isHost(address)) return [403, { error: `the worker knows no machine at ${address}` }];
    if (url.pathname === gatePath && ["POST", "GET", "DELETE"].includes(request.method!)) {
      const { searchParams } = url, run = runName(searchParams.get("run") ?? ""), by = searchParams.get("request");
      keptWhole(JSON.stringify([...searchParams]));
      if (request.method === "POST") return gates.close(run, keptWhole(await bodyOf(request)));
      const id = word(searchParams.get("id"), "id");
      return request.method === "GET" ? gates.look(run, id) : gates.open(run, id, by === null ? undefined : word(by, "request"));
    }
    return hostAnswer(kept, asked, version);
  });
}
