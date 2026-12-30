import { execFileSync } from "node:child_process";
import { resolveCompiler } from "./typescript-compiler.mjs";

const compiler = resolveCompiler();
execFileSync(process.execPath, [compiler.cli, "--noEmit"], {
  stdio: "inherit",
});
