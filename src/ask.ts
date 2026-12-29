// How the orchestrator's side asks the host service, and hands traces to a collector.
import type { OtlpTraces } from "./core/otlp.ts";

/**
 * The text of a 2xx answer. Anything else is an Error that names the address and what went wrong. With more `attempts`,
 * no answer or a 5xx is asked again: only for what may arrive twice without harm.
 */
export async function ask(send: typeof fetch, url: string, init: RequestInit = {}, attempts = 1): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    let failure: Error, final = attempt >= attempts;
    try {
      const answer = await send(url, { ...init, signal: AbortSignal.timeout(30_000) });
      const text = await answer.text();
      if (answer.ok) return text;
      failure = new Error(`${url} answered ${answer.status}: ${text.slice(0, 400)}`);
      final ||= answer.status < 500;
    } catch (error) {
      const { cause } = error as { cause?: unknown };
      failure = new Error(`${url} gave no answer: ${String(error)}${cause ? ` (${String(cause)})` : ""}`, { cause: error });
    }
    if (final) throw failure;
    await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
  }
}

/** Sends traces to an OTLP/HTTP collector, given by its base address or by its traces route. A query stays as it is. */
export async function forward(send: typeof fetch, traces: OtlpTraces, url: string, headers: Record<string, string> = {}): Promise<void> {
  const at = url.indexOf("?"), query = at < 0 ? "" : url.slice(at);
  const base = (at < 0 ? url : url.slice(0, at)).replace(/\/+$/, "");
  await ask(send, (base.endsWith("/v1/traces") ? base : `${base}/v1/traces`) + query, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(traces) });
}
