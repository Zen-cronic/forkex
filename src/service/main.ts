// Started by virtax-worker with --listen=, --config= and --worker=.
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { hostServiceRuntime } from "virtax";
import { Station } from "../core/station.ts";
import { mostHandedOver } from "./collect.ts";
import { handOver } from "./hand-over.ts";
import { serve } from "./server.ts";
import { tokenIn } from "./token.ts";
import { askWorker } from "./worker.ts";

const runtime = await hostServiceRuntime();
let used = false;
const whoIs = askWorker(async () => {
  if (used) return hostServiceRuntime();
  used = true;
  return runtime;
});
interface Config {
  port?: number; database?: string; version?: string;
  /** This worker's name in reports. */
  worker?: string;
  /** Where the journals of all workers go. `token` names the environment variable that has it. */
  collect?: { url: string; token: string };
}
const config = (runtime.config ?? {}) as Config, { collect } = config;
const token = collect && tokenIn(process.env, collect.token);
const script = process.argv[1] ?? ".";
const station = new Station(config.database ?? join(dirname(script), "forkex.sqlite"), { worker: config.worker ?? hostname(), ...(collect ? { most: mostHandedOver } : {}) });
const host = runtime.listen.split(":")[0]!;
serve(station, {
  whoIs,
  // The host reaches its own service from the service's address, which Virtax gives to no machine.
  isHost: (address) => address === host,
  ...(config.version ? { version: config.version } : {}),
  noGates: collect ? "this service hands over to a collector, and points that wait for calls are for a run on one worker"
    : process.env["FORKEX_QUIET"] === "0" ? "points that wait for calls are switched off here with FORKEX_QUIET=0" : undefined,
}).listen(config.port ?? 4318, host, () => {
  console.log(`forkex listens on ${host}:${config.port ?? 4318}`);
});
if (collect) await handOver(station, { url: collect.url, token: token! });
