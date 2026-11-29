import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { emit } from "../core/emit.js";
import { InputError } from "../core/errors.js";
import { extract } from "../core/extract.js";
import { fold } from "../core/fold.js";
import { loadAssembly } from "./load.js";

export interface Io {
  /** Relative --assembly and --out resolve against this directory. */
  readonly cwd: string;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

const USAGE = "usage: cdk-likec4 gen [--assembly <dir>] --out <dir>";

function parseCli(argv: readonly string[]): { assembly: string; out: string } {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      options: { assembly: { type: "string", default: "cdk.out" }, out: { type: "string" } },
      allowPositionals: true,
    });
  } catch (error) {
    throw new InputError("invalid-input", `${(error as Error).message}\n${USAGE}`);
  }
  const { positionals, values } = parsed;
  if (positionals.length !== 1 || positionals[0] !== "gen")
    throw new InputError("invalid-input", USAGE);
  if (values.out === undefined)
    throw new InputError("invalid-input", `--out is required\n${USAGE}`);
  return { assembly: values.assembly, out: values.out };
}

/** `cdk-likec4 gen`: exit 0 on success, 2 on input or argument errors. */
export function main(argv: readonly string[], io: Io): number {
  try {
    const { assembly, out } = parseCli(argv);
    const text = emit(fold(extract(loadAssembly(resolve(io.cwd, assembly)))));
    const file = join(out, "model.c4");
    mkdirSync(resolve(io.cwd, out), { recursive: true });
    writeFileSync(resolve(io.cwd, file), text);
    io.stdout(`wrote ${file}\n`);
    return 0;
  } catch (error) {
    if (!(error instanceof InputError)) throw error;
    io.stderr(`cdk-likec4: ${error.message}\n`);
    return 2;
  }
}
