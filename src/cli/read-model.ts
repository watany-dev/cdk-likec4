import { readFileSync } from "node:fs";
import { join } from "node:path";
import { InputError } from "../core/index.js";

/** The committed model.c4 in `out`, or undefined when it does not exist. */
export function readModel(out: string, shown = out): string | undefined {
  try {
    return readFileSync(join(out, "model.c4"), "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return undefined;
    throw new InputError(
      `Cannot read ${join(shown, "model.c4")} (${code}).`,
      "Pass the directory that holds the generated model.c4 with --out; model.c4 must be a file.",
    );
  }
}
