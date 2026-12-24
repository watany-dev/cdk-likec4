import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { asError, InputError } from "../core/index.js";

export function writeModel(out: string, model: string, shown = out): void {
  try {
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "model.c4"), model, "utf8");
  } catch (error) {
    const { code }: NodeJS.ErrnoException = asError(error);
    throw new InputError(
      `Cannot write model.c4 into the output directory ${shown} (${code}).`,
      "Pass a writable directory with --out; it is created if missing and must not be a file.",
    );
  }
}
