import { join, relative, sep } from "node:path";
import { compare, InputError, oneLine } from "../core/index.js";

export interface WorkspaceError {
  readonly file: string;
  readonly line: number;
  readonly message: string;
}

async function loadLikeC4() {
  try {
    return (await import("likec4")).LikeC4;
  } catch {
    throw new InputError(
      "Cannot load the likec4 package, which check uses to read the hand-written files.",
      "Install it next to cdk-likec4 with `npm i -D likec4`.",
    );
  }
}

const LIKEC4_CONSOLE_METHODS = ["debug", "error", "info", "log", "warn"] as const;

export async function validateWorkspace(
  root: string,
  shown: string,
): Promise<readonly WorkspaceError[]> {
  const LikeC4 = await loadLikeC4();
  const silenced = LIKEC4_CONSOLE_METHODS.map((method) => [method, console[method]] as const);
  for (const [method] of silenced) console[method] = () => {};
  try {
    const workspace = await LikeC4.fromWorkspace(root, { logger: false });
    try {
      const errors = workspace.getErrors().map((error) => ({
        file: join(shown, relative(root, error.sourceFsPath)).replaceAll(sep, "/"),
        line: error.line + 1,
        message: oneLine(error.message.replaceAll(root, shown)),
      }));
      const unique = new Map(
        errors.map((error) => [`${error.file}:${error.line}:${error.message}`, error]),
      );
      return [...unique.values()].sort(
        (a, b) => compare(a.file, b.file) || a.line - b.line || compare(a.message, b.message),
      );
    } finally {
      await workspace.dispose();
    }
  } finally {
    for (const [method, write] of silenced) console[method] = write;
  }
}
