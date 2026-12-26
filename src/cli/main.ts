import { dirname, isAbsolute, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  asError,
  explainAssembly,
  firstDifferentLine,
  generate,
  generateFromPlan,
  InputError,
  maskAccountIds,
} from "../core/index.js";
import type { FoundAssembly } from "../core/index.js";
import { must } from "../core/must.js";
import { discoverAssemblies } from "./discover.js";
import { loadAssembly, loadPlan } from "./load.js";
import { loadConfig } from "./load-config.js";
import { readModel } from "./read-model.js";
import { showPath, slashed } from "./show-path.js";
import { validateWorkspace } from "./validate-workspace.js";
import { writeModel } from "./write.js";

export const USAGE = [
  "Usage: cdk-likec4 <gen|check> [--assembly <dir>] [--out <dir>] [--config <file>] [--verbose]",
  "       cdk-likec4 <gen|check> --root <dir> [--out <dir>] [--verbose]",
  "       cdk-likec4 <gen|check> --plan <file> [--out <dir>] [--config <file>] [--verbose]",
  "       cdk-likec4 explain <id> [<to>] [--assembly <dir>] [--config <file>]",
  "       cdk-likec4 explain <id> [<to>] --root <dir>",
  "",
  "  gen               write model.c4 from the cloud assembly",
  "  check             exit 1 if model.c4 differs from what gen would write, or if a .c4 file",
  "                    in the parent of --out has LikeC4 errors; writes nothing",
  "  explain <id>      print why an element, module or template resource is drawn, folded or",
  "                    hidden; <id> is a LikeC4 id, a construct path or a logical id",
  "  explain <from> <to>",
  "                    print the kind, via, confidence and evidence of the relation from <from>",
  "                    to <to>; '<from> -> <to>' as one argument works too",
  "  --assembly <dir>  cloud assembly to read (default: cdk.out)",
  "  --plan <file>     read a Terraform plan (`terraform show -json <plan file>`) instead of a cloud",
  "                    assembly; experimental",
  "  -r, --root <dir>  run gen or check for each cloud assembly under <dir>, in the folder of its",
  "                    app (the nearest folder above it that holds cdk.json, else the assembly),",
  "                    so --out and cdk-likec4.config.ts are the app's; prefixes each line with",
  "                    the app's folder; exits with the highest exit code. explain takes the",
  "                    one cloud assembly under <dir>, and prefixes no line",
  "  --out <dir>       directory for model.c4 (default: architecture/generated)",
  "  --config <file>   config file to read (default: cdk-likec4.config.ts if it exists)",
  "  --verbose         also list each warning that a summary line counts",
].join("\n");

export interface Io {
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
}

const processIo: Io = {
  stdout: (line) => process.stdout.write(`${line}\n`),
  stderr: (line) => process.stderr.write(`${line}\n`),
};

const COMMANDS = ["gen", "check", "explain"] as const;
type Command = (typeof COMMANDS)[number];

function usageError(io: Io, message: string): number {
  io.stderr(`cdk-likec4: error: ${message}\n${USAGE}`);
  return 2;
}

function isCommand(value: string | undefined): value is Command {
  return COMMANDS.some((command) => command === value);
}

const DEFAULT_ASSEMBLY = "cdk.out";
const DEFAULT_OUT = "architecture/generated";

/** `--name value` that POSIX sh splits back into the same option, a value with a leading dash as `--name=value`. */
function option(name: string, value: string): string {
  const path = slashed(value);
  const word = /^[\w./:-]+$/.test(path) ? path : `'${path.replaceAll("'", `'\\''`)}'`;
  return `--${name}${path.startsWith("-") ? "=" : " "}${word}`;
}

/** Prints an `InputError` as exit 2, and rethrows any other error instead of hiding it. */
async function exitOnInputError(io: Io, run: () => Promise<number>): Promise<number> {
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof InputError)) throw error;
    io.stderr(`cdk-likec4: error: ${maskAccountIds(error.message)}`);
    return 2;
  }
}

/** `fix` is the gen command, without `cdk-likec4`, that a stale model.c4 asks to run. */
async function check(
  io: Io,
  model: string,
  out: string,
  shownOut: string,
  fix: string,
): Promise<number> {
  const file = showPath(shownOut, "model.c4");
  const committed = readModel(out, shownOut);
  const generated = Buffer.from(model);
  if (committed?.equals(generated)) {
    const workspaceRoot = dirname(out);
    const shownWorkspaceRoot = showPath(shownOut, "..");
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
      `cdk-likec4: ${file} ${cause}\nFix: Run \`cdk-likec4 ${fix}\` and commit the result.`,
    ),
  );
  return 1;
}

interface Run {
  readonly command: Command;
  /** The ids that explain takes. */
  readonly args: readonly string[];
  readonly assembly: string;
  /** A Terraform plan to read instead of `assembly`. */
  readonly plan?: string | undefined;
  readonly out: string;
  readonly config: string | undefined;
  readonly verbose: boolean;
  /** The gen command that check names when model.c4 is stale. */
  readonly fix: string;
}

/** One app: `cwd` resolves the relative paths of `run`, and messages show them as given. */
function runApp(io: Io, cwd: string, run: Run): Promise<number> {
  return exitOnInputError(io, async () => {
    const config = await loadConfig(cwd, run.config);
    const assembly = () => loadAssembly(resolve(cwd, run.assembly), run.assembly);
    if (run.command === "explain") {
      for (const line of explainAssembly(assembly(), run.args, config)) io.stdout(line);
      return 0;
    }
    const result =
      run.plan === undefined
        ? generate(assembly(), config)
        : generateFromPlan(loadPlan(resolve(cwd, run.plan), run.plan), run.plan, config);
    const warnings = run.verbose
      ? [...result.warnings, ...result.unlisted].sort()
      : result.warnings;
    for (const warning of warnings) io.stderr(`cdk-likec4: warning: ${warning}`);
    const out = resolve(cwd, run.out);
    if (run.command === "check") return await check(io, result.model, out, run.out, run.fix);
    writeModel(out, result.model, run.out);
    io.stdout(`Wrote ${showPath(run.out, "model.c4")}`);
    return 0;
  });
}

const prefixed = (prefix: string, write: (line: string) => void) => (text: string) =>
  write(
    text
      .split("\n")
      .map((line) => `${prefix}${line}`)
      .join("\n"),
  );

/** The cloud assemblies under `root`, at least one. Prints the warnings of the search. */
function assembliesUnder(io: Io, cwd: string, root: string): readonly FoundAssembly[] {
  const { assemblies, warnings } = discoverAssemblies(resolve(cwd, root), root);
  for (const warning of warnings) io.stderr(`cdk-likec4: warning: ${warning}`);
  if (assemblies.length === 0)
    throw new InputError(
      `Found no cloud assembly under ${root}.`,
      "Run `cdk synth` in each CDK app under it first, or pass with --root the folder that holds them.",
    );
  return assemblies;
}

type RootRun = Omit<Run, "assembly" | "config">;

/** Runs `run` in the folder of the app, as if run there with --assembly. */
function runFound(
  io: Io,
  cwd: string,
  root: string,
  { app, assembly }: FoundAssembly,
  run: RootRun,
): Promise<number> {
  return runApp(io, resolve(cwd, root, app), {
    ...run,
    assembly: slashed(relative(app, assembly)) || ".",
    config: undefined,
  });
}

/**
 * Runs explain for the one cloud assembly under `root`. Its lines name no app, so they are the ones
 * that explain prints with --assembly in the app's folder.
 */
function explainRoot(io: Io, cwd: string, root: string, run: RootRun): Promise<number> {
  return exitOnInputError(io, async () => {
    const found = assembliesUnder(io, cwd, root);
    if (found.length > 1) {
      const list = found.map(
        ({ app, assembly }) => `${showPath(root, assembly)} (app ${showPath(root, app)})`,
      );
      throw new InputError(
        `explain reads one cloud assembly, but found ${found.length} under ${root}: ${list.join(", ")}.`,
        "Pass one app's folder with --root, or one of the cloud assemblies with --assembly.",
      );
    }
    return await runFound(io, cwd, root, must(found[0]), run);
  });
}

/**
 * Runs `run` for each cloud assembly under `root`, in the folder of its app, as if run there with
 * --assembly, and exits with the highest exit code. Each line names the app, unless `root` is it.
 */
function runRoot(io: Io, cwd: string, root: string, run: RootRun): Promise<number> {
  return exitOnInputError(io, async () => {
    const found = assembliesUnder(io, cwd, root);
    const byOut = new Map<string, { readonly shown: string; readonly assemblies: string[] }>();
    for (const { app, assembly } of found) {
      const out = resolve(cwd, root, app, run.out);
      const shown = isAbsolute(run.out) ? run.out : showPath(root, app, run.out);
      const same = byOut.get(out) ?? { shown, assemblies: [] };
      same.assemblies.push(showPath(root, assembly));
      byOut.set(out, same);
    }
    for (const { shown, assemblies } of byOut.values())
      if (assemblies.length > 1)
        throw new InputError(
          `The cloud assemblies ${assemblies.join(", ")} would all write ${showPath(shown, "model.c4")}.`,
          "Keep one cloud assembly per app under --root, or pass each with --assembly and its own --out.",
        );
    let code = 0;
    for (const each of found) {
      const prefix = each.app === "." ? "" : maskAccountIds(`${each.app}: `);
      const appIo = { stdout: prefixed(prefix, io.stdout), stderr: prefixed(prefix, io.stderr) };
      code = Math.max(code, await runFound(appIo, cwd, root, each, run));
    }
    return code;
  });
}

/** `cwd` resolves relative --assembly, --out and --root; messages show the paths as given. */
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
        assembly: { type: "string" },
        plan: { type: "string" },
        root: { type: "string", short: "r" },
        out: { type: "string" },
        config: { type: "string" },
        verbose: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (error) {
    return usageError(io, asError(error).message);
  }
  const { values, positionals } = parsed;
  if (values.help) {
    io.stdout(USAGE);
    return 0;
  }
  const [command, ...args] = positionals;
  if (!isCommand(command) || (command !== "explain" && args.length > 0))
    return usageError(
      io,
      `expected the command gen, check or explain, got ${JSON.stringify(positionals.join(" "))}`,
    );
  if (command === "explain" && (args.length === 0 || args.length > 2))
    return usageError(
      io,
      `explain takes an id, or the two ends of a relation, got ${args.length} arguments`,
    );
  const out = values.out ?? DEFAULT_OUT;
  const { root, plan, config, verbose } = values;
  if (plan !== undefined) {
    if (command === "explain") return usageError(io, "explain does not read a --plan yet");
    for (const name of ["assembly", "root"] as const)
      if (values[name] !== undefined)
        return usageError(io, `--plan and --${name} cannot be used together`);
  }
  if (root === undefined) {
    const assembly = values.assembly ?? DEFAULT_ASSEMBLY;
    const source = plan === undefined ? option("assembly", assembly) : option("plan", plan);
    const fix = `gen ${source} ${option("out", out)}${config === undefined ? "" : ` ${option("config", config)}`}`;
    return runApp(io, cwd, { command, args, assembly, plan, out, config, verbose, fix });
  }
  // The config's ids are an app's construct paths, so one file cannot serve every app under --root.
  for (const [name, given] of [
    ["assembly", values.assembly],
    ["config", config],
  ] as const)
    if (given !== undefined) return usageError(io, `--root and --${name} cannot be used together`);
  const fix = `gen ${option("root", root)}${values.out === undefined ? "" : ` ${option("out", out)}`}`;
  const run = { command, args, out, verbose, fix };
  return command === "explain" ? explainRoot(io, cwd, root, run) : runRoot(io, cwd, root, run);
}
