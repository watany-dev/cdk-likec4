import type { Dirent } from "node:fs";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { findAssemblies, InputError, maskAccountIds } from "../core/index.js";
import type { Entry, FoundAssembly } from "../core/index.js";

function linksToDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false; // A dangling link or a link loop leads to no assembly.
  }
}

function kind(dir: string, entry: Dirent): Entry["kind"] {
  if (entry.isDirectory()) return "directory";
  if (entry.isFile()) return "file";
  return entry.isSymbolicLink() && linksToDirectory(join(dir, entry.name)) ? "link" : "other";
}

export interface Discovered {
  readonly assemblies: readonly FoundAssembly[];
  /** One line for each directory link beside a cdk.json that was not followed. */
  readonly warnings: readonly string[];
}

/**
 * Reads the tree under `root` and finds its cloud assemblies. A directory or manifest.json that
 * cannot be read, or an assembly's manifest.json that is not JSON, is an `InputError`, and a skipped
 * link beside a cdk.json is a warning, so a diagram is never left out without a word. `shown` is the
 * root as the user gave it, for messages.
 */
export function discoverAssemblies(root: string, shown = root): Discovered {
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
  const { assemblies, broken, links } = findAssemblies({
    list: (dir) =>
      readable(dir, (full) =>
        readdirSync(full, { withFileTypes: true }).map((entry) => ({
          name: entry.name,
          kind: kind(full, entry),
        })),
      ),
    read: (file) => readable(file, (full) => readFileSync(full, "utf8")),
  });
  if (broken.length > 0)
    throw new InputError(
      `Not valid JSON: ${broken.map((file) => join(shown, file)).join(", ")}.`,
      "Re-run `cdk synth` in the app, or correct the file if it is not a cloud assembly's.",
    );
  return {
    assemblies,
    warnings: links.map((link) =>
      maskAccountIds(
        `${join(shown, link)} is a symbolic link to a directory, so it was not searched for a cloud assembly.`,
      ),
    ),
  };
}
