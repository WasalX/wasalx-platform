import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";

const requireFromWorkspace = createRequire(resolve("package.json"));
const compilerPackages = { legacy: "typescript", native: "typescript-native" };

export function resolveCompiler(
  name = process.env.WASALX_TYPESCRIPT_COMPILER ?? "native",
) {
  if (!Object.hasOwn(compilerPackages, name)) {
    throw new Error(
      `WASALX_TYPESCRIPT_COMPILER must be one of: ${Object.keys(compilerPackages).join(", ")}`,
    );
  }
  const packageName = compilerPackages[name];
  const packageJson = requireFromWorkspace.resolve(
    `${packageName}/package.json`,
  );
  return {
    name,
    packageName,
    packageJson,
    version: requireFromWorkspace(`${packageName}/package.json`).version,
    cli: join(dirname(packageJson), "bin", "tsc"),
  };
}
