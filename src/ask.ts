// How the orchestrator's side asks the host service, and hands traces to a collector.
import type { OtlpTraces } from "./core/otlp.ts";

/** The text of a 2xx answer. Anything else is an Error that names the address and what went wrong. */
export async function ask(send: typeof fetch, url: string, init: RequestInit = {}): Promise<string> {
  let answer: Response, text: string;
  try {
    answer = await send(url, { ...init, signal: AbortSignal.timeout(30_000) });
    text = await answer.text();
  } catch (error) {
    const { cause } = error as { cause?: unknown };
    throw new Error(`${url} gave no answer: ${String(error)}${cause ? ` (${String(cause)})` : ""}`, { cause: error });
  }
  if (!answer.ok) throw new Error(`${url} answered ${answer.status}: ${text.slice(0, 400)}`);
  return text;
}

/** Sends traces to an OTLP/HTTP collector, given by its base address or by its traces route. */
export async function forward(send: typeof fetch, traces: OtlpTraces, url: string, headers: Record<string, string> = {}): Promise<void> {
  const base = url.replace(/\/+$/, "");
  await ask(send, base.endsWith("/v1/traces") ? base : `${base}/v1/traces`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(traces) });
}
