// The random histories of model.test.ts, with messages lost and late, and processes dying.
process.env["FORKEX_HARSH"] = "yes";
await import("./model.test.ts");
export {};
