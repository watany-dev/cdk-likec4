import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { InputError } from "../core/index.js";

export function writeModel(out: string, model: string, shown = out): void {
  try {
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "model.c4"), model, "utf8");
  } catch (error) {
    throw new InputError(
      `Cannot write model.c4 into the output directory ${shown} (${(error as NodeJS.ErrnoException).code}).`,
      "Pass a writable directory with --out; it is created if missing and must not be a file.",
    );
  }
}
