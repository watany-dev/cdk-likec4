import { relative } from "node:path";
import { compare, InputError, maskAccountIds, oneLine } from "../core/index.js";
import { showPath } from "./show-path.js";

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
  // On Windows LikeC4 writes the drive letter in lower case.
  const lowerDrive = root.charAt(0).toLowerCase() + root.slice(1);
  const relativeTo = (message: string) =>
    message.replaceAll(root, () => shown).replaceAll(lowerDrive, () => shown);
  const silenced = LIKEC4_CONSOLE_METHODS.map((method) => [method, console[method]] as const);
  for (const [method] of silenced) console[method] = () => {};
  try {
    const workspace = await LikeC4.fromWorkspace(root);
    try {
      // Masked before the dedupe and the sort, which go by what check prints.
      const errors = workspace.getErrors().map((error) => ({
        file: maskAccountIds(showPath(shown, relative(root, error.sourceFsPath))),
        line: error.line + 1,
        message: maskAccountIds(oneLine(relativeTo(error.message))),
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
