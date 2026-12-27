import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  asError,
  CONFIG_STARTER,
  CONTEXT_STARTER,
  InputError,
  VIEWS_STARTER,
} from "../core/index.js";
import { showPath, slashed } from "./show-path.js";

const errorCode = (error: unknown): string | undefined => {
  const { code }: NodeJS.ErrnoException = asError(error);
  return code;
};

/** Creates `path` with `text`; false, and no change, if something is already there. */
function create(path: string, text: string, shown: string): boolean {
  const cannotWrite = (error: unknown) =>
    new InputError(
      `Cannot write ${shown} (${errorCode(error)}).`,
      "Run init in a writable directory, and pass with --out and --config paths whose folders are not files.",
    );
  try {
    mkdirSync(dirname(path), { recursive: true });
  } catch (error) {
    throw cannotWrite(error);
  }
  try {
    // wx fails on an existing file, so nothing between a check and the write can be overwritten.
    writeFileSync(path, text, { encoding: "utf8", flag: "wx" });
    return true;
  } catch (error) {
    if (errorCode(error) === "EEXIST") return false;
    throw cannotWrite(error);
  }
}

/**
 * Writes the starter config file, and the starter hand-written files in the parent of `out`, where
 * check reads them. Keeps each file that exists. Returns a line per file for stdout.
 */
export function writeStarters(cwd: string, out: string, config: string): string[] {
  const starters = [
    [config, slashed(config), CONFIG_STARTER],
    ...(
      [
        ["views.c4", VIEWS_STARTER],
        ["context.c4", CONTEXT_STARTER],
      ] as const
    ).map(
      ([name, text]) => [resolve(cwd, out, "..", name), showPath(out, "..", name), text] as const,
    ),
  ] as const;
  return starters.map(([file, shown, text]) =>
    create(resolve(cwd, file), text, shown)
      ? `Wrote ${shown}`
      : `Kept ${shown}, which already exists`,
  );
}
