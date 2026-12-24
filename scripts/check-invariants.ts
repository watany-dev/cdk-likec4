import { readFileSync, readdirSync } from "node:fs";
import ts from "typescript";

const DISABLING = new Set(["skip", "todo", "skipIf", "runIf"]);

interface Row {
  readonly id: string;
  readonly active: boolean;
}
interface Title {
  readonly text: string;
  readonly proves: boolean;
}

/** The rows of the invariant table, in order. A number out of use keeps a 廃止 or 欠番 row. */
export function documentedRows(doc: string): Row[] {
  return [...doc.matchAll(/^\|\s*(INV-\d+)\s*\|\s*(廃止|欠番)?/gm)].map((match) => ({
    id: match[1]!,
    active: match[2] === undefined,
  }));
}

/** `describe.skip.each(rows)` → `{ root: "describe", modifiers: ["each", "skip"] }`. */
function calleeOf(call: ts.CallExpression): { root: string | undefined; modifiers: string[] } {
  const modifiers: string[] = [];
  let node: ts.Expression = call.expression;
  for (;;) {
    if (ts.isPropertyAccessExpression(node)) {
      modifiers.push(node.name.text);
      node = node.expression;
    } else if (ts.isCallExpression(node)) node = node.expression;
    else if (ts.isTaggedTemplateExpression(node)) node = node.tag;
    else return { root: ts.isIdentifier(node) ? node.text : undefined, modifiers };
  }
}

/** `it("…", { skip: true }, …)`. Any value but a literal `false` counts as disabling. */
function hasDisablingOption(call: ts.CallExpression): boolean {
  return call.arguments.some(
    (argument) =>
      ts.isObjectLiteralExpression(argument) &&
      argument.properties.some(
        (property) =>
          property.name !== undefined &&
          (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) &&
          DISABLING.has(property.name.text) &&
          !(
            ts.isPropertyAssignment(property) &&
            property.initializer.kind === ts.SyntaxKind.FalseKeyword
          ),
      ),
  );
}

/**
 * The titles of the describe/it/test calls. `proves` holds only for a plain `it` that nothing
 * around it disables. The source is parsed, so comments and strings are never taken for tests.
 */
function testTitles(source: string): Title[] {
  const titles: Title[] = [];
  const visit = (node: ts.Node, disabled: boolean): void => {
    let inner = disabled;
    if (ts.isCallExpression(node)) {
      const { root, modifiers } = calleeOf(node);
      if (root === "describe" || root === "it" || root === "test") {
        inner ||= modifiers.some((name) => DISABLING.has(name)) || hasDisablingOption(node);
        const title = node.arguments[0];
        if (title !== undefined && ts.isStringLiteralLike(title))
          titles.push({
            text: title.text,
            proves: root === "it" && ts.isIdentifier(node.expression) && !inner,
          });
      }
    }
    ts.forEachChild(node, (child) => visit(child, inner));
  };
  visit(ts.createSourceFile("tests.ts", source, ts.ScriptTarget.Latest), false);
  return titles;
}

const idsIn = (text: string): string[] => text.match(/\bINV-\d+\b/g) ?? [];

export function checkTrace(doc: string, tests: string): number {
  const rows = documentedRows(doc);
  const active = rows.filter((row) => row.active).map((row) => row.id);
  if (active.length === 0) throw new Error("No invariants documented");

  const documented = new Set(rows.map((row) => row.id));
  const last = Math.max(...rows.map((row) => Number(row.id.slice("INV-".length))));
  const numbered = Array.from({ length: last }, (_, index) => `INV-${index + 1}`);
  const titles = testTitles(tests);
  const proven = new Set(titles.filter((title) => title.proves).flatMap(({ text }) => idsIn(text)));
  const named = titles.flatMap(({ text }) => idsIn(text));

  const problems = [
    {
      problem: "Duplicate rows",
      ids: rows.map((row) => row.id).filter((id, index, ids) => ids.indexOf(id) !== index),
    },
    {
      problem: "Missing rows",
      ids: [...numbered, ...idsIn(doc)].filter((id) => !documented.has(id)),
    },
    {
      problem: "Test titles name IDs that are not active",
      ids: named.filter((id) => !active.includes(id)),
    },
    { problem: "Missing PBT test titles", ids: active.filter((id) => !proven.has(id)) },
  ]
    .filter(({ ids }) => ids.length > 0)
    .map(({ problem, ids }) => `${problem}: ${[...new Set(ids)].join(", ")}`);
  if (problems.length > 0) throw new Error(problems.join("\n"));
  return active.length;
}

if (process.argv[1]?.endsWith("check-invariants.ts")) {
  const doc = readFileSync("docs/invariants.md", "utf8");
  const tests = readdirSync("tests")
    .filter((file) => file.endsWith(".pbt.test.ts"))
    .map((file) => readFileSync(`tests/${file}`, "utf8"))
    .join("\n");
  console.log(
    `Invariant trace: ${checkTrace(doc, tests)} active documented IDs have PBT test titles.`,
  );
}
