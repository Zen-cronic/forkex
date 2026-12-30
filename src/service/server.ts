// The host service: an OTLP/HTTP receiver and the operation ledger, on every worker.
// `whoIs` asks the worker which machine holds the caller's address, so a fork cannot pass for its source.
import type { Server } from "node:http";
import { Ledger } from "../core/ledger.ts";
import { tell, tracesPath } from "../core/told.ts";
import { answering, bodyOf, hostAnswer, type Evidence } from "./http.ts";
export { tell };

export interface Caller { id: string; labels?: Readonly<Record<string, string>> | undefined }
export type WhoIs = (address: string) => Promise<Caller | undefined>;
export interface ServeOptions {
  whoIs: WhoIs;
  /** Whether an address is the worker's host. A caller that is neither a machine nor the host gets nothing. */
  isHost: (address: string) => boolean;
  version?: string;
}
/** Evidence that also takes what machines tell, as `tell` in told.ts does for a ledger. */
export interface Telling extends Evidence {
  tell(machine: string, path: string, body: string, only?: string): object | undefined;
}

export function serve(kept: Ledger | Telling, { whoIs, isHost, version }: ServeOptions): Server {
  const told: Telling["tell"] = kept instanceof Ledger ? (...all) => tell(kept, ...all) : (...all) => kept.tell(...all);
  return answering(async (asked) => {
    const { request, url, route } = asked;
    const address = (request.socket.remoteAddress ?? "").replace(/^::ffff:/, "");
    const machine = isHost(address) ? undefined : await whoIs(address);

    // Machines may only add evidence. Only the host itself may read it or say what to expect.
    if (machine !== undefined) {
      if (route === `POST ${tracesPath}` && !(request.headers["content-type"] ?? "").startsWith("application/json")) return [415, { error: "send OTLP as JSON (http/json)" }];
      const answer = request.method === "POST" ? told(machine.id, url.pathname, await bodyOf(request), machine.labels?.["forkex.run"]) : undefined;
      return answer ? [200, answer] : [403, { error: "a machine may only send evidence" }];
    }
    if (!isHost(address)) return [403, { error: `the worker knows no machine at ${address}` }];
    return hostAnswer(kept, asked, version);
  });
}
