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
export interface Told { /** How the connection fares, in our own words. */ log: (line: string) => void; /** The first stream stands. */ stands?: () => void; /** No use in trying again, so the caller has to stop the watch. */ over: (why: "refused" | "unreachable" | "inexact") => void }

/** A cluster that can also be asked about what was not heard. */
export interface Followed extends Cluster {
  /** The machine this point was taken of. */
  takenOf(point: string): Promise<string | undefined>;
  /**
   * Whether all that the cluster told from the first event to the last one was heard. Undefined when none was heard. The
   * events have to be followed meanwhile. Once it is judged no more are heard, for nobody would compare them: `end` is called then.
   */
  isWhole(end: () => void): Promise<boolean | undefined>;
}

const longestAnswer = 10_000, longestDelay = 2_000, mostQuestions = 100, mostKept = 50_000, longestStart = 10_000, betweenTries = 250;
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

/** An event without its time, which each control node sets for itself. */
const withoutTime = (event: Raw): string => JSON.stringify([String(event["at"]), event["what"], event[event["what"]]]);

/** Until its first stream stands, it gives up after `patience` ms. After that it never does. */
export function clusterOf(wire: Wire, { log, over, stands }: Told, patience = longestStart): Followed {
  const giveUpAt = performance.now() + patience;
  let openings = 0, lost = false, late = false, opening: AbortController | undefined, stood: (() => void) | undefined;
  const giveUp = (): void => {
    late = true;
    stood?.();
    opening?.abort();
    over("unreachable");
  };
  /** Runs until the first stream stands, so also while `watch` waits between two openings. */
  const limitStart = (signal: AbortSignal): void => {
    const timer = setTimeout(giveUp, Math.max(0, giveUpAt - performance.now())), clear = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", clear);
    };
    signal.addEventListener("abort", clear, { once: true });
    stood = clear;
  };
  /** The place of the first event, and so of the start. */
  let first: number | undefined;
  /** What `isWhole` compares with: the first event, and all that was heard. One more than `mostKept` says that there were too many. */
  let opened = "", isJudged = false;
  const heard = new Set<string>();
  return {
    async *events(after, signal): AsyncGenerator<Happened> {
      // Its own signal, because the package leaves a listener on the one it is given.
      const own = new AbortController(), end = (): void => own.abort();
      opening = own;
      if (signal.aborted || late) end();
      else {
        signal.addEventListener("abort", end, { once: true });
        if (!stood) limitStart(signal);
      }
      try {
        // Several events can share a place, and `after` leaves out all of them. So it asks from the place before.
        const last = after === null ? null : Number(after);
        const events = await wire.follow("Cluster", "Events", { follow: true, ...(last === null ? {} : { after: Math.max(0, last - 1) }) }, { signal: own.signal });
        if (openings === 0) {
          // The timer comes late when something else kept the process busy.
          if (!late && !signal.aborted && performance.now() >= giveUpAt) giveUp();
          if (late) throw new Error("Virtax's events began too late");
          stood?.();
          stands?.();
        }
        log(openings++ === 0 ? "following Virtax's events, machines made from now on are named" : "following Virtax's events again");
        lost = false;
        // Virtax does not say when its events no longer reach back: then what it has begins past the last place seen.
        let joined = openings === 1;
        const missed = (): void => log("some events may have been missed, and machines made in between cannot be named");
        // With no place to go on from it begins at now, and the next event may be long in coming.
        if (!joined && last === null) missed();
        for await (const event of events) {
          if (isJudged) return;
          const what: string = event["what"], its: Raw = event[what] ?? {}, at = String(event["at"]);
          // Each control node notes this one for itself, so it proves no place.
          if (what === "leader_elected") continue;
          const place = Number(at);
          // The package gives places as numbers. Past 2 ** 53 two of them can look the same, so nothing would be sure.
          if (!Number.isSafeInteger(place)) {
            over("inexact");
            return;
          }
          if (first === undefined) [first, opened] = [place, withoutTime(event)];
          if (place >= first && heard.size <= mostKept) heard.add(withoutTime(event));
          if (!joined) {
            joined = true;
            if (last === null || place > last) {
              if (last !== null) missed();
              yield { at, gap: true };
            }
          }
          // A control node that lags behind may repeat what was before the start.
          if (place < first) yield { at, other: what };
          else if (what === "point_captured") yield { at, captured: { point: its["point"], of: its["of"] } };
          else if (what === "machine_created") yield { at, created: its["machine"] };
          else yield { at, other: what };
        }
      } catch (error) {
        if (failureOf(error).class === "forbidden") over("refused");
        throw error;
      } finally {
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

    async takenOf(point): Promise<string | undefined> {
      const { id, of } = await wire.unary("Point", "Get", { point }, { signal: AbortSignal.timeout(longestAnswer) });
      return id === point ? of : undefined;
    },

    async isWhole(end): Promise<boolean | undefined> {
      const signal = AbortSignal.timeout(longestAnswer), answered = new Set<string>(), made = new Set<string>();
      try {
        if (first === undefined) return undefined;
        /** The last place that the answers reached, and all that they had there. The next answer has to have that too. */
        let reached = first, last = new Set([opened]);
        // While it answers more can happen, and be heard. So it is asked for the rest, until the answers have all that was heard.
        for (let asked = 0; asked < mostQuestions; asked++) {
          const these = new Set<string>(), before = last;
          last = new Set();
          for await (const event of wire.stream("Cluster", "Events", { after: Math.max(0, reached - 1), follow: false }, { signal })) {
            if (event["what"] === "leader_elected") continue;
            const one = withoutTime(event), place = Number(event["at"]);
            if (answered.size === 0 && one !== opened) return false;
            if (place > reached) [reached, last] = [place, new Set()];
            for (const all of [these, answered, last]) all.add(one);
            if (event["what"] === "machine_created") made.add(one);
          }
          // Given up, an answer ends as if that were all.
          if (signal.aborted || [...before].some((one) => !these.has(one))) return false;
          // A machine made only now is in the answer before the stream has told it.
          for (const until = performance.now() + longestDelay; [...made].some((one) => !heard.has(one)); await sleep(20)) if (performance.now() >= until) return false;
          if (heard.size > mostKept) return false;
          // A log that lacks something that was heard may lack a copy too.
          if ([...heard].every((one) => answered.has(one))) return true;
          await sleep(20);
        }
        return false;
      } catch {
        return false;
      } finally {
        isJudged = true;
        end();
      }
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
export async function connect(apiKey: string, told: Told, patience = longestStart): Promise<{ cluster: Followed; close: () => Promise<void> }> {
  const giveUpAt = performance.now() + patience, client = await connectBy(giveUpAt, apiKey);
  const { wire } = client as unknown as { wire?: Partial<Wire> };
  if (!wire?.unary || !wire.stream || !wire.follow) {
    await client.close();
    throw new Error("this version of the virtax package is not known");
  }
  return { cluster: clusterOf(wire as Wire, told, giveUpAt - performance.now()), close: () => client.close() };
}
