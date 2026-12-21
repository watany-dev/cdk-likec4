import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, inject, it } from "vite-plus/test";
import { discoverAssemblies } from "../src/cli/discover.js";
import { findAssemblies, InputError, isAssemblyManifest } from "../src/core/index.js";
import type { Entry, Tree } from "../src/core/index.js";

const dir = mkdtempSync(join(tmpdir(), "cdk-likec4-discover-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const synthesized = (name: string) => join(inject("assemblies"), name);

function file(path: string, text: string) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
}

const json = (value: unknown) => JSON.stringify(value);
const stack = { type: "aws:cloudformation:stack" };

describe("isAssemblyManifest", () => {
  it.each([
    ["a stack artifact", { version: "55.0.0", artifacts: { App: stack } }],
    ["a tree artifact", { version: "55.0.0", artifacts: { Tree: { type: "cdk:tree" } } }],
    [
      "a stack artifact among others",
      { version: "1", artifacts: { a: { type: "cdk:asset-manifest" }, b: 1, c: stack } },
    ],
  ])("accepts a manifest with %s", (_, manifest) => {
    expect(isAssemblyManifest(json(manifest))).toBe(true);
  });

  it.each([
    ["text that is not JSON", "{"],
    ["a PWA manifest", json({ name: "App", start_url: "/", icons: [] })],
    ["an array", json([{ version: "1", artifacts: { App: stack } }])],
    ["null", "null"],
    ["a version that is a number", json({ version: 55, artifacts: { App: stack } })],
    ["no version", json({ artifacts: { App: stack } })],
    ["no artifacts", json({ version: "55.0.0" })],
    ["artifacts as an array", json({ version: "55.0.0", artifacts: [stack] })],
    ["artifacts as null", json({ version: "55.0.0", artifacts: null })],
    ["no artifacts of a stack or tree", json({ version: "55.0.0", artifacts: {} })],
    [
      "only nested assemblies and asset manifests",
      json({
        version: "55.0.0",
        artifacts: { a: { type: "cdk:cloud-assembly" }, b: { type: "cdk:asset-manifest" } },
      }),
    ],
    ["artifacts that are not objects", json({ version: "55.0.0", artifacts: { a: "cdk:tree" } })],
  ])("rejects %s", (_, text) => {
    expect(isAssemblyManifest(text)).toBe(false);
  });
});

/** A tree from `path -> entries` and `path -> text`, the root as `.`. */
function memoryTree(
  dirs: Record<string, readonly [string, Entry["kind"]][]>,
  files: Record<string, string> = {},
): Tree {
  return {
    list: (path) => (dirs[path] ?? []).map(([name, kind]) => ({ name, kind })),
    read: (path) => files[path] ?? "",
  };
}

const MANIFEST = json({ version: "55.0.0", artifacts: { App: stack } });

describe("findAssemblies", () => {
  it("gives the root itself as its own app when the root is an assembly", () => {
    const tree = memoryTree(
      {
        ".": [
          ["manifest.json", "file"],
          ["cdk.json", "file"],
          ["assembly-Prod", "directory"],
        ],
      },
      { "manifest.json": MANIFEST, "assembly-Prod/manifest.json": MANIFEST },
    );
    expect(findAssemblies(tree).assemblies).toEqual([{ assembly: ".", app: "." }]);
  });

  it("takes the parent as the app only when the parent holds cdk.json as a file", () => {
    const tree = memoryTree(
      {
        ".": [
          ["cdk.json", "file"],
          ["cdk.out", "directory"],
          ["a", "directory"],
          ["b", "directory"],
        ],
        "cdk.out": [["manifest.json", "file"]],
        a: [
          ["cdk.json", "directory"],
          ["cdk.out", "directory"],
        ],
        "a/cdk.out": [["manifest.json", "file"]],
        b: [["x", "directory"]],
        "b/x": [
          ["cdk.json", "file"],
          ["build", "directory"],
        ],
        "b/x/build": [
          ["cdk.json", "file"],
          ["cdk.out", "directory"],
        ],
        "b/x/build/cdk.out": [["manifest.json", "file"]],
      },
      {
        "cdk.out/manifest.json": MANIFEST,
        "a/cdk.out/manifest.json": MANIFEST,
        "b/x/build/cdk.out/manifest.json": MANIFEST,
      },
    );
    expect(findAssemblies(tree).assemblies).toEqual([
      { assembly: "a/cdk.out", app: "a/cdk.out" },
      { assembly: "b/x/build/cdk.out", app: "b/x/build" },
      { assembly: "cdk.out", app: "." },
    ]);
  });

  it("sorts by path in byte order, not in the order the walk reaches them", () => {
    const tree = memoryTree(
      {
        ".": [
          ["a", "directory"],
          ["a-b", "directory"],
        ],
        a: [["cdk.out", "directory"]],
        "a/cdk.out": [["manifest.json", "file"]],
        "a-b": [["manifest.json", "file"]],
      },
      { "a/cdk.out/manifest.json": MANIFEST, "a-b/manifest.json": MANIFEST },
    );
    expect(findAssemblies(tree).assemblies.map(({ assembly }) => assembly)).toEqual([
      "a-b",
      "a/cdk.out",
    ]);
  });

  it("does not read a manifest.json that is not a file", () => {
    const tree = memoryTree({ ".": [["manifest.json", "other"]] });
    expect(findAssemblies({ ...tree, read: () => MANIFEST }).assemblies).toEqual([]);
  });

  it.each<[string, readonly [string, Entry["kind"]][], readonly [string, Entry["kind"]][]]>([
    ["tree.json beside it", [], [["tree.json", "file"]]],
    ["a template beside it", [], [["App.template.json", "file"]]],
    ["cdk.json in the parent", [["cdk.json", "file"]], []],
  ])(
    "reports a manifest.json that is not JSON with %s, and not its Stages",
    (_, beside, inside) => {
      const tree = memoryTree(
        {
          ".": [["cdk.out", "directory"], ...beside],
          "cdk.out": [["manifest.json", "file"], ["assembly-Dev", "directory"], ...inside],
          "cdk.out/assembly-Dev": [["manifest.json", "file"]],
        },
        { "cdk.out/manifest.json": "{", "cdk.out/assembly-Dev/manifest.json": MANIFEST },
      );
      expect(findAssemblies(tree)).toEqual({
        assemblies: [],
        broken: ["cdk.out/manifest.json"],
        links: [],
      });
    },
  );

  it.each<[string, string, readonly [string, Entry["kind"]][]]>([
    [
      "is not JSON, with no file of an assembly near it",
      "{",
      [
        ["tree.json", "directory"],
        ["App.template.json", "other"],
        ["App.template.json.bak", "file"],
        ["cdk.json", "file"],
      ],
    ],
    ["is another kind of JSON, even beside tree.json", "null", [["tree.json", "file"]]],
  ])("passes over a manifest.json that %s", (_, text, inside) => {
    const tree = memoryTree(
      {
        ".": [["web", "directory"]],
        web: [["manifest.json", "file"], ["cdk.out", "directory"], ...inside],
        "web/cdk.out": [["manifest.json", "file"]],
      },
      { "web/manifest.json": text, "web/cdk.out/manifest.json": MANIFEST },
    );
    const { assemblies, broken } = findAssemblies(tree);
    expect(assemblies.map(({ assembly }) => assembly)).toEqual(["web/cdk.out"]);
    expect(broken).toEqual([]);
  });

  it("reports every broken manifest.json, sorted by path", () => {
    const cdkOut: readonly [string, Entry["kind"]][] = [["cdk.out", "directory"]];
    const broken: readonly [string, Entry["kind"]][] = [
      ["manifest.json", "file"],
      ["tree.json", "file"],
    ];
    const tree = memoryTree({
      ".": [
        ["a", "directory"],
        ["a-b", "directory"],
      ],
      a: cdkOut,
      "a/cdk.out": broken,
      "a-b": broken,
    });
    expect(findAssemblies(tree).broken).toEqual(["a-b/manifest.json", "a/cdk.out/manifest.json"]);
  });

  it("reports links beside a cdk.json, sorted by path, except those it would not search", () => {
    const tree = memoryTree({
      ".": [
        ["a", "directory"],
        ["a-b", "directory"],
        ["cdk.out", "link"],
      ],
      a: [
        ["cdk.json", "file"],
        ["cdk.out", "link"],
        ["node_modules", "link"],
        [".cache", "link"],
        ["README.md", "other"],
      ],
      "a-b": [
        ["cdk.json", "file"],
        ["cdk.out", "link"],
      ],
    });
    expect(findAssemblies(tree)).toEqual({
      assemblies: [],
      broken: [],
      links: ["a-b/cdk.out", "a/cdk.out"],
    });
  });

  it("names the first unreadable directory in byte order, whatever order readdir gives", () => {
    const failing = (order: readonly string[]): Tree => ({
      list: (path) => {
        if (path !== ".") throw new Error(path);
        return order.map((name) => ({ name, kind: "directory" }));
      },
      read: () => "",
    });
    expect(() => findAssemblies(failing(["b", "a"]))).toThrow(/^a$/);
    expect(() => findAssemblies(failing(["a", "b"]))).toThrow(/^a$/);
  });
});

describe("discoverAssemblies", () => {
  const root = join(dir, "monorepo");
  file(join(root, "apps/plain/cdk.json"), "{}");
  cpSync(synthesized("artifact-store"), join(root, "apps/plain/cdk.out"), { recursive: true });
  file(join(root, "apps/staged/cdk.json"), "{}");
  cpSync(synthesized("stage-variants"), join(root, "apps/staged/cdk.out"), { recursive: true });
  cpSync(synthesized("multi-stack"), join(root, "asm/multi"), { recursive: true });
  file(join(root, "apps/web/public/manifest.json"), json({ name: "Web", start_url: "/" }));
  file(join(root, "apps/web/public/broken/manifest.json"), "{");
  cpSync(synthesized("artifact-store"), join(root, "node_modules/pkg/cdk.out"), {
    recursive: true,
  });
  cpSync(synthesized("artifact-store"), join(root, ".cache/cdk.out"), { recursive: true });
  symlinkSync(join(root, "apps/plain"), join(root, "linked"), "dir");
  symlinkSync(join(root, "apps/plain/cdk.out/manifest.json"), join(root, "apps/web/manifest.json"));

  it("finds each app once, not the Stage assemblies, node_modules, dot directories or links", () => {
    expect(discoverAssemblies(root).assemblies).toEqual([
      { assembly: "apps/plain/cdk.out", app: "apps/plain" },
      { assembly: "apps/staged/cdk.out", app: "apps/staged" },
      { assembly: "asm/multi", app: "asm/multi" },
    ]);
  });

  it("finds the root when the root is an assembly", () => {
    expect(discoverAssemblies(join(root, "apps/staged/cdk.out")).assemblies).toEqual([
      { assembly: ".", app: "." },
    ]);
  });

  it("finds nothing in a directory without assemblies", () => {
    expect(discoverAssemblies(join(root, "apps/web"))).toEqual({ assemblies: [], warnings: [] });
  });

  it("is an input error naming every truncated manifest.json of an assembly", () => {
    const broken = join(dir, "broken");
    cpSync(join(root, "apps"), join(broken, "apps"), { recursive: true });
    for (const app of ["staged", "plain"]) {
      const manifest = join(broken, "apps", app, "cdk.out/manifest.json");
      writeFileSync(manifest, readFileSync(manifest, "utf8").slice(0, 100));
    }
    expect(() => discoverAssemblies(broken, "root")).toThrow(InputError);
    expect(() => discoverAssemblies(broken, "root")).toThrow(
      /^Not valid JSON: root\/apps\/plain\/cdk\.out\/manifest\.json, root\/apps\/staged\/cdk\.out\/manifest\.json\.\nFix: Re-run `cdk synth`/,
    );
  });

  it("warns of a linked cdk.out beside cdk.json, not of links to files or to nothing", () => {
    const app = join(dir, "links/123456789012");
    file(join(app, "cdk.json"), "{}");
    symlinkSync(join(root, "apps/plain/cdk.out"), join(app, "cdk.out"), "dir");
    symlinkSync(join(app, "cdk.json"), join(app, "linked.json"));
    symlinkSync(join(dir, "nowhere"), join(app, "dangling"));
    expect(discoverAssemblies(join(dir, "links"), "root")).toEqual({
      assemblies: [],
      warnings: [
        "root/************/cdk.out is a symbolic link to a directory, so it was not searched for a cloud assembly.",
      ],
    });
  });

  it("is an input error, with the root as given, when the root cannot be read", () => {
    expect(() => discoverAssemblies(join(dir, "missing"), "missing")).toThrow(InputError);
    expect(() => discoverAssemblies(join(dir, "missing"), "missing")).toThrow(
      /^Cannot read missing \(ENOENT\)\.\nFix: .*--root/,
    );
    expect(() => discoverAssemblies(join(root, "apps/plain/cdk.json"), "cdk.json")).toThrow(
      /^Cannot read cdk\.json \(ENOTDIR\)\./,
    );
  });

  // root reads every directory, so only a run as another user sees EACCES.
  it.skipIf(process.getuid?.() === 0)(
    "is an input error naming the unreadable directory or manifest.json under the root",
    () => {
      const locked = join(dir, "locked");
      file(join(locked, "a/secret/x"), "");
      cpSync(synthesized("artifact-store"), join(locked, "b/cdk.out"), { recursive: true });
      chmodSync(join(locked, "a/secret"), 0o000);
      try {
        expect(() => discoverAssemblies(locked, "root")).toThrow(
          /^Cannot read root\/a\/secret \(EACCES\)\./,
        );
      } finally {
        chmodSync(join(locked, "a/secret"), 0o755);
      }
      chmodSync(join(locked, "b/cdk.out/manifest.json"), 0o000);
      try {
        expect(() => discoverAssemblies(join(locked, "b"), "b")).toThrow(
          /^Cannot read b\/cdk\.out\/manifest\.json \(EACCES\)\./,
        );
      } finally {
        chmodSync(join(locked, "b/cdk.out/manifest.json"), 0o644);
      }
    },
  );
});
