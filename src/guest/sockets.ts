// Probe: does a connection kept alive before a capture still work in a fork?
import { Agent, createServer, request } from "node:http";
import { readFileSync } from "node:fs";

const { provider } = JSON.parse(readFileSync("/app/config.json", "utf8")) as { provider: string };
const kept = new Agent({ keepAlive: true });
function call(agent: Agent | false): Promise<string> {
  const from = Date.now();
  return new Promise((resolve) => {
    const asking = request(provider, { method: "POST", agent }, (answer) => {
      answer.resume().on("end", () => resolve(`ok, ${asking.reusedSocket ? "reused" : "new"} socket, ${Date.now() - from} ms`));
    });
    asking.setTimeout(6_000, () => asking.destroy(new Error("timed out")));
    asking.on("error", (error) => resolve(`${error.message}, ${asking.reusedSocket ? "reused" : "new"} socket, ${Date.now() - from} ms`));
    asking.end("{}");
  });
}
const before = await call(kept);
let phase = "barrier", after: unknown;
createServer((asked, answer) => {
  if (asked.method === "POST" && phase === "barrier") {
    phase = "running";
    void Promise.all([call(kept), call(false)]).then(([reused, fresh]) => {
      after = { reused, fresh };
      phase = "done";
    });
  }
  answer.end(JSON.stringify({ phase, before, after, marker: "", counter: 0 }));
}).listen(8080, "127.0.0.1");
