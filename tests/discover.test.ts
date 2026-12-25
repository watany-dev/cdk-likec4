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
  dirs: Record<string, readonly (readonly [string, Entry["kind"]])[]>,
  files: Record<string, string> = {},
): Tree {
  return {
    list: (path) => (dirs[path] ?? []).map(([name, kind]) => ({ name, kind })),
    read: (path) => files[path] ?? "",
    shown: (path) => path,
  };
}

const NOTHING = { assemblies: [], warnings: [] };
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

  it("takes as the app the nearest folder above that holds cdk.json as a file", () => {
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
      { assembly: "a/cdk.out", app: "." },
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
    expect(findAssemblies({ ...tree, read: () => MANIFEST })).toEqual(NOTHING);
  });

  const TRUNCATED = MANIFEST.slice(0, -1);
  const one = (
    dirs: Parameters<typeof memoryTree>[0],
    manifest: string,
    text: string,
  ): ReturnType<typeof findAssemblies> => findAssemblies(memoryTree(dirs, { [manifest]: text }));

  it.each(["tree.json", "App.template.json"])(
    "is an input error naming a manifest.json that is not JSON next to %s",
    (name) => {
      const entries = [
        ["manifest.json", "file"],
        [name, "file"],
        ["assembly-Dev", "directory"],
      ] as const;
      const find = () =>
        findAssemblies(
          memoryTree(
            {
              ".": [["asm", "directory"]],
              asm: entries,
              "asm/assembly-Dev": [["manifest.json", "file"]],
            },
            { "asm/manifest.json": TRUNCATED, "asm/assembly-Dev/manifest.json": MANIFEST },
          ),
        );
      expect(find).toThrow(InputError);
      expect(find).toThrow(/^asm\/manifest\.json is not valid JSON/);
    },
  );

  it("is an input error when a manifest.json that is not JSON is in a directory next to cdk.json", () => {
    const dirs = {
      ".": [
        ["cdk.json", "file"],
        ["cdk.out", "directory"],
      ],
      "cdk.out": [["manifest.json", "file"]],
    } as const;
    expect(() => one(dirs, "cdk.out/manifest.json", "")).toThrow(InputError);
  });

  it("names every manifest.json that is not JSON, sorted by path, in one input error", () => {
    const tree = memoryTree(
      {
        ".": [
          ["a", "directory"],
          ["a-b", "directory"],
          ["ok", "directory"],
        ],
        a: [
          ["cdk.json", "file"],
          ["cdk.out", "directory"],
        ],
        "a/cdk.out": [["manifest.json", "file"]],
        "a-b": [
          ["manifest.json", "file"],
          ["tree.json", "file"],
        ],
        ok: [["manifest.json", "file"]],
      },
      { "ok/manifest.json": MANIFEST },
    );
    const reason = "is not valid JSON (Unexpected end of JSON input).";
    expect(() => findAssemblies(tree)).toThrow(
      new InputError(
        `a-b/manifest.json ${reason}\na/cdk.out/manifest.json ${reason}`,
        "Re-run `cdk synth` in each app, or correct the file if it is not a cloud assembly's.",
      ),
    );
  });

  it("skips a manifest.json that is not JSON when nothing else says cloud assembly", () => {
    const dirs = {
      ".": [
        ["cdk.json", "file"],
        ["web", "directory"],
      ],
      web: [["public", "directory"]],
      "web/public": [
        ["manifest.json", "file"],
        ["template.json", "file"],
        ["tree.json", "directory"],
        ["App.template.json", "other"],
      ],
    } as const;
    expect(one(dirs, "web/public/manifest.json", TRUNCATED)).toEqual(NOTHING);
  });

  it("skips a manifest.json that is JSON but not an assembly's, next to cdk.json and tree.json", () => {
    const dirs = {
      ".": [
        ["cdk.json", "file"],
        ["public", "directory"],
      ],
      public: [
        ["manifest.json", "file"],
        ["tree.json", "file"],
      ],
    } as const;
    expect(one(dirs, "public/manifest.json", json({ name: "Web" }))).toEqual(NOTHING);
  });

  it("warns, sorted by path, of links next to cdk.json outside node_modules and dot directories", () => {
    const links = [
      ["cdk.json", "file"],
      ["cdk.out", "link"],
      ["node_modules", "link"],
      [".cache", "link"],
      ["other", "other"],
    ] as const;
    const tree = memoryTree({
      ".": [
        ["a", "directory"],
        ["a-b", "directory"],
        ["linked", "link"],
      ],
      a: [...links, ["sub", "directory"]],
      "a/sub": [["cdk.out", "link"]],
      "a-b": links,
    });
    const { assemblies, warnings } = findAssemblies({ ...tree, shown: (path) => `root/${path}` });
    expect(assemblies).toEqual([]);
    expect(warnings).toEqual([
      expect.stringMatching(/^root\/a-b\/cdk\.out is a symbolic link, .* --assembly\.$/),
      expect.stringMatching(/^root\/a\/cdk\.out is a symbolic link, .* --assembly\.$/),
    ]);
  });

  it("masks account IDs in the warning of a link", () => {
    const tree = memoryTree({
      ".": [["123456789012", "directory"]],
      "123456789012": [
        ["cdk.json", "file"],
        ["cdk.out", "link"],
      ],
    });
    expect(findAssemblies(tree).warnings).toEqual([
      expect.stringMatching(/^\*{12}\/cdk\.out is a symbolic link, /),
    ]);
  });

  it("names the first unreadable directory in byte order, whatever order readdir gives", () => {
    const failing = (order: readonly string[]): Tree => ({
      list: (path) => {
        if (path !== ".") throw new Error(path);
        return order.map((name) => ({ name, kind: "directory" }));
      },
      read: () => "",
      shown: (path) => path,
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

  it("is an input error, with the path under the root as given, when an assembly is truncated", () => {
    const truncated = join(dir, "truncated");
    file(join(truncated, "apps/staged/cdk.json"), "{}");
    cpSync(synthesized("stage-variants"), join(truncated, "apps/staged/cdk.out"), {
      recursive: true,
    });
    cpSync(synthesized("artifact-store"), join(truncated, "asm"), { recursive: true });
    const manifest = join(truncated, "apps/staged/cdk.out/manifest.json");
    writeFileSync(manifest, readFileSync(manifest, "utf8").slice(0, -10));
    expect(() => discoverAssemblies(truncated, "root")).toThrow(InputError);
    expect(() => discoverAssemblies(truncated, "root")).toThrow(
      /^root\/apps\/staged\/cdk\.out\/manifest\.json is not valid JSON .*\nFix: .*cdk synth/,
    );
  });

  it("warns of a cdk.out that links to an assembly, not of other links", () => {
    const linked = join(dir, "links");
    file(join(linked, "app/cdk.json"), "{}");
    mkdirSync(join(linked, "app/src"));
    symlinkSync(synthesized("artifact-store"), join(linked, "app/cdk.out"), "dir");
    symlinkSync(join(linked, "app/src"), join(linked, "app/lib"), "dir");
    symlinkSync(join(linked, "app/cdk.json"), join(linked, "app/config.json"));
    symlinkSync(join(linked, "missing"), join(linked, "app/dangling"));
    symlinkSync(join(linked, "app/loop"), join(linked, "app/loop"));
    expect(discoverAssemblies(linked, "root")).toEqual({
      assemblies: [],
      warnings: [expect.stringMatching(/^root\/app\/cdk\.out is a symbolic link, /)],
    });
  });

  it("finds nothing in a directory without assemblies", () => {
    expect(discoverAssemblies(join(root, "apps/web"))).toEqual(NOTHING);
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

  // root reads every directory, and so does chmod 000 on Windows, so only another user on POSIX sees EACCES.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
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
