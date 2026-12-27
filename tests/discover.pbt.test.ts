import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";
import { compare } from "../src/core/compare.js";
import { findAssemblies, InputError } from "../src/core/index.js";
import type { Entry, FoundAssembly, Tree } from "../src/core/index.js";

type Node =
  | { readonly kind: "file"; readonly text: string }
  | { readonly kind: "other" }
  | { readonly kind: "directory"; readonly unreadable: boolean; readonly entries: Listing };
type Listing = readonly (readonly [string, Node])[];
type Leaf = Exclude<Node, { kind: "directory" }>;

const json = (value: unknown) => JSON.stringify(value);
const NOT_JSON = "{";
/** manifest.json texts, each with whether it is a cloud assembly's. */
const MANIFESTS: readonly (readonly [string, boolean])[] = [
  [json({ version: "55.0.0", artifacts: { App: { type: "aws:cloudformation:stack" } } }), true],
  [json({ version: "55.0.0", artifacts: { Tree: { type: "cdk:tree" } } }), true],
  [json({ version: "55.0.0", artifacts: { Dev: { type: "cdk:cloud-assembly" } } }), false],
  [json({ name: "PWA", start_url: "/", icons: [] }), false],
  [NOT_JSON, false],
];
const ASSEMBLY_TEXTS = new Set(MANIFESTS.filter(([, valid]) => valid).map(([text]) => text));

// Few names, so that siblings, nested assemblies and cdk.json meet often. "a-b" sorts before
// "a/x" in byte order, though a walk in name order reaches "a" first.
const segment = fc.constantFrom("a", "a-b", "cdk.out", "assembly-Prod", "node_modules", ".git");
const leaf = fc.oneof(
  fc.constantFrom(...MANIFESTS).map(([text]) => ["manifest.json", { kind: "file", text }] as const),
  fc.constant(["cdk.json", { kind: "file", text: "{}" }] as const),
  fc
    .constantFrom("tree.json", "App.template.json", "template.json")
    .map((entry) => [entry, { kind: "file", text: "{}" }] as const),
  fc
    .constantFrom("manifest.json", "cdk.json", "tree.json", "a")
    .map((entry) => [entry, { kind: "other" }] as const),
);

interface Building {
  unreadable: boolean;
  readonly entries: Map<string, Building | Leaf>;
}

/** A tree from files at paths, each path's directories made on the way; the first kind given at a name wins. */
function build(
  files: readonly (readonly [readonly string[], readonly [string, Leaf]])[],
  unreadable: readonly (readonly string[])[],
): Node {
  const root: Building = { unreadable: false, entries: new Map() };
  const directory = (path: readonly string[]) => {
    let at: Building | undefined = root;
    for (const entry of path) {
      if (!at.entries.has(entry)) at.entries.set(entry, { unreadable: false, entries: new Map() });
      const next = at.entries.get(entry);
      at = next !== undefined && "entries" in next ? next : undefined;
      if (at === undefined) return undefined;
    }
    return at;
  };
  for (const [path, [entry, node]] of files) {
    const at = directory(path);
    if (at !== undefined && !at.entries.has(entry)) at.entries.set(entry, node);
  }
  for (const path of unreadable) {
    const at = directory(path);
    if (at !== undefined && path.length > 0) at.unreadable = true;
  }
  const freeze = (at: Building): Node => ({
    kind: "directory",
    unreadable: at.unreadable,
    entries: [...at.entries].map(([entry, each]) => [
      entry,
      "entries" in each ? freeze(each) : each,
    ]),
  });
  return freeze(root);
}

const path = fc.array(segment, { maxLength: 3 });
const trees = (unreadable: number) =>
  fc
    .tuple(
      fc.array(fc.tuple(path, leaf), { maxLength: 12 }),
      fc.array(path, { maxLength: unreadable }),
    )
    .map(([files, locked]) => build(files, locked));

const child = (dir: string, entry: string) => (dir === "." ? entry : `${dir}/${entry}`);

/** The tree with each directory's entries in the order `order` puts them in. */
function treeOf(root: Node, order: (entries: Listing) => Listing = (entries) => entries): Tree {
  const nodesByPath = new Map<string, Node>([[".", root]]);
  const index = (dir: string, node: Node) => {
    if (node.kind !== "directory") return;
    for (const [entry, each] of node.entries) {
      nodesByPath.set(child(dir, entry), each);
      index(child(dir, entry), each);
    }
  };
  index(".", root);
  return {
    list: (dir) => {
      const node = nodesByPath.get(dir);
      if (node?.kind !== "directory") throw new Error(`listed a non-directory ${dir}`);
      if (node.unreadable) throw new Error(`unreadable ${dir}`);
      return order(node.entries).map(([entry, each]): Entry => ({ name: entry, kind: each.kind }));
    },
    read: (file) => {
      const node = nodesByPath.get(file);
      if (node?.kind !== "file") throw new Error(`read a non-file ${file}`);
      return node.text;
    },
    shown: (file) => file,
  };
}

/** The rules of #256, #268 and #296: the assemblies with their apps, and each broken assembly's manifest.json. */
function expected(root: Node): { found: FoundAssembly[]; broken: string[] } {
  const found: FoundAssembly[] = [];
  const broken: string[] = [];
  const holdsFile = (node: Node, test: (name: string, text: string) => boolean) =>
    node.kind === "directory" &&
    node.entries.some(([entry, each]) => each.kind === "file" && test(entry, each.text));
  const isAssembly = (node: Node) =>
    holdsFile(node, (entry, text) => entry === "manifest.json" && ASSEMBLY_TEXTS.has(text));
  const hasCdkJson = (node: Node) => holdsFile(node, (entry) => entry === "cdk.json");
  const isBroken = (node: Node, parent: Node | undefined) =>
    holdsFile(node, (entry, text) => entry === "manifest.json" && text === NOT_JSON) &&
    (holdsFile(node, (entry) => /^tree\.json$|\.template\.json$/.test(entry)) ||
      (parent !== undefined && hasCdkJson(parent)));
  /** `app` is the nearest directory above `path` that holds cdk.json; `parent` the directory above. */
  const visit = (path: string, node: Node, app: string | undefined, parent: Node | undefined) => {
    if (node.kind !== "directory") return;
    if (isAssembly(node)) {
      found.push({ assembly: path, app: app ?? path });
      return;
    }
    if (isBroken(node, parent)) {
      broken.push(child(path, "manifest.json"));
      return;
    }
    for (const [entry, each] of node.entries)
      if (entry !== "node_modules" && !entry.startsWith("."))
        visit(child(path, entry), each, hasCdkJson(node) ? path : app, node);
  };
  visit(".", root, undefined, undefined);
  return {
    found: found.sort((a, b) => compare(a.assembly, b.assembly)),
    broken: broken.sort(compare),
  };
}

const outcome = (tree: Tree) => {
  try {
    return findAssemblies(tree);
  } catch (error) {
    return (error as Error).message;
  }
};

describe("findAssemblies", () => {
  it("INV-57: finds every assembly outside node_modules, dot directories, links and other assemblies, sorted by path", async () => {
    await fc.assert(
      fc.property(trees(0), (root) => {
        const { found, broken } = expected(root);
        fc.pre(broken.length === 0);
        expect(findAssemblies(treeOf(root)).assemblies).toEqual(found);
        expect(found.map(({ assembly }) => assembly)).toEqual(
          [...new Set(found.map(({ assembly }) => assembly))].sort(compare),
        );
      }),
    );
  });

  it("is an input error naming every broken assembly's manifest.json, sorted by path, when there is one", async () => {
    await fc.assert(
      fc.property(trees(0), (root) => {
        const { broken } = expected(root);
        fc.pre(broken.length > 0);
        const find = () => findAssemblies(treeOf(root));
        expect(find).toThrow(InputError);
        const result = outcome(treeOf(root));
        const message = typeof result === "string" ? result : "";
        const named = [...message.matchAll(/^(.*) is not valid JSON \(/gm)].map(([, file]) => file);
        expect(named).toEqual(broken);
      }),
    );
  });

  it("INV-57: gives the same assemblies, or the same error, in any readdir order", async () => {
    await fc.assert(
      fc.property(trees(3), fc.boolean(), (root, rotate) => {
        const reorder = (entries: Listing) =>
          rotate ? [...entries.slice(1), ...entries.slice(0, 1)] : [...entries].reverse();
        expect(outcome(treeOf(root, reorder))).toEqual(outcome(treeOf(root)));
      }),
    );
  });
});
