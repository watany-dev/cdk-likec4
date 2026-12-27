import { existsSync, realpathSync } from "node:fs";
import { registerHooks } from "node:module";
import type { LoadHookSync } from "node:module";
import { resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { DEFAULT_CONFIG, InputError, parseConfig } from "../core/index.js";
import type { Config } from "../core/index.js";

export const CONFIG_FILE = "cdk-likec4.config.ts";

/**
 * A load hook that has Node.js run the config file at `config`, and the `.ts` files under `dir`
 * outside node_modules, as ES modules in TypeScript, whatever the package.json beside them says:
 * a CDK app's package.json is often CommonJS or names no type, and Node.js would then fail on the
 * import and export of the config and the files it imports, or warn.
 */
export function asEsModule(config: string, dir: string): LoadHookSync {
  const own = (url: string) =>
    url === config ||
    (url.startsWith(dir) && url.endsWith(".ts") && !url.split("/").includes("node_modules"));
  return (url, context, nextLoad) =>
    nextLoad(url, own(url) ? { ...context, format: "module-typescript" } : context);
}

/**
 * The message with the config file at `config` named as `shown`, and the files under `cwd` relative
 * to it, in every form Node.js writes a path: a URL, its pathname, and the path with either separator.
 */
export function shortenPaths(
  message: string,
  config: string,
  cwd: string,
  shown: string,
  separator: string = sep,
): string {
  const windows = separator === "\\";
  const url = pathToFileURL(config, { windows });
  const dir = pathToFileURL(cwd, { windows });
  const slashed = (text: string) => text.replaceAll(separator, "/");
  const names: readonly (readonly [name: string, short: string])[] = [
    [url.href, shown],
    [url.pathname, shown],
    [config, shown],
    [slashed(config), shown],
    [`${dir.href}/`, ""],
    [`${dir.pathname}/`, ""],
    [`${cwd}${separator}`, ""],
    [`${slashed(cwd)}/`, ""],
  ];
  return names.reduce((text, [name, short]) => text.replaceAll(name, () => short), message);
}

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
  // Node.js loads a module by its path without symbolic links, and names it so to the load hook.
  const realPath = realpathSync(path);
  const url = pathToFileURL(realPath);
  const realCwd = realpathSync(cwd);
  const hooks = registerHooks({ load: asEsModule(url.href, `${pathToFileURL(realCwd).href}/`) });
  let module: { readonly default?: unknown };
  try {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- an ES module namespace is an object, and default is unknown
    module = (await import(url.href)) as typeof module;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new InputError(
      `Cannot load ${shown}: ${shortenPaths(message, realPath, realCwd, shown)}`,
      "Fix the config file so that Node.js runs it; Node.js strips the TypeScript types of the " +
        "config file and of the .ts files it imports from the working directory, and runs them as " +
        "ES modules.",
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
