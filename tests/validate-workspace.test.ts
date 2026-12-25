import { describe, expect, it, vi } from "vite-plus/test";
import { validateWorkspace } from "../src/cli/validate-workspace.js";

const workspace = vi.hoisted(() => ({
  errors: [] as { sourceFsPath: string; line: number; message: string }[],
  disposed: 0,
}));

vi.mock("likec4", () => ({
  LikeC4: {
    fromWorkspace: async () => ({
      getErrors: () => workspace.errors,
      dispose: async () => {
        workspace.disposed += 1;
      },
    }),
  },
}));

describe("validateWorkspace", () => {
  it("releases the LikeC4 workspace after reading its errors", async () => {
    workspace.errors = [{ sourceFsPath: "/w/views.c4", line: 2, message: "bad /w ref" }];
    workspace.disposed = 0;
    expect(await validateWorkspace("/w", "arch")).toEqual([
      { file: "arch/views.c4", line: 3, message: "bad arch ref" },
    ]);
    expect(workspace.disposed).toBe(1);
  });

  it("hides the root also where LikeC4 writes its Windows drive letter in lower case", async () => {
    workspace.errors = [
      { sourceFsPath: "views.c4", line: 0, message: "open 'c:\\w\\x.md', not 'C:\\w\\x.md'" },
    ];
    const [error] = await validateWorkspace("C:\\w", "arch");
    expect(error?.message).toBe("open 'arch\\x.md', not 'arch\\x.md'");
  });
});
