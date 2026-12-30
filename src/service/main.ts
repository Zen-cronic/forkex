// Started by virtax-worker with --listen=, --config= and --worker=.
import { dirname, join } from "node:path";
import { hostServiceRuntime } from "virtax";
import { Ledger } from "../core/ledger.ts";
import { serve } from "./server.ts";
import { askWorker } from "./worker.ts";

const runtime = await hostServiceRuntime();
let current = runtime, started = false;
const whoIs = askWorker(async () => {
  if (started) current = await hostServiceRuntime();
  started = true;
  return current;
});
const config = (runtime.config ?? {}) as { port?: number; database?: string; version?: string };
const script = process.argv[1] ?? ".";
const ledger = new Ledger(config.database ?? join(dirname(script), "forkex.sqlite"));
const host = runtime.listen.split(":")[0]!;
serve(ledger, {
  whoIs,
  // The host reaches its own service from the service's address, which Virtax gives to no machine.
  isHost: (address) => address === host,
  ...(config.version ? { version: config.version } : {}),
}).listen(config.port ?? 4318, host, () => {
  console.log(`forkex listens on ${host}:${config.port ?? 4318}`);
});
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    current.close();
    // With this listener gone, the signal ends the process as it would have without it.
    process.kill(process.pid, signal);
  });
}
