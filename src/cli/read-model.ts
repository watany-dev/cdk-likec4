import { readFileSync } from "node:fs";
import { join } from "node:path";
import { asError, InputError } from "../core/index.js";
import { showPath } from "./show-path.js";

export function readModel(out: string, shown = out): Buffer | undefined {
  try {
    return readFileSync(join(out, "model.c4"));
  } catch (error) {
    const { code }: NodeJS.ErrnoException = asError(error);
    if (code === "ENOENT") return undefined;
    throw new InputError(
      `Cannot read ${showPath(shown, "model.c4")} (${code}).`,
      "Pass the directory that holds the generated model.c4 with --out; model.c4 must be a file.",
    );
  }
}
