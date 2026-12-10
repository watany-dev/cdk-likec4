import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function writeModel(out: string, model: string): void {
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "model.c4"), model, "utf8");
}
