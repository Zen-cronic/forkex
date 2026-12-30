// Asks the worker who a caller is, over one connection that is replaced as soon as the worker can't be reached.
// Left alone, the SDK's connection waits up to 2 minutes between attempts, so it can miss the worker's return for that long.
import { failed } from "virtax";
import type { Caller, WhoIs } from "./server.ts";

export interface Runtime {
  whoIs: WhoIs;
  close(): void;
}

export function askWorker(open: () => Promise<Runtime>): WhoIs {
  let current: Promise<Runtime> | undefined;
  const connect = (): Promise<Runtime> => open().catch((error: unknown) => {
    current = undefined;
    throw error;
  });
  const ask = async (address: string, tries: number): Promise<Caller | undefined> => {
    let used: Promise<Runtime>, runtime: Runtime;
    // Another ask may have closed the connection while this one waited for it.
    do runtime = await (used = current ??= connect()); while (used !== current);
    try {
      return await runtime.whoIs(address);
    } catch (error) {
      if (!failed(error, "unavailable")) throw error;
      if (used === current) {
        current = undefined;
        runtime.close();
      }
      if (tries === 1) throw error;
      return ask(address, tries - 1);
    }
  };
  return (address) => ask(address, 2);
}
