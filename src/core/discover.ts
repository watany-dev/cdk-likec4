import { parseJson } from "./assembly.js";
import { compare } from "./compare.js";
import type { Json } from "./ir.js";
import { isJsonObject } from "./ir.js";

/** A directory entry as `lstat` sees it: a symbolic link is `other`, never the kind it points to. */
export interface Entry {
  readonly name: string;
  readonly kind: "directory" | "file" | "other";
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
  /** The directory the app runs in: the assembly's parent when it holds cdk.json, else the assembly. */
  readonly app: string;
}

const ASSEMBLY_ARTIFACTS: ReadonlySet<Json | undefined> = new Set([
  "aws:cloudformation:stack",
  "cdk:tree",
]);

/** Whether a manifest.json is a cloud assembly's, so a PWA's `public/manifest.json` is not one. */
export function isAssemblyManifest(text: string): boolean {
  let manifest: Json;
  try {
    manifest = JSON.parse(text) as Json;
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

/** Whether the walk enters an entry: no node_modules, no dot directories, no symbolic links. */
function entered(entry: Entry): boolean {
  return entry.kind === "directory" && entry.name !== "node_modules" && !entry.name.startsWith(".");
}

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
 * parent holds cdk.json: it is then a broken assembly, not some other tool's manifest.
 */
export function findAssemblies(tree: Tree): FoundAssembly[] {
  const found: FoundAssembly[] = [];
  const isAssembly = (dir: string, entries: readonly Entry[], inCdkApp: boolean) => {
    if (!hasFile(entries, "manifest.json")) return false;
    const file = child(dir, "manifest.json");
    const text = tree.read(file);
    if (inCdkApp || hasSynthOutput(entries)) parseJson(text, tree.shown(file));
    return isAssemblyManifest(text);
  };
  /** `app` is the directory, when it holds cdk.json, that an assembly directly inside it runs in. */
  const walk = (dir: string, app: string | undefined) => {
    // Sorted so that the first unreadable directory, and so the error, does not depend on readdir order.
    const entries = [...tree.list(dir)].sort((a, b) => compare(a.name, b.name));
    if (isAssembly(dir, entries, app !== undefined)) {
      found.push({ assembly: dir, app: app ?? dir });
      return;
    }
    const childApp = hasFile(entries, "cdk.json") ? dir : undefined;
    for (const entry of entries.filter(entered)) walk(child(dir, entry.name), childApp);
  };
  walk(".", undefined);
  return found.sort((a, b) => compare(a.assembly, b.assembly));
}
