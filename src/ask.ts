// How the orchestrator's side asks the host service, and hands traces to a collector.
import type { OtlpTraces } from "./core/otlp.ts";

/** A 4xx: asked again, it would be refused again. */
export class Refusal extends Error {}

/** What was thrown, in words. It can be any value, also one that has no text. */
function words(thrown: unknown): string {
  try {
    return String(thrown);
  } catch {
    return "something that has no text";
  }
}

/** The beginning of an answer, for a message. The token goes before the text is cut: a part of one would not be found any more. */
export const excerpt = (text: string, token?: string): string => (token ? text.replaceAll(token, "[token]") : text).slice(0, 400);

/**
 * The text of a 200, the one status Forkex's service answers with, or of whatever else `accepts` takes. Anything else
 * is an Error that names the address and what went wrong. With more `attempts`, no answer or a 5xx is asked again: only
 * for what may arrive twice without harm.
 */
export async function ask(send: typeof fetch, url: string, init: RequestInit = {}, attempts = 1, accepts = ({ status }: Response): boolean => status === 200): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    let failure: Error, final = attempt >= attempts, said = "gave no answer";
    let Kind: new (message: string, options?: ErrorOptions) => Error = Error;
    try {
      const answer = await send(url, { ...init, signal: AbortSignal.timeout(30_000) });
      const accepted = accepts(answer);
      if (!accepted) {
        // Settled by the status alone: the body may still fail to arrive.
        said = `answered ${answer.status}`;
        final ||= answer.status < 500;
        if (answer.status >= 400 && answer.status < 500) Kind = Refusal;
      }
      const text = await answer.text();
      if (accepted) return text;
      failure = new Kind(`${url} ${said}: ${excerpt(text, /^Bearer (.+)$/i.exec(new Headers(init.headers).get("authorization") ?? "")?.[1])}`);
    } catch (error) {
      const cause = (error as { cause?: unknown } | null | undefined)?.cause;
      failure = new Kind(`${url} ${said}: ${words(error)}${cause ? ` (${words(cause)})` : ""}`, { cause: error });
    }
    if (final) throw failure;
    await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
  }
}

/** Sends traces to an OTLP/HTTP collector, given by its base address or by its traces route. A query stays as it is. */
export async function forward(send: typeof fetch, traces: OtlpTraces, url: string, headers: Record<string, string> = {}): Promise<void> {
  const at = url.indexOf("?"), query = at < 0 ? "" : url.slice(at);
  const base = (at < 0 ? url : url.slice(0, at)).replace(/\/+$/, "");
  await ask(send, (base.endsWith("/v1/traces") ? base : `${base}/v1/traces`) + query, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(traces) }, 1, ({ ok }) => ok);
}
