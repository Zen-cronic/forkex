// What machines and the host tell a ledger, read from JSON. Nothing of a body is believed before it was read here.
import { LedgerError, type ClaimRequest, type Expected, type Forking, type Ledger, type PresentRequest, type Sent, type SettleRequest } from "./ledger.ts";

/** Journals that one client may name. One more than a run may have, so that a run that has more shows it. */
export const mostSeen = 257;
export const tracesPath = "/v1/traces";
/** In bytes: one request of a machine. */
export const mostTold = 16 * 1024 * 1024;
/** What a machine may tell. */
export type Told = "/forkex/claim" | "/forkex/settle" | "/forkex/present" | typeof tracesPath;

export const refuse = (what: string): never => {
  throw new LedgerError(what);
};
export const word = (value: unknown, name: string, longest = 512): string => (typeof value === "string" && value !== "" && value.length <= longest ? value : refuse(`${name} must be text of 1 to ${longest} characters`));
/** Shorter than other words, because the ledger makes epoch and operation ids out of it. */
export const runName = (value: unknown): string => word(value, "run", 128);
const maybeWord = (value: unknown, name: string): string | null => (value === null ? null : word(value, name));
export const whole = (value: unknown, name: string, least = 0): number => (Number.isSafeInteger(value) && (value as number) >= least ? (value as number) : refuse(`${name} must be a whole number of at least ${least}`));
const words = (value: unknown, name: string): string[] => (Array.isArray(value) && value.length <= 10_000 ? value.map((item) => word(item, name)) : refuse(`${name} must be a list`));
export type Loose = Record<string, unknown>;
export const object = (body: string): Loose => {
  const value: unknown = JSON.parse(body);
  return value !== null && typeof value === "object" ? (value as Loose) : refuse("the body must be an object");
};

/** A value under each of at most `most` names. */
const named = <Value>(value: unknown, name: string, most: number, read: (value: unknown, name: string) => Value): Record<string, Value> => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return refuse(`${name} must be an object`);
  const all = Object.entries(value);
  if (all.length > most) refuse(`${name} may have ${most} names`);
  return Object.fromEntries(all.map(([key, one]) => [word(key, name), read(one, `each of ${name}`)]));
};
/** Said by a client since a run may have several workers. One from before says none of it. */
const sentIn = (b: Loose): Sent => ({
  ...(b["seen"] === undefined ? {} : { seen: named(b["seen"], "seen", mostSeen, whole) }),
  ...(b["attempt"] === undefined ? {} : { attempt: whole(b["attempt"], "attempt", 1) }),
  ...(b["first"] === undefined ? {} : { first: word(b["first"], "first") }),
  ...(b["closes"] === undefined ? {} : { closes: whole(b["closes"], "closes") }),
});

export function claimIn(body: string): ClaimRequest {
  const b = object(body);
  return { ...sentIn(b), ...(b["taken"] === undefined ? {} : { taken: whole(b["taken"], "taken", 1) }), ...(b["had"] === undefined ? {} : { had: whole(b["had"], "had") }),
    run: runName(b["run"]), epoch: maybeWord(b["epoch"], "epoch"), last: whole(b["last"], "last"), nonce: word(b["nonce"], "nonce"),
    name: word(b["name"], "name"), input: word(b["input"], "input"), missed: whole(b["missed"], "missed"), open: words(b["open"], "open") };
}
export function presentIn(body: string): PresentRequest {
  const b = object(body), came = b["came"] as Loose | null | undefined;
  return { ...sentIn(b), ...(b["granted"] === undefined ? {} : { granted: named(b["granted"], "granted", 10_000, whole) }),
    ...(b["unanswered"] === undefined ? {} : { unanswered: words(b["unanswered"], "unanswered") }),
    ...(b["settling"] === undefined ? {} : { settling: named(b["settling"], "settling", 10_000, word) }),
    run: runName(b["run"]), epoch: maybeWord(b["epoch"], "epoch"), last: whole(b["last"], "last"), nonce: word(b["nonce"], "nonce"),
    missed: whole(b["missed"], "missed"), open: words(b["open"], "open"),
    came: came === null ? null : { epoch: word(came?.["epoch"], "came.epoch"), last: whole(came?.["last"], "came.last") } };
}
export function settleIn(body: string): SettleRequest {
  const b = object(body);
  const outcome = b["outcome"] === "ok" || b["outcome"] === "error" ? b["outcome"] : refuse("outcome must be ok or error");
  return { ...sentIn(b), ...(b["claim"] === undefined ? {} : { claim: word(b["claim"], "claim") }), run: runName(b["run"]), epoch: word(b["epoch"], "epoch"), seq: whole(b["seq"], "seq"), current: word(b["current"], "current"), last: whole(b["last"], "last"),
    nonce: word(b["nonce"], "nonce"), outcome, response: maybeWord(b["response"], "response") };
}
export function expectedIn(body: string): Expected[] {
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
export function forkingIn(body: string): Forking {
  const b = object(body);
  return { id: word(b["id"], "id"), source: word(b["source"], "source"), count: whole(b["count"], "count", 1) };
}
/** Refuses what could not be read back: a delivery is stored for good, so a bad one would spoil every later read. */
export function tracesIn(body: string): void {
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
        for (const key of ["traceId", "spanId"]) word(span[key], key);
        // No id, and as long as the instrumentation makes it.
        word(span["name"], "name", Infinity);
        for (const key of ["startTimeUnixNano", "endTimeUnixNano"]) if (!/^\d{1,20}$/.test(String(span[key]))) refuse(`${key} must be a time`);
        for (const key of ["attributes", "links"]) if (span[key] !== undefined) list(span[key], key);
      }
    }
  }
}

export class NotIts extends LedgerError {}
/** What a machine may say to the ledger, in the run `only` when it is labelled for one. Undefined for any other path. */
export function tell(ledger: Ledger, machine: string, path: string, body: string, only?: string): object | undefined {
  const its = <Request extends { run: string }>(request: Request): Request => {
    if (only !== undefined && request.run !== only) throw new NotIts(`${machine} is labelled for another run`);
    return request;
  };
  if (path === "/forkex/claim") return ledger.claim(machine, its(claimIn(body)));
  if (path === "/forkex/settle") return ledger.settle(machine, its(settleIn(body)));
  if (path === "/forkex/present") return ledger.present(machine, its(presentIn(body)));
  if (path !== tracesPath) return undefined;
  tracesIn(body);
  ledger.deliver(machine, body);
  return {};
}
