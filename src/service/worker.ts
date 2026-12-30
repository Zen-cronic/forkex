// Asks the worker who a caller is, over one connection that is replaced as soon as the worker can't be reached.
// Left alone, the SDK's connection waits up to 2 minutes between attempts, so it can miss the worker's return for that long.
import { failed } from "virtax";
import type { Caller, WhoIs } from "./server.ts";

export interface Runtime {
  whoIs: WhoIs;
  close(): void;
}

interface Connection {
  number: number;
  /** The connection that this one was opened in place of, by an ask that failed there. */
  replaces: number | undefined;
  runtime: Promise<Runtime>;
}

export function askWorker(open: () => Promise<Runtime>): WhoIs {
  let current: Connection | undefined, opened = 0;
  const connect = (replaces?: number): Connection => {
    const connection = { number: ++opened, replaces, runtime: open() };
    connection.runtime.catch(() => { if (connection === current) current = undefined; });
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
      // All asks that fail on one connection share what was opened after it, however that ended. Only the first of them opens.
      const second = current ?? (first.number === opened ? connect(first.number) : undefined);
      if (!second) throw error;
      try {
        runtime = await second.runtime;
      } catch (refusal) {
        throw second.replaces === first.number ? refusal : error;
      }
      if (second !== current) throw error;
      return askOn(second, runtime, address);
    }
  };
}
