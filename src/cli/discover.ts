import type { Dirent } from "node:fs";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { findAssemblies, InputError } from "../core/index.js";
import type { FoundAssembly } from "../core/index.js";

const kind = (entry: Dirent) =>
  entry.isDirectory() ? "directory" : entry.isFile() ? "file" : "other";

/**
 * Reads the tree under `root` and finds its cloud assemblies. A directory or manifest.json that
 * cannot be read, or an assembly's manifest.json that is not JSON, is an `InputError`, so a diagram
 * is never left out without a word. `shown` is the root as the user gave it, for messages.
 */
export function discoverAssemblies(root: string, shown = root): FoundAssembly[] {
  const readable = <T>(path: string, read: (full: string) => T): T => {
    try {
      return read(join(root, path));
    } catch (error) {
      throw new InputError(
        `Cannot read ${join(shown, path)} (${(error as NodeJS.ErrnoException).code}).`,
        "Pass with --root a directory whose subdirectories can all be read, or make them readable.",
      );
    }
  };
  return findAssemblies({
    list: (dir) =>
      readable(dir, (full) =>
        readdirSync(full, { withFileTypes: true }).map((entry) => ({
          name: entry.name,
          kind: kind(entry),
        })),
      ),
    read: (file) => readable(file, (full) => readFileSync(full, "utf8")),
    shown: (path) => join(shown, path),
  });
}
