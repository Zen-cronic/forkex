// Entry point of the recorder machine: its own microVM, never captured.
import { startGroundTruth } from "./ground-truth.ts";

await startGroundTruth({ directory: "/data", host: "0.0.0.0", providerPort: 9101, receiverPort: 9102 });
console.log("recorder ready");
