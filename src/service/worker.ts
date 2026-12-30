// Asks the worker who a caller is, over one connection that is replaced as soon as the worker can't be reached.
// Left alone, the SDK's connection waits up to 2 minutes between attempts, so it can miss the worker's return for that long.
import { failed } from "virtax";
import type { Caller, WhoIs } from "./server.ts";

export interface Runtime {
  whoIs: WhoIs;
  close(): void;
}

interface Connection {
  /** Only the latest connection can be lost, so the one with the next number is its replacement, whoever opens it. */
  number: number;
  live: boolean;
  runtime: Promise<Runtime>;
}

export function askWorker(open: () => Promise<Runtime>): WhoIs {
  let current: Connection | undefined, opened = 0;
  const connect = (): Connection => {
    const connection: Connection = { number: ++opened, live: false, runtime: open() };
    connection.runtime.then(() => { connection.live = true; }, () => { if (connection === current) current = undefined; });
    return current = connection;
  };
  const askOn = async (connection: Connection, runtime: Runtime, address: string): Promise<Caller | undefined> => {
    try {
      return await runtime.whoIs(address);
    } catch (error) {
      if (connection === current && failed(error, "unavailable")) {
        current = undefined;
        runtime.close();
      }
      throw error;
    }
  };
  return async (address) => {
    let first: Connection, runtime: Runtime;
    // Another ask may have closed the connection while this one waited for it.
    do runtime = await (first = current ?? connect()).runtime; while (first !== current);
    try {
      return await askOn(first, runtime, address);
    } catch (error) {
      if (!failed(error, "unavailable")) throw error;
      // All asks that fail on one connection share its replacement, however that ends. Only the first of them opens it.
      // One that comes too late for that takes a connection that is live, and does not wait for what another ask opens.
      const second = current ?? (first.number === opened ? connect() : undefined);
      if (!second || !(second.live || second.number === first.number + 1)) throw error;
      runtime = await second.runtime;
      if (second !== current) throw error;
      return askOn(second, runtime, address);
    }
  };
}
