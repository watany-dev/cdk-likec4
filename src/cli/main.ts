/** `cdk-likec4 gen`: exit 0 on success, 2 on input or usage errors (spec §8). */
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { generate, InputError, maskAccountIds } from "../core/index.js";
import { loadAssembly } from "./load.js";
import { writeModel } from "./write.js";

export const USAGE = [
  "Usage: cdk-likec4 gen [--assembly <dir>] [--out <dir>]",
  "",
  "  --assembly <dir>  cloud assembly to read (default: cdk.out)",
  "  --out <dir>       directory for model.c4 (default: architecture/generated)",
].join("\n");

export interface Io {
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
}

const processIo: Io = {
  stdout: (line) => process.stdout.write(`${line}\n`),
  stderr: (line) => process.stderr.write(`${line}\n`),
};

function usageError(io: Io, message: string): number {
  io.stderr(`cdk-likec4: error: ${message}\n${USAGE}`);
  return 2;
}

/** `cwd` resolves relative --assembly and --out; messages show the paths as given. */
export function main(argv: readonly string[], io: Io = processIo, cwd = process.cwd()): number {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        assembly: { type: "string", default: "cdk.out" },
        out: { type: "string", default: "architecture/generated" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (error) {
    return usageError(io, (error as Error).message);
  }
  const { values, positionals } = parsed;
  if (values.help) {
    io.stdout(USAGE);
    return 0;
  }
  if (positionals.length !== 1 || positionals[0] !== "gen")
    return usageError(io, `expected the command gen, got ${JSON.stringify(positionals.join(" "))}`);
  try {
    const result = generate(loadAssembly(resolve(cwd, values.assembly), values.assembly));
    for (const warning of result.warnings) io.stderr(`cdk-likec4: warning: ${warning}`);
    writeModel(resolve(cwd, values.out), result.model, values.out);
    io.stdout(`Wrote ${join(values.out, "model.c4")}`);
    return 0;
  } catch (error) {
    if (!(error instanceof InputError)) throw error;
    io.stderr(`cdk-likec4: error: ${maskAccountIds(error.message)}`);
    return 2;
  }
}
