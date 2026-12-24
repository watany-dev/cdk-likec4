import { compare } from "./compare.js";
import { asError, InputError } from "./errors.js";
import type { Json } from "./ir.js";
import { isJsonObject, jsonOf } from "./ir.js";
import { maskAccountIds } from "./mask.js";

/**
 * A directory entry as `lstat` sees it, never the kind a symbolic link points to: `link` is a
 * symbolic link to a directory that holds manifest.json, and any other link is `other`.
 */
export interface Entry {
  readonly name: string;
  readonly kind: "directory" | "file" | "link" | "other";
}

/** Read access to the tree under `--root`. Paths are relative to it, joined with `/`, and `.` is the root itself. */
export interface Tree {
  readonly list: (dir: string) => readonly Entry[];
  readonly read: (file: string) => string;
  /** The path as messages name it. */
  readonly shown: (path: string) => string;
}

export interface FoundAssembly {
  /** The cloud assembly directory, relative to the root. */
  readonly assembly: string;
  /**
   * The directory the app runs in: the nearest directory above the assembly that holds cdk.json, so
   * an app whose cdk.json sets `"output": "build/cdk.out"` is still the folder of cdk.json; else the
   * assembly.
   */
  readonly app: string;
}

export interface Discovery {
  readonly assemblies: readonly FoundAssembly[];
  /** Sorted by path; for stderr. */
  readonly warnings: readonly string[];
}

const ASSEMBLY_ARTIFACTS: ReadonlySet<Json | undefined> = new Set([
  "aws:cloudformation:stack",
  "cdk:tree",
]);

/** Whether a manifest.json is a cloud assembly's, so a PWA's `public/manifest.json` is not one. */
export function isAssemblyManifest(text: string): boolean {
  let manifest: Json;
  try {
    manifest = jsonOf(text);
  } catch {
    return false;
  }
  if (!isJsonObject(manifest) || typeof manifest.version !== "string") return false;
  const { artifacts } = manifest;
  return (
    isJsonObject(artifacts) &&
    Object.values(artifacts).some(
      (artifact) => isJsonObject(artifact) && ASSEMBLY_ARTIFACTS.has(artifact.type),
    )
  );
}

/** Why a text is not JSON, or undefined when it is. */
function jsonError(text: string): string | undefined {
  try {
    JSON.parse(text);
    return undefined;
  } catch (error) {
    return asError(error).message;
  }
}

/** Whether an entry may lead to an app's assembly: not node_modules, not a dot directory. */
const searched = ({ name }: Entry) => name !== "node_modules" && !name.startsWith(".");

/** Whether a directory holds files that `cdk synth` writes next to manifest.json. */
const hasSynthOutput = (entries: readonly Entry[]) =>
  entries.some(
    ({ kind, name }) =>
      kind === "file" && (name === "tree.json" || name.endsWith(".template.json")),
  );

const hasFile = (entries: readonly Entry[], name: string) =>
  entries.some((entry) => entry.kind === "file" && entry.name === name);

const child = (dir: string, name: string) => (dir === "." ? name : `${dir}/${name}`);

/**
 * Every cloud assembly under the root, sorted by assembly path. The walk does not enter an assembly,
 * so a Stage's nested assembly and the asset directories are not counted again. The root itself has
 * no parent in the tree, so a root assembly is its own app.
 *
 * A manifest.json that is not JSON is an `InputError` when its directory holds synth output or its
 * parent holds cdk.json: it is then a broken assembly, not some other tool's manifest. The error
 * names every one, and the walk does not enter them. Nor does it follow symbolic links: it warns of a
 * `link` next to cdk.json, which may be the app's cdk.out.
 */
export function findAssemblies(tree: Tree): Discovery {
  const found: FoundAssembly[] = [];
  const links: string[] = [];
  const broken: { readonly file: string; readonly reason: string }[] = [];
  /**
   * `app` is the nearest directory above `dir` that holds cdk.json, which an assembly under it runs
   * in; `inCdkApp` is whether the parent of `dir` holds it, which makes a broken manifest.json an error.
   */
  const walk = (dir: string, app: string | undefined, inCdkApp: boolean) => {
    // Sorted so that the first unreadable directory, and so the error, does not depend on readdir order.
    const entries = [...tree.list(dir)].sort((a, b) => compare(a.name, b.name));
    if (hasFile(entries, "manifest.json")) {
      const file = child(dir, "manifest.json");
      const text = tree.read(file);
      if (isAssemblyManifest(text)) {
        found.push({ assembly: dir, app: app ?? dir });
        return;
      }
      const reason = inCdkApp || hasSynthOutput(entries) ? jsonError(text) : undefined;
      if (reason !== undefined) {
        broken.push({ file, reason });
        return;
      }
    }
    const holdsCdkJson = hasFile(entries, "cdk.json");
    const childApp = holdsCdkJson ? dir : app;
    for (const { name, kind } of entries.filter(searched)) {
      if (kind === "directory") walk(child(dir, name), childApp, holdsCdkJson);
      else if (kind === "link" && holdsCdkJson) links.push(child(dir, name));
    }
  };
  walk(".", undefined, false);
  if (broken.length > 0)
    throw new InputError(
      broken
        .sort((a, b) => compare(a.file, b.file))
        .map(({ file, reason }) => `${tree.shown(file)} is not valid JSON (${reason}).`)
        .join("\n"),
      "Re-run `cdk synth` in each app, or correct the file if it is not a cloud assembly's.",
    );
  return {
    assemblies: found.sort((a, b) => compare(a.assembly, b.assembly)),
    warnings: links
      .sort(compare)
      .map((link) =>
        maskAccountIds(
          `${tree.shown(link)} is a symbolic link, which the search for cloud assemblies does not follow; ` +
            "if it is the app's cloud assembly, replace it with the directory, or pass it with --assembly.",
        ),
      ),
  };
}
