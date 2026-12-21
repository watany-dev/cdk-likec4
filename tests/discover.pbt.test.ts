import fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";
import { compare } from "../src/core/compare.js";
import { findAssemblies } from "../src/core/index.js";
import type { Discovery, Entry, FoundAssembly, Tree } from "../src/core/index.js";

type Node =
  | { readonly kind: "file"; readonly text: string }
  | { readonly kind: "link" | "other" }
  | { readonly kind: "directory"; readonly unreadable: boolean; readonly entries: Listing };
type Listing = readonly (readonly [string, Node])[];
type Leaf = Exclude<Node, { kind: "directory" }>;

const json = (value: unknown) => JSON.stringify(value);
/** manifest.json texts, each with whether it is a cloud assembly's. */
const MANIFESTS: readonly (readonly [string, boolean])[] = [
  [json({ version: "55.0.0", artifacts: { App: { type: "aws:cloudformation:stack" } } }), true],
  [json({ version: "55.0.0", artifacts: { Tree: { type: "cdk:tree" } } }), true],
  [json({ version: "55.0.0", artifacts: { Dev: { type: "cdk:cloud-assembly" } } }), false],
  [json({ name: "PWA", start_url: "/", icons: [] }), false],
  ["{", false],
];
const ASSEMBLY_TEXTS = new Set(MANIFESTS.filter(([, valid]) => valid).map(([text]) => text));

// Few names, so that siblings, nested assemblies and cdk.json meet often. "a-b" sorts before
// "a/x" in byte order, though a walk in name order reaches "a" first.
const segment = fc.constantFrom("a", "a-b", "cdk.out", "assembly-Prod", "node_modules", ".git");
const leaf = fc.oneof(
  fc.constantFrom(...MANIFESTS).map(([text]) => ["manifest.json", { kind: "file", text }] as const),
  fc
    .constantFrom("cdk.json", "tree.json", "App.template.json")
    .map((entry) => [entry, { kind: "file", text: "{}" }] as const),
  fc
    .constantFrom("manifest.json", "cdk.json", "a")
    .map((entry) => [entry, { kind: "other" }] as const),
  fc
    .constantFrom("cdk.out", "a", "node_modules", ".git")
    .map((entry) => [entry, { kind: "link" }] as const),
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
  };
}

/** The rules of #256 and #296, from every directory at once rather than by walking. */
function expected(root: Node): Discovery {
  const assemblies: FoundAssembly[] = [];
  const broken: string[] = [];
  const links: string[] = [];
  const holds = (node: Node, matches: (entry: string, text: string) => boolean) =>
    node.kind === "directory" &&
    node.entries.some(([entry, each]) => each.kind === "file" && matches(entry, each.text));
  const hasCdkJson = (node: Node) => holds(node, (entry) => entry === "cdk.json");
  const visit = (path: string, node: Node, parent: [string, Node] | undefined) => {
    if (node.kind !== "directory") return;
    const app = parent !== undefined && hasCdkJson(parent[1]) ? parent[0] : undefined;
    if (holds(node, (entry, text) => entry === "manifest.json" && ASSEMBLY_TEXTS.has(text))) {
      assemblies.push({ assembly: path, app: app ?? path });
      return;
    }
    if (
      holds(node, (entry, text) => entry === "manifest.json" && text === "{") &&
      (app !== undefined ||
        holds(node, (entry) => entry === "tree.json" || entry === "App.template.json"))
    ) {
      broken.push(child(path, "manifest.json"));
      return;
    }
    for (const [entry, each] of node.entries) {
      if (entry === "node_modules" || entry.startsWith(".")) continue;
      if (each.kind === "link" && hasCdkJson(node)) links.push(child(path, entry));
      visit(child(path, entry), each, [path, node]);
    }
  };
  visit(".", root, undefined);
  return {
    assemblies: assemblies.sort((a, b) => compare(a.assembly, b.assembly)),
    broken: broken.sort(compare),
    links: links.sort(compare),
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
  it("finds every assembly, broken manifest.json and link beside cdk.json outside node_modules, dot directories and other assemblies, sorted by path", () => {
    fc.assert(
      fc.property(trees(0), (root) => {
        const found = findAssemblies(treeOf(root));
        expect(found).toEqual(expected(root));
        const paths = found.assemblies.map(({ assembly }) => assembly);
        expect(paths).toEqual([...new Set(paths)].sort(compare));
      }),
    );
  });

  it("gives the same result, or the same unreadable directory, in any readdir order", () => {
    fc.assert(
      fc.property(trees(3), fc.boolean(), (root, rotate) => {
        const reorder = (entries: Listing) =>
          rotate ? [...entries.slice(1), ...entries.slice(0, 1)] : [...entries].reverse();
        expect(outcome(treeOf(root, reorder))).toEqual(outcome(treeOf(root)));
      }),
    );
  });
});
