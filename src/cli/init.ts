import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { asError, InputError } from "../core/index.js";
import { CONFIG_FILE } from "./load-config.js";
import { showPath } from "./show-path.js";

const CONFIG = `import { defineConfig } from "cdk-likec4";

// gen, check and explain read this file. Uncomment what you need. A key that names nothing in the
// cloud assembly is an error.
export default defineConfig({
  // New ids, by the cdkPath of a stack or an element in model.c4.
  // rename: { "ApiStack/Orders": "orderTable" },
  // Titles and descriptions, by the id in model.c4 after rename.
  // title: { "apiStack.orderTable": "Order table" },
  // describe: { "apiStack.handler": "Accepts orders" },
  // The lowest confidence of the relations to draw: "low", "medium" (the default) or "high".
  // relations: { minConfidence: "high" },
});
`;

const CONTEXT = `// The people and systems outside the CDK app, and their relations to the elements of model.c4.
// Reference those elements by id. check fails when an id is gone. gen never writes this file.

// specification {
//   element actor {
//     style {
//       shape person
//     }
//   }
//   element external
// }
//
// model {
//   customer = actor 'Customer'
//   payments = external 'Payment service'
//
//   customer -> apiStack.handler 'places orders'
//   apiStack.handler -> payments 'charges'
// }
`;

const VIEWS = `// The views of your team, next to the ones that gen writes to model.c4. Give each a name that
// model.c4 does not use. check fails when an id is gone. gen never writes this file.

// views {
//   view orders {
//     title 'Orders'
//     include
//       apiStack.handler,
//       apiStack.handler -> *,
//       * -> apiStack.handler
//   }
// }
`;

const errorCode = (error: unknown): string | undefined => {
  const { code }: NodeJS.ErrnoException = asError(error);
  return code;
};

/** Whether it wrote `file`: false, and the file as it was, if the path exists. */
function writeNew(file: string, text: string): boolean {
  try {
    writeFileSync(file, text, { encoding: "utf8", flag: "wx" });
    return true;
  } catch (error) {
    if (errorCode(error) === "EEXIST") return false;
    throw error;
  }
}

/** Writes the files of a new setup that do not exist yet: the config, and the .c4 files beside `out`. */
export function writeScaffold(cwd: string, out: string, print: (line: string) => void): void {
  const report = (shown: string, wrote: boolean) =>
    print(wrote ? `Wrote ${shown}` : `Kept ${shown}, which already exists`);
  let wrote: boolean;
  try {
    wrote = writeNew(resolve(cwd, CONFIG_FILE), CONFIG);
  } catch (error) {
    throw new InputError(
      `Cannot write ${CONFIG_FILE} into the working directory (${errorCode(error)}).`,
      "Run init in a writable directory, the one where you run gen and check.",
    );
  }
  report(CONFIG_FILE, wrote);
  const workspace = dirname(resolve(cwd, out));
  for (const [name, text] of [
    ["context.c4", CONTEXT],
    ["views.c4", VIEWS],
  ] as const) {
    try {
      mkdirSync(workspace, { recursive: true });
      wrote = writeNew(resolve(workspace, name), text);
    } catch (error) {
      throw new InputError(
        `Cannot write ${name} into ${showPath(out, "..")}, the parent of --out (${errorCode(error)}).`,
        "Pass with --out a directory whose parent is writable; the parent is created if missing " +
          "and must not be a file.",
      );
    }
    report(showPath(out, "..", name), wrote);
  }
}
