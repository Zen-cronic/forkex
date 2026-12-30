// The cluster that `watch` follows, as Virtax's control API has it.
import { connect as connectTo } from "virtax";
import type { Cluster, Happened, Seen } from "./watch.ts";

type Raw = Record<string, any>;
/** The calls below the package's own types, which leave out the point a machine starts from. */
interface Wire {
  unary(service: string, name: string, request: Raw, options?: { signal?: AbortSignal }): Promise<Raw>;
  stream(service: string, name: string, request: Raw, options?: { signal?: AbortSignal }): AsyncIterable<Raw>;
  /** As `stream`, and answers once the stream has begun. */
  follow(service: string, name: string, request: Raw, options?: { signal?: AbortSignal }): Promise<AsyncIterable<Raw>>;
}
export interface Told { /** How the connection fares, in our own words. */ log: (line: string) => void; /** The key does not do. */ refused: () => void }

const longestAnswer = 10_000;
const failureOf = (error: unknown): { class?: string; code?: string } => (error as { failure?: { class?: string; code?: string } } | null | undefined)?.failure ?? {};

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

export function clusterOf(wire: Wire, { log, refused }: Told): Cluster {
  let openings = 0, lost = false, looking: Promise<unknown> = Promise.resolve();
  return {
    async *events(after, signal): AsyncGenerator<Happened> {
      try {
        // Several events can share a place, and `after` leaves out all of them. So it asks from the place before.
        const last = after === null ? null : Number(after);
        const events = await wire.follow("Cluster", "Events", { follow: true, ...(last === null ? {} : { after: Math.max(0, last - 1) }) }, { signal });
        log(openings++ === 0 ? "following Virtax's events, machines made from now on are named" : "following Virtax's events again");
        lost = false;
        // Virtax does not say when its events no longer reach back: then what it has begins past the last place seen.
        let joined = openings === 1;
        for await (const event of events) {
          const what: string = event["what"], its: Raw = event[what] ?? {}, at = String(event["at"]);
          // Each control node notes this one for itself, so it proves no place.
          if (what === "leader_elected") continue;
          if (!joined) {
            joined = true;
            if (last === null || Number(at) > last) {
              log("some events were missed, so machines made in between cannot be named");
              yield { at, gap: true };
            }
          }
          if (what === "point_captured") yield { at, captured: { point: its["point"], of: its["of"] } };
          else if (what === "machine_created") yield { at, created: its["machine"] };
          else yield { at, other: what };
        }
      } catch (error) {
        if (failureOf(error).class === "forbidden") refused();
        throw error;
      } finally {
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
      if (machine["from"]) {
        // The machine it came from may still be looked into below, and reads better ahead of its fork.
        await looking;
        return { id: machine["id"], from: machine["from"], begun: !stopped };
      }
      // A fork whose start was called off, or that ran and is started again, has no point either.
      const starting = stopped && machine["wanted"] === "PHASE_RUNNING" && !machine["called_off"];
      if (!starting) return { id: machine["id"], from: null, begun: true };
      const untouched = isUntouched(wire, id);
      looking = Promise.allSettled([looking, untouched]).then(() => {});
      return { id: machine["id"], from: null, begun: !(await untouched) };
    },
  };
}

/** Connects to the cluster at VIRTAX_API with this key, which goes nowhere else. */
export async function connect(apiKey: string, told: Told): Promise<{ cluster: Cluster; close: () => Promise<void> }> {
  const client = await connectTo({ apiKey });
  const { wire } = client as unknown as { wire?: Partial<Wire> };
  if (!wire?.unary || !wire.stream || !wire.follow) {
    await client.close();
    throw new Error("this version of the virtax package is not known");
  }
  return { cluster: clusterOf(wire as Wire, told), close: () => client.close() };
}
