import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LikeC4 } from "likec4";

export interface ParsedElement {
  readonly id: string;
  readonly kind: string;
  readonly title: string;
  readonly tags: readonly string[];
  readonly metadata: Record<string, unknown>;
}

/** Validates `.c4` text with LikeC4 and returns its elements sorted by id; throws on any LikeC4 error. */
export async function likec4Elements(c4: string): Promise<ParsedElement[]> {
  const dir = mkdtempSync(join(tmpdir(), "cdk-likec4-c4-"));
  try {
    writeFileSync(join(dir, "model.c4"), c4);
    const workspace = await LikeC4.fromWorkspace(dir);
    try {
      const errors = workspace.getErrors();
      if (errors.length > 0)
        throw new Error(`LikeC4 errors: ${JSON.stringify(errors.map((e) => e.message))}`);
      const model = await workspace.computedModel();
      return [...model.elements()]
        .sort((a, b) => (a.id < b.id ? -1 : 1))
        .map((element) => ({
          id: element.id,
          kind: element.kind,
          title: element.title,
          tags: [...element.tags],
          metadata: { ...element.getMetadata() },
        }));
    } finally {
      await workspace.dispose();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
