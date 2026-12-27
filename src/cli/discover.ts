import type { Dirent } from "node:fs";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { asError, findAssemblies, InputError } from "../core/index.js";
import type { Discovery, Entry } from "../core/index.js";
import { showPath } from "./show-path.js";

function kind(dir: string, entry: Dirent): Entry["kind"] {
  if (entry.isDirectory()) return "directory";
  if (entry.isFile()) return "file";
  return entry.isSymbolicLink() && existsSync(join(dir, entry.name, "manifest.json"))
    ? "link"
    : "other";
}

/**
 * Reads the tree under `root` and finds its cloud assemblies. A directory or manifest.json that
 * cannot be read, or an assembly's manifest.json that is not JSON, is an `InputError`, so a diagram
 * is never left out without a word. `shown` is the root as the user gave it, for messages.
 */
export function discoverAssemblies(root: string, shown = root): Discovery {
  const readable = <T>(path: string, read: (full: string) => T): T => {
    try {
      return read(join(root, path));
    } catch (error) {
      const { code }: NodeJS.ErrnoException = asError(error);
      throw new InputError(
        `Cannot read ${showPath(shown, path)} (${code}).`,
        "Pass with --root a directory whose subdirectories can all be read, or make them readable.",
      );
    }
  };
  return findAssemblies({
    list: (dir) =>
      readable(dir, (full) =>
        readdirSync(full, { withFileTypes: true }).map((entry) => ({
          name: entry.name,
          kind: kind(full, entry),
        })),
      ),
    read: (file) => readable(file, (full) => readFileSync(full).toString()),
    shown: (path) => showPath(shown, path),
  });
}
