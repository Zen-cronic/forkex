// The random histories of model.test.ts, with messages lost and late, and processes dying.
process.env["FORKTALLIE_HARSH"] = "yes";
await import("./model.test.ts");
export {};
