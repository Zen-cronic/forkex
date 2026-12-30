// Loaded ahead of a command that runs against the fake control plane: the command can then reach that and Forkex's service on
// this machine, and nothing else. Virtax's client goes on at port 7400 when it loses the fake, where a real cluster may be.
// With INSTEAD, the port of a fake in another process, what is meant for port 7400 goes there.
import { appendFileSync } from "node:fs";
import { Socket, type NetConnectOpts } from "node:net";

const allowed = new Set<number>();
/** The fake control plane's own port, once it has one. */
export const allow = (port: number): void => { allowed.add(port); };
const { FORKEX_SERVICE: service, LEFT: left, INSTEAD: instead } = process.env;
if (service) allow(Number(new URL(service).port));

const connect = Socket.prototype.connect as (this: Socket, ...args: unknown[]) => Socket;
Socket.prototype.connect = function (this: Socket, ...args: unknown[]): Socket {
  const [first, second] = (Array.isArray(args[0]) ? args[0] : args) as [NetConnectOpts | number | string, unknown];
  const { port, host = "127.0.0.1" } = typeof first === "object" ? first as { port?: number | string; host?: string } : { port: first, host: typeof second === "string" ? second : "127.0.0.1" };
  if (instead && Number(port) === 7400 && host === "127.0.0.1") return connect.call(this, Number(instead), "127.0.0.1", (Array.isArray(args[0]) ? args[0] : args).find((arg) => typeof arg === "function"));
  if (allowed.has(Number(port)) && ["127.0.0.1", "localhost"].includes(host)) return connect.apply(this, args);
  if (left) appendFileSync(left, `${host}:${port}\n`);
  process.nextTick(() => this.destroy(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })));
  return this;
} as Socket["connect"];
