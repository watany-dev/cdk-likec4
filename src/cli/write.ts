/** Emitter I/O: writes the generated text as-is (LF only, no BOM). */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function writeModel(out: string, model: string): string {
  mkdirSync(out, { recursive: true });
  const file = join(out, "model.c4");
  writeFileSync(file, model, "utf8");
  return file;
}
