import { tmpdir } from "node:os";
import { LikeC4 } from "likec4";
import { afterEach, expect } from "vite-plus/test";
import { generate as generateUnchecked } from "../src/core/index.js";

/**
 * Rules every `generate` output follows, whatever the input. The PBTs import `generate` from here, so
 * each generated assembly is also checked against them. The answers come from the spec, not from src.
 */

type Args = Parameters<typeof generateUnchecked>;
type Result = ReturnType<typeof generateUnchecked>;

// oxlint-disable-next-line no-control-regex -- control characters are what this matches
const CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/;

/** Violations of the rules that need no parser: INV-6, INV-9 and INV-43. */
export function outputViolations({ model, warnings }: Result, again: Result): string[] {
  const problems: string[] = [];
  const texts = [
    ["model.c4", model] as const,
    ...warnings.map((each) => ["warning", each] as const),
  ];
  for (const [where, text] of texts) {
    const digits = /[0-9]{12}/.exec(text);
    if (digits !== null) problems.push(`INV-6: ${where} holds 12 digits in a row: ${digits[0]}`);
    for (const path of [tmpdir(), process.cwd()])
      if (text.includes(path)) problems.push(`INV-6: ${where} holds the absolute path ${path}`);
  }
  const control = CONTROL.exec(model);
  if (control !== null)
    problems.push(`INV-6: model.c4 holds the control character ${JSON.stringify(control[0])}`);
  if (again.model !== model || JSON.stringify(again.warnings) !== JSON.stringify(warnings))
    problems.push("INV-6: a second run gave other bytes");
  const lines = model.split("\n");
  for (const [i, line] of lines.entries()) {
    if (!/^ +\S+ -\[\w+\]-> \S+ \{$/.test(line)) continue;
    const body: string[] = [];
    for (let j = i + 2; !/^ +\}$/.test(lines[j] ?? "}"); j++)
      body.push((lines[j] as string).trim());
    for (const key of ["via", "confidence", "evidence"])
      if (!body.some((each) => each.startsWith(`${key} '`)))
        problems.push(`INV-9: ${line.trim()} has no ${key}`);
  }
  let stack = "";
  const placed = new Set<string>();
  for (const line of lines) {
    const head = /^ +(\S+) = cfnStack /.exec(line);
    if (head !== null) {
      stack = head[1] as string;
      placed.clear();
    }
    const instance = /^ +instanceOf (\S+)$/.exec(line);
    if (instance === null) continue;
    if (placed.has(instance[1] as string))
      problems.push(`INV-43: cfnStack ${stack} has instanceOf ${instance[1]} twice`);
    placed.add(instance[1] as string);
  }
  return problems;
}

// LikeC4 takes about 120 ms to read even a small model, so each test parses only a few of its outputs.
const PARSED_PER_TEST = 3;
const pending = new Map<string, Set<string>>();

/** `generate`, checked against the rules above. LikeC4 reads a few of them after each test. */
export function generate(...args: Args): Result {
  const result = generateUnchecked(...args);
  expect(outputViolations(result, generateUnchecked(...args))).toEqual([]);
  const test = expect.getState().currentTestName ?? "";
  const models = pending.get(test) ?? new Set();
  if (models.size < PARSED_PER_TEST) pending.set(test, models.add(result.model));
  return result;
}

/** LikeC4's errors on the outputs `generate` queued, then forgets them. */
async function likec4Violations(): Promise<string[]> {
  const models = [...pending.values()].flatMap((each) => [...each]);
  pending.clear();
  const problems: string[] = [];
  for (const model of models) {
    const likec4 = await LikeC4.fromSource(model);
    try {
      for (const error of likec4.getErrors())
        problems.push(`LikeC4 cannot read model.c4: line ${error.line + 1}: ${error.message}`);
    } finally {
      await likec4.dispose();
    }
  }
  return problems;
}

afterEach(async () => {
  expect(await likec4Violations()).toEqual([]);
});
