import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import type { LoadHookSync } from "node:module";
import { resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { DEFAULT_CONFIG, InputError, parseConfig } from "../core/index.js";
import type { Config } from "../core/index.js";

export const CONFIG_FILE = "cdk-likec4.config.ts";

/**
 * A load hook that has Node.js run `url` as an ES module in TypeScript, whatever the package.json
 * beside it says: a CDK app's package.json is often CommonJS or names no type, and Node.js would
 * then fail on the config's import and export, or warn.
 */
export function asEsModule(url: string): LoadHookSync {
  return (each, context, nextLoad) =>
    nextLoad(each, each === url ? { ...context, format: "module-typescript" } : context);
}

/**
 * Runs the config file `file` (relative to `cwd`, as the user gave it) and parses its default
 * export. Without `file`, reads cdk-likec4.config.ts in `cwd` if it exists, and gives the defaults
 * otherwise. The file is the user's code: it runs with the user's permissions, as `cdk synth` runs
 * the CDK app.
 */
export async function loadConfig(cwd: string, file: string | undefined): Promise<Config> {
  const shown = file ?? CONFIG_FILE;
  const path = resolve(cwd, shown);
  if (!existsSync(path)) {
    if (file === undefined) return DEFAULT_CONFIG;
    throw new InputError(
      `Cannot read the config file ${shown} (ENOENT).`,
      `Pass an existing file with --config, or leave --config out to read ${CONFIG_FILE} if it exists.`,
    );
  }
  const url = pathToFileURL(path).href;
  const hooks = registerHooks({ load: asEsModule(url) });
  let module: { readonly default?: unknown };
  try {
    module = (await import(url)) as typeof module;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new InputError(
      `Cannot load ${shown}: ${message
        .replaceAll(`${pathToFileURL(cwd).href}/`, "")
        .replaceAll(`${cwd}${sep}`, "")}`,
      "Fix the config file so that Node.js runs it; Node.js strips its TypeScript types and runs " +
        "the rest as an ES module.",
    );
  } finally {
    hooks.deregister();
  }
  if (!("default" in module))
    throw new InputError(
      `${shown} has no default export.`,
      "Export the settings: export default defineConfig({ ... }).",
    );
  return parseConfig(module.default, shown);
}
