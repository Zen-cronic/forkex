// The cluster that `watch` follows, as Virtax's control API has it.
import { setTimeout as sleep } from "node:timers/promises";
import { connect as connectTo, type Client } from "virtax";
import type { Cluster, Happened, Seen } from "./watch.ts";

type Raw = Record<string, any>;
/** The calls below the package's own types, which leave out the point a machine starts from. */
interface Wire {
  unary(service: string, name: string, request: Raw, options?: { signal?: AbortSignal }): Promise<Raw>;
  stream(service: string, name: string, request: Raw, options?: { signal?: AbortSignal }): AsyncIterable<Raw>;
  /** As `stream`, and answers once the stream has begun. */
  follow(service: string, name: string, request: Raw, options?: { signal?: AbortSignal }): Promise<AsyncIterable<Raw>>;
}
export interface Told { /** How the connection fares, in our own words. */ log: (line: string) => void; /** No use in trying again. */ over: (why: "refused" | "unreachable") => void }

const longestAnswer = 10_000, longestStart = 10_000, betweenTries = 250;
const failureOf = (error: unknown): { class?: string; code?: string } => (error as { failure?: { class?: string; code?: string } } | null | undefined)?.failure ?? {};
/** Whether trying again may help: the name of the cluster could not be looked up, or nothing answered. */
const canPass = (error: unknown): boolean => failureOf(error).class === "unavailable" || (error as { syscall?: unknown } | null | undefined)?.syscall === "getaddrinfo";

/** Whether all that happened to this machine is that it was made, or changed in name. */
async function isUntouched(wire: Wire, machine: string): Promise<boolean> {
  const signal = AbortSignal.timeout(longestAnswer);
  let made = false;
  for await (const { what } of wire.stream("Cluster", "Events", { machine, after: 0, follow: false }, { signal })) {
    if (what === "machine_created") made = true;
    if (what === "machine_phase" || what === "machine_moved" || what === "machine_called_off") return false;
  }
  // Given up, the stream ends as if that were all.
  return made && !signal.aborted;
}

/** Until its first stream stands, it gives up after `patience` ms. After that it never does. */
export function clusterOf(wire: Wire, { log, over }: Told, patience = longestStart): Cluster {
  const giveUpAt = performance.now() + patience;
  let openings = 0, lost = false;
  /** The place of the first event, and so of the start. */
  let first: number | undefined;
  return {
    async *events(after, signal): AsyncGenerator<Happened> {
      // Its own signal, because the package leaves a listener on the one it is given.
      const own = new AbortController(), end = (): void => own.abort();
      if (signal.aborted) end();
      else signal.addEventListener("abort", end, { once: true });
      let late = false;
      const patient = openings === 0 ? setTimeout(() => { late = true; end(); }, Math.max(0, giveUpAt - performance.now())) : undefined;
      try {
        // Several events can share a place, and `after` leaves out all of them. So it asks from a place before, which for
        // one too large for an exact number has to be further back than the next number down.
        const last = after === null ? null : Number(after), exact = last === null || Number.isSafeInteger(last);
        const events = await wire.follow("Cluster", "Events", { follow: true, ...(last === null ? {} : { after: Math.max(0, last - (exact ? 1 : 4_096)) }) }, { signal: own.signal });
        clearTimeout(patient);
        log(openings++ === 0 ? "following Virtax's events, machines made from now on are named" : "following Virtax's events again");
        lost = false;
        // Virtax does not say when its events no longer reach back: then what it has begins past the last place seen.
        let joined = openings === 1;
        for await (const event of events) {
          const what: string = event["what"], its: Raw = event[what] ?? {}, at = String(event["at"]);
          // Each control node notes this one for itself, so it proves no place.
          if (what === "leader_elected") continue;
          first ??= Number(at);
          if (!joined) {
            joined = true;
            if (last === null || !exact || Number(at) > last) {
              log(exact ? "some events may have been missed, and machines made in between cannot be named" : "the places of Virtax's events are too large to tell whether some were missed, so machines made in between may not be named");
              yield { at, gap: true };
            }
          }
          if (what === "point_captured") yield { at, captured: { point: its["point"], of: its["of"] } };
          // Asked from further back, the events can reach to before the start. Two places can also be one inexact number.
          else if (what === "machine_created" && (exact ? Number(at) >= first : Number(at) > first)) yield { at, created: its["machine"] };
          else yield { at, other: what };
        }
      } catch (error) {
        if (failureOf(error).class === "forbidden") over("refused");
        else if (openings === 0 && !signal.aborted && (late || performance.now() >= giveUpAt)) over("unreachable");
        throw error;
      } finally {
        clearTimeout(patient);
        signal.removeEventListener("abort", end);
        if (!signal.aborted && !lost) {
          lost = true;
          log("no connection to Virtax's events, trying again");
        }
      }
    },

    async machine(id): Promise<Seen | undefined> {
      let machine: Raw;
      try {
        machine = await wire.unary("Machine", "Get", { machine: id }, { signal: AbortSignal.timeout(longestAnswer) });
      } catch (error) {
        if (failureOf(error).code === "no-such-machine") return undefined;
        throw error;
      }
      const stopped = machine["phase"] === "PHASE_STOPPED";
      if (machine["from"]) return { id: machine["id"], from: machine["from"], begun: !stopped };
      // A fork whose start was called off, or that ran and is started again, has no point either.
      const starting = stopped && machine["wanted"] === "PHASE_RUNNING" && !machine["called_off"];
      return { id: machine["id"], from: null, begun: !starting || !(await isUntouched(wire, id)) };
    },
  };
}

/** Gives a client before `giveUpAt`, or throws. What comes later is closed again. */
async function connectBy(giveUpAt: number, apiKey: string): Promise<Client> {
  for (;;) {
    let late = false, timer: NodeJS.Timeout | undefined;
    const connecting = connectTo({ apiKey });
    connecting.then((client) => (late ? client.close() : undefined)).catch(() => {});
    try {
      return await Promise.race([connecting, new Promise<never>((_, reject) => {
        timer = setTimeout(() => { late = true; reject(new Error("Virtax did not answer in time")); }, Math.max(0, giveUpAt - performance.now()));
      })]);
    } catch (error) {
      if (late || !canPass(error) || performance.now() + betweenTries >= giveUpAt) throw error;
    } finally {
      clearTimeout(timer);
    }
    await sleep(betweenTries);
  }
}

/**
 * Connects to the cluster at VIRTAX_API with this key, which goes nowhere else. All until the first stream stands, the
 * lookup of the address too, has to be done within `patience` ms.
 */
export async function connect(apiKey: string, told: Told, patience = longestStart): Promise<{ cluster: Cluster; close: () => Promise<void> }> {
  const giveUpAt = performance.now() + patience, client = await connectBy(giveUpAt, apiKey);
  const { wire } = client as unknown as { wire?: Partial<Wire> };
  if (!wire?.unary || !wire.stream || !wire.follow) {
    await client.close();
    throw new Error("this version of the virtax package is not known");
  }
  return { cluster: clusterOf(wire as Wire, told, giveUpAt - performance.now()), close: () => client.close() };
}
