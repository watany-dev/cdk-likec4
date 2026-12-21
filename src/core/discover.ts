import { compare } from "./compare.js";
import type { Json } from "./ir.js";
import { isJsonObject } from "./ir.js";

/** A directory entry as `lstat` sees it: a symbolic link to a directory is `link`, any other link `other`. */
export interface Entry {
  readonly name: string;
  readonly kind: "directory" | "file" | "link" | "other";
}

/** Read access to the tree under `--root`. Paths are relative to it, joined with `/`, and `.` is the root itself. */
export interface Tree {
  readonly list: (dir: string) => readonly Entry[];
  readonly read: (file: string) => string;
}

export interface FoundAssembly {
  /** The cloud assembly directory, relative to the root. */
  readonly assembly: string;
  /** The directory the app runs in: the assembly's parent when it holds cdk.json, else the assembly. */
  readonly app: string;
}

/** What the walk found. Every list is sorted by path, relative to the root. */
export interface Discovery {
  readonly assemblies: readonly FoundAssembly[];
  /** Each manifest.json that is not JSON where a cloud assembly's is expected. */
  readonly broken: readonly string[];
  /** Each link to a directory beside a cdk.json, such as a linked cdk.out, which the walk does not follow. */
  readonly links: readonly string[];
}

const ASSEMBLY_ARTIFACTS: ReadonlySet<Json | undefined> = new Set([
  "aws:cloudformation:stack",
  "cdk:tree",
]);

function parseJson(text: string): Json | undefined {
  try {
    return JSON.parse(text) as Json;
  } catch {
    return undefined;
  }
}

/** Whether a manifest.json is a cloud assembly's, so a PWA's `public/manifest.json` is not one. */
export function isAssemblyManifest(text: string): boolean {
  const manifest = parseJson(text);
  if (!isJsonObject(manifest) || typeof manifest.version !== "string") return false;
  const { artifacts } = manifest;
  return (
    isJsonObject(artifacts) &&
    Object.values(artifacts).some(
      (artifact) => isJsonObject(artifact) && ASSEMBLY_ARTIFACTS.has(artifact.type),
    )
  );
}

/** Whether the walk looks for assemblies under a name: not in node_modules or a dot directory. */
const searched = ({ name }: Entry) => name !== "node_modules" && !name.startsWith(".");

const hasFile = (entries: readonly Entry[], name: string) =>
  entries.some((entry) => entry.kind === "file" && entry.name === name);

/** Whether a directory holds the other files that `cdk synth` writes beside manifest.json. */
const hasSynthOutput = (entries: readonly Entry[]) =>
  entries.some(
    ({ kind, name }) =>
      kind === "file" && (name === "tree.json" || name.endsWith(".template.json")),
  );

const child = (dir: string, name: string) => (dir === "." ? name : `${dir}/${name}`);

/**
 * Every cloud assembly under the root. The walk does not enter an assembly, even a broken one, so a
 * Stage's nested assembly and the asset directories are not counted as apps. The root itself has no
 * parent in the tree, so a root assembly is its own app.
 */
export function findAssemblies(tree: Tree): Discovery {
  const assemblies: FoundAssembly[] = [];
  const broken: string[] = [];
  const links: string[] = [];
  /** `app` is the directory, when it holds cdk.json, that an assembly directly inside it runs in. */
  const walk = (dir: string, app: string | undefined) => {
    // Sorted so that the first unreadable directory, and so the error, does not depend on readdir order.
    const entries = [...tree.list(dir)].sort((a, b) => compare(a.name, b.name));
    if (hasFile(entries, "manifest.json")) {
      const manifest = child(dir, "manifest.json");
      const text = tree.read(manifest);
      if (isAssemblyManifest(text)) {
        assemblies.push({ assembly: dir, app: app ?? dir });
        return;
      }
      if (parseJson(text) === undefined && (app !== undefined || hasSynthOutput(entries))) {
        broken.push(manifest);
        return;
      }
    }
    const childApp = hasFile(entries, "cdk.json") ? dir : undefined;
    for (const entry of entries.filter(searched)) {
      const path = child(dir, entry.name);
      if (entry.kind === "directory") walk(path, childApp);
      else if (entry.kind === "link" && childApp !== undefined) links.push(path);
    }
  };
  walk(".", undefined);
  return {
    assemblies: assemblies.sort((a, b) => compare(a.assembly, b.assembly)),
    broken: broken.sort(compare),
    links: links.sort(compare),
  };
}
