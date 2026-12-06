// A stand-in gateway: starts an mra child the way the gateway does, then
// idles until the test kills it.
import { runMraAnalyze } from "../../src/adapters/mra";

void runMraAnalyze({ project: "example-ui", cwd: process.argv[2] ?? process.cwd() });
process.stdout.write("started\n");
setInterval(() => {}, 1_000);
