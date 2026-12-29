// The parts of OTLP/JSON that ForkTallie reads. Everything else passes through untouched.
export interface KeyValue { key: string; value: Record<string, unknown> }
export interface OtlpLink { traceId: string; spanId: string; attributes?: KeyValue[]; [other: string]: unknown }
export interface OtlpSpan {
  traceId: string; spanId: string; parentSpanId?: string; name: string;
  startTimeUnixNano: string; endTimeUnixNano: string;
  attributes?: KeyValue[]; links?: OtlpLink[]; [other: string]: unknown;
}
export interface OtlpTraces {
  resourceSpans: { resource?: { attributes?: KeyValue[] }; scopeSpans: { scope?: unknown; spans: OtlpSpan[] }[] }[];
}
/** One OTLP request as it arrived, with the machine the worker says sent it. */
export interface Delivery { machine: string; otlp: OtlpTraces }

export const text = (key: string, value: string): KeyValue => ({ key, value: { stringValue: value } });
export const yes = (key: string): KeyValue => ({ key, value: { boolValue: true } });
export const int = (key: string, value: number): KeyValue => ({ key, value: { intValue: String(value) } });
