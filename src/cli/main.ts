import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { firstDifferentLine, generate, InputError, maskAccountIds } from "../core/index.js";
import { loadAssembly } from "./load.js";
import { parseSharedGroupMode } from "../core/shared-sg.js";
import { readModel } from "./read-model.js";
import { validateWorkspace } from "./validate-workspace.js";
import { writeModel } from "./write.js";

export const USAGE = [
  "Usage: cdk-likec4 <gen|check> [--assembly <dir>] [--out <dir>]",
  "",
  "  gen               write model.c4 from the cloud assembly",
  "  check             exit 1 if model.c4 differs from what gen would write, or if a .c4 file",
  "                    in the parent of --out has LikeC4 errors; writes nothing",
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

const COMMANDS = ["gen", "check"] as const;
type Command = (typeof COMMANDS)[number];

function usageError(io: Io, message: string): number {
  io.stderr(`cdk-likec4: error: ${message}\n${USAGE}`);
  return 2;
}

function isCommand(value: string | undefined): value is Command {
  return COMMANDS.some((command) => command === value);
}

interface Paths {
  readonly assembly: string;
  readonly out: string;
}

async function check(io: Io, model: string, out: string, shown: Paths): Promise<number> {
  const file = join(shown.out, "model.c4");
  const committed = readModel(out, shown.out);
  const generated = Buffer.from(model);
  if (committed?.equals(generated)) {
    const workspaceRoot = dirname(out);
    const shownWorkspaceRoot = join(shown.out, "..");
    const errors = await validateWorkspace(workspaceRoot, shownWorkspaceRoot);
    if (errors.length === 0) {
      io.stdout(`${file} is up to date`);
      return 0;
    }
    io.stderr(
      maskAccountIds(
        [
          ...errors.map((error) => `cdk-likec4: ${error.file}:${error.line}: ${error.message}`),
          `Fix: Update the listed lines so the hand-written files reference only ids in ${file}.`,
        ].join("\n"),
      ),
    );
    return 1;
  }
  const cause =
    committed === undefined
      ? "does not exist."
      : `is out of date (first difference at line ${firstDifferentLine(committed.toString("latin1"), generated.toString("latin1"))}).`;
  io.stderr(
    maskAccountIds(
      `cdk-likec4: ${file} ${cause}\n` +
        `Fix: Run \`cdk-likec4 gen --assembly ${shown.assembly} --out ${shown.out}\` and commit the result.`,
    ),
  );
  return 1;
}

/** `cwd` resolves relative --assembly and --out; messages show the paths as given. */
export async function main(
  argv: readonly string[],
  io: Io = processIo,
  cwd = process.cwd(),
): Promise<number> {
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
  const [command] = positionals;
  if (positionals.length !== 1 || !isCommand(command))
    return usageError(
      io,
      `expected the command gen or check, got ${JSON.stringify(positionals.join(" "))}`,
    );
  try {
    const result = generate({
      ...loadAssembly(resolve(cwd, values.assembly), values.assembly),
      sharedGroups: parseSharedGroupMode(process.env["CDK_LIKEC4_SHARED_SG"]),
    });
    if (process.env["CDK_LIKEC4_SHARED_SG_REPORT"] !== undefined)
      for (const line of result.decisions ?? []) process.stderr.write(`shared-sg: ${line}\n`);
    for (const warning of result.warnings) io.stderr(`cdk-likec4: warning: ${warning}`);
    const out = resolve(cwd, values.out);
    if (command === "check") return await check(io, result.model, out, values);
    writeModel(out, result.model, values.out);
    io.stdout(`Wrote ${join(values.out, "model.c4")}`);
    return 0;
  } catch (error) {
    if (!(error instanceof InputError)) throw error;
    io.stderr(`cdk-likec4: error: ${maskAccountIds(error.message)}`);
    return 2;
  }
}
