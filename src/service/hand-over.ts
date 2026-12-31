// Hands a worker's journal over to the collector, beside the answers to machines and never in their way.
import { gzipSync } from "node:zlib";
import type { Station } from "../core/station.ts";
import { excerpt, without } from "../lineage/clean-text.ts";
import { journalPath, mostHandedOver } from "./collect.ts";
import { bearer } from "./token.ts";

export interface HandingOver {
  url: string; token: string;
  send?: typeof fetch;
  wait?: (ms: number) => Promise<void>;
  /** Ends it. */
  signal?: AbortSignal;
}
/** What goes into one request, unless a single entry is larger. */
const mostBytes = 8 * 1024 * 1024, mostEntries = 1_000;
/** How often the journal is looked at, and after how long the collector hears that there is nothing new, in ms. */
const look = 200, silence = 1_600;
/** The pause after a failure, in ms. */
const pauseAfter = (failures: number): number => Math.min(125 * 2 ** failures, 5_000);

/** What comes after `through`, as JSON, and up to when that is all, by the worker's clock. */
function next(station: Station, through: number): { entries: string[]; last: number; upto?: number } {
  const entries: string[] = [];
  let last = through, bytes = 0;
  while (entries.length < mostEntries) {
    const [entry] = station.entries(last, 1);
    // Nothing is awaited between the look at the journal and the one at the clock, so no answer comes between them.
    if (!entry) return { entries, last, upto: station.now() };
    const text = JSON.stringify(entry);
    if (entries.length > 0 && bytes + Buffer.byteLength(text) > mostBytes) break;
    entries.push(text);
    bytes += Buffer.byteLength(text);
    last = entry.n;
  }
  return { entries, last };
}

/** Goes on until `signal` ends it. Whatever fails is tried again, and what was not acknowledged is sent again. */
export async function handOver(station: Station, { url, token, send = fetch, wait = (ms) => new Promise((resolve) => void setTimeout(resolve, ms).unref()), signal }: HandingOver): Promise<void> {
  const headers = { ...bearer(token), "content-type": "application/json" }, to = new URL(`${url.replace(/\/+$/, "")}${journalPath}`);
  if (to.username || to.password) throw new Error("the collector's address must have no user and no password in it");
  // One listener for all pauses and requests: whatever each of them left on the signal would stay as long as the service runs.
  let stop = (): void => {};
  signal?.addEventListener("abort", () => stop(), { once: true });
  const pause = (ms: number): Promise<void> => new Promise((resolve, reject) => {
    stop = resolve;
    if (signal?.aborted) resolve();
    else wait(ms).then(resolve, reject);
  });
  const origin = `"journal":${JSON.stringify(station.journal)},"worker":${JSON.stringify(station.worker)}`;

  /** Up to where the collector has everything. */
  const post = async (entries: readonly string[], said: { upto?: number; last?: number }): Promise<number> => {
    const text = `{${origin},"entries":[${entries.join(",")}]${Object.entries(said).map(([name, value]) => `,"${name}":${value}`).join("")}}`;
    // Only for a single entry of a time when this service had no collector, and took what is now refused.
    const packed = Buffer.byteLength(text) > mostHandedOver;
    const ends = new AbortController(), late = setTimeout(() => ends.abort(new Error("it did not answer within 60 s")), 60_000).unref();
    stop = () => ends.abort(signal?.reason);
    if (signal?.aborted) stop();
    let answer: Response, body: string;
    try {
      answer = await send(to.href, {
        method: "POST", redirect: "error", headers: packed ? { ...headers, "content-encoding": "gzip" } : headers, body: packed ? gzipSync(text) : text, signal: ends.signal,
      });
      body = await answer.text();
    } finally {
      clearTimeout(late);
    }
    if (answer.status !== 200) throw new Error(`it answered ${answer.status}: ${excerpt(body, token)}`);
    let through: unknown;
    try {
      through = (JSON.parse(body) as { through?: unknown } | null)?.through;
    } catch {
      // The parser's own error has a part of the text in it, and that can be a part of the token.
      throw new Error(`it did not answer in JSON: ${excerpt(body, token)}`);
    }
    if (!Number.isSafeInteger(through) || (through as number) < 0) throw new Error("it did not say what it has");
    return through as number;
  };

  // Unknown until the collector has said it: it may have been replaced, and this service may have been started again.
  let through: number | undefined, idle = 0, failures = 0;
  while (!signal?.aborted) {
    try {
      const { entries, last, upto } = through === undefined ? { entries: [], last: 0, upto: 0 } : next(station, through);
      if (through !== undefined && entries.length === 0 && idle < silence) {
        await pause(look);
        idle += look;
        continue;
      }
      const has = await post(entries, upto === undefined ? {} : { upto, last });
      if (has > last && station.entries(has - 1, 1).length === 0) throw new Error(`it has ${has} entries of the journal ${station.journal.slice(0, 8)}, which are more than this service has: its file was replaced by an older one`);
      const sent = through === undefined ? 0 : through + entries.length;
      through = has;
      idle = 0;
      if (has < sent) throw new Error(`it has ${has} of the ${sent} entries it was sent`);
      if (failures > 0) console.error(`forkex hands over to ${to.origin} again`);
      failures = 0;
    } catch (error) {
      if (signal?.aborted) return;
      const { message, cause } = error as Error;
      if (failures++ === 0) console.error(`forkex cannot hand over to ${to.origin}, and tries again: ${without(`${message}${cause ? ` (${String(cause)})` : ""}`, new Map([[token, "[token]"]]))}`);
      await pause(pauseAfter(failures));
    }
  }
}
