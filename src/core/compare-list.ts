// Sets the model provider's own list of stored calls beside a run's calls in the ledger, and names each that only one of
// them has. It asks nobody: the list comes as the text of a file, which has prompts and answers in it. So nothing of that
// text is in any message here, and neither is an error of the JSON parser, which quotes it.
import type { Operation, Problem, Report } from "./ledger.ts";

/** A record of the provider's list. `key` is what the agent sent as `metadata.forkex`, and null when it sent none. */
export interface Listed { id: string; key: string | null }
export type Kind = "same" | "twice" | "unreported" | "outside" | "unlisted" | "open";
/** `response` is the ID of an answer. `call` is the ledger's ID of the call, and null for one that it doesn't know. */
export interface Found { kind: Kind; response: string | null; call: string | null; machine: string | null }
/** `complete`: the last page of the list says that there are no more. `agrees`: no call is in one list only, and nothing says that either may lack some. */
export interface Compared { run: string; verdict: Report["verdict"]; calls: number; records: number; complete: boolean; agrees: boolean; found: Found[] }

/** An answer that the ledger has. `to` is the call that the request was for, and `call` the line it has in the report. */
interface Answer { response: string; to: string; call: string; machine: string }
const idOf = ({ epoch, seq }: Operation): string => `${epoch}#${seq}`;
/** How many characters of a claim's nonce end a call's key, after a hyphen. What is before them is the call's ID, whatever characters it has. */
const drawn = 16;

/** With `more` the report has problems that it doesn't list, and with `unheard` a worker may have more to tell. Calls may be missing in it either way. */
export const isSaid = (wanted: "more" | "unheard", { problems }: Report): boolean => problems.some(({ kind }) => kind === wanted);
/**
 * With these the report still has each call that the ledger was told of, as far as it says. With any other, which are `missed`, `gap`, `absent`
 * and `conflict`, it says that there were calls, answers or parts of the ledger that it does not have.
 */
const hasAll: ReadonlySet<string> = new Set(["unsettled", "uncertain", "silent", "unexpected", "undeclared", "forking", "unclosed", "restarted", "repeated", "unheard", "twice", "more"] satisfies Problem["kind"][]);
/** The calls that the report says there were and does not have, as "2 calls", or as "calls" when it doesn't say how many. */
export function unregistered({ problems }: Report): string | undefined {
  const said = problems.filter(({ kind }) => !hasAll.has(kind)).map(({ detail }) => /^(\d+) calls? of (.*) ran with the ledger out of reach$/s.exec(detail));
  if (said.length === 0) return undefined;
  // A machine says each time how many it had so far, and a copy counts those of its source again: only of one epoch is the number known.
  const count = new Set(said.map((one) => one?.[2])).size === 1 ? Math.max(...said.map((one) => Number(one?.[1]))) : NaN;
  return count > 0 ? `${count} ${count === 1 ? "call" : "calls"}` : "calls";
}

/** No ID may be in `records` twice. */
export function compareList(report: Report, records: readonly Listed[], complete: boolean): Compared {
  const calls = new Map(report.operations.map((operation) => [idOf(operation), operation]));
  const answers: Answer[] = [], toCall = new Map<string, Map<string, Answer>>(), byId = new Map<string, Answer>();
  const keep = (answer: Answer): void => {
    answers.push(answer);
    if (!byId.has(answer.response)) byId.set(answer.response, answer);
    for (const call of new Set([answer.to, answer.call])) {
      const its = toCall.get(call) ?? new Map<string, Answer>();
      if (!its.has(answer.response)) toCall.set(call, its.set(answer.response, answer));
    }
  };
  for (const operation of report.operations) if (operation.response !== null) keep({ response: operation.response, to: operation.from ?? idOf(operation), call: idOf(operation), machine: operation.machine });
  // Most of these are in the report as calls, or are the answer that the source got too.
  for (const { machine, origin, response } of report.carried ?? []) if (!toCall.get(origin)?.has(response)) keep({ response, to: origin, call: origin, machine });

  const listed = new Set<Answer>(), answered = new Set<string>(), unreported = new Set<string>();
  const found = records.map(({ id, key }): Found => {
    const named = key?.at(-drawn - 1) === "-" ? key.slice(0, -drawn - 1) : undefined, call = calls.get(named ?? "");
    const answer = key === null ? byId.get(id) : toCall.get(named ?? "")?.get(id);
    if (answer) {
      listed.add(answer);
      answered.add(answer.to);
      return { kind: "same", response: id, call: answer.to, machine: answer.machine };
    }
    if (!call) return { kind: "outside", response: id, call: null, machine: null };
    if (call.response === null) unreported.add(idOf(call));
    return { kind: call.response === null ? "unreported" : "twice", response: id, call: idOf(call), machine: call.machine };
  });
  if (complete) {
    // The list has these, and under another call or none, which is said of their records already.
    const misplaced = new Set(found.flatMap(({ kind, response }) => (kind === "same" ? [] : [response])));
    for (const answer of answers) if (!listed.has(answer) && !misplaced.has(answer.response)) found.push({ kind: "unlisted", response: answer.response, call: answer.call, machine: answer.machine });
    for (const operation of report.operations) {
      const call = idOf(operation), { outcome, response, machine } = operation;
      // One that failed may be missing in the list.
      if (response !== null || outcome === "error" || unreported.has(call)) continue;
      // What a copy got to it may be all that the provider answered, but only when its own machine heard of no answer.
      if (outcome === "ok" || !answered.has(call)) found.push({ kind: outcome === "ok" ? "unlisted" : "open", response: null, call, machine });
    }
  }
  return { run: report.run, verdict: report.verdict, calls: report.count, records: records.length, complete, agrees: complete && records.length > 0 && !isSaid("more", report) && !isSaid("unheard", report) && unregistered(report) === undefined && found.every(({ kind }) => kind === "same"), found };
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
/** The JSON objects that stand in the text one after the other. Each message names a page by its number. */
function pagesIn(text: string): Record<string, unknown>[] {
  const pages: Record<string, unknown>[] = [];
  let from = 0, depth = 0, isQuoted = false;
  for (let at = 0; at < text.length; at++) {
    const char = text[at];
    if (char === "\\" && isQuoted) at++;
    else if (char === "\"") isQuoted = !isQuoted;
    else if (isQuoted) continue;
    else if (char === "{") depth++;
    else if (char === "}" && --depth === 0) {
      try {
        pages.push(JSON.parse(text.slice(from, at + 1)) as Record<string, unknown>);
      } catch {
        throw new Error(`page ${pages.length + 1} is not one JSON object, as the provider's list is`);
      }
      from = at + 1;
    }
  }
  if (/\S/.test(text.slice(from))) throw new Error(pages.length === 0 ? "it has no whole JSON object, as the provider's list is" : `what follows page ${pages.length} is not another whole page`);
  if (pages.length === 0) throw new Error("it is empty");
  return pages;
}

/** The records of a list that was asked for by this run's name, each once. It throws for anything else. */
export function recordsIn(text: string, run: string): { records: Listed[]; complete: boolean } {
  const keys = new Map<string, string | null>();
  let complete = false;
  for (const [index, { data, has_more: more }] of pagesIn(text).entries()) {
    const page = `page ${index + 1}`;
    if (!Array.isArray(data) || typeof more !== "boolean") throw new Error(`${page} is not a page of the provider's list: it needs an array as data, and true or false as has_more`);
    for (const [at, record] of (data as unknown[]).entries()) {
      const wrong = (what: string): Error => new Error(`record ${at + 1} of ${page} ${what}`);
      if (!isObject(record) || typeof record["id"] !== "string" || record["id"] === "") throw wrong("has no ID");
      const { id } = record, metadata = record["metadata"] ?? {};
      if (!isObject(metadata)) throw wrong("has metadata that is no object");
      const key = metadata["forkex"] ?? null, its = metadata["run"] ?? run;
      if (typeof its !== "string" || (key !== null && typeof key !== "string")) throw wrong("has a key or a run's name that is no text");
      if (its !== run) throw wrong("is of another run");
      if (keys.has(id) && keys.get(id) !== key) throw wrong("has the ID of one before it, and not its key");
      keys.set(id, key);
    }
    complete = !more;
  }
  return { records: [...keys].map(([id, key]) => ({ id, key })), complete };
}
