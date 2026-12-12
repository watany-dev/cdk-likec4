import fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";
import { generate } from "../src/core/index.js";
import type { Json } from "../src/core/ir.js";
import { stagedAssembly } from "./helpers.js";

const STAGES = ["Dev", "Prod"];
// A Stage's `Tools` is one logical module with the top-level `Tools` that holds the pipeline.
const STACKS = ["Api", "Data", "Tools"];
const queue = { Q: { type: "AWS::SQS::Queue", path: "Q/Resource" } };

const FILES = [
  ...STAGES.flatMap((stage) => STACKS.map((stack) => `assembly-${stage}/${stack}.template.json`)),
  "Tools.template.json",
  "assembly-Dev/Gone.template.json",
  "Gone.template.json",
];

const deployAction = (file: string, mode: string): Json => ({
  Name: "Deploy",
  ActionTypeId: { Category: "Deploy", Owner: "AWS", Provider: "CloudFormation", Version: "1" },
  Configuration: { ActionMode: mode, TemplatePath: `Synth_Output::${file}` },
});

function model(stages: Record<string, readonly string[]>, actions: readonly Json[]) {
  return generate(
    stagedAssembly({
      "": {
        Tools: {
          resources: {
            P: {
              type: "AWS::CodePipeline::Pipeline",
              path: "Pipeline/Resource",
              properties:
                actions.length === 0 ? {} : { Stages: [{ Name: "S", Actions: [...actions] }] },
            },
          },
        },
      },
      ...Object.fromEntries(
        Object.entries(stages).map(([stage, stacks]) => [
          stage,
          Object.fromEntries(stacks.map((stack) => [stack, { resources: queue }])),
        ]),
      ),
    }),
  );
}

const relations = (text: string) =>
  [
    ...text.matchAll(
      /^ {2}(\S+) -\[(\w+)\]-> (\S+) \{\n {4}metadata \{\n {6}via '(\w+)'\n {6}confidence '(\w+)'\n((?: {6}evidence '[^']*'\n)+)/gm,
    ),
  ].map(([, from, kind, to, via, confidence, evidence]) => ({
    from,
    kind,
    to,
    via,
    confidence,
    evidence: (evidence ?? "")
      .trim()
      .split("\n")
      .map((line) => line.trim()),
  }));

describe("deploy relations", () => {
  it("INV-34: a CodePipeline's CloudFormation deploy actions give one pipeline → stack relation per logical stack whose template their TemplatePath names, and nothing else changes", () => {
    fc.assert(
      fc.property(
        fc.dictionary(fc.constantFrom(...STAGES), fc.subarray(STACKS, { minLength: 1 }), {
          minKeys: 1,
        }),
        fc.array(
          fc.tuple(
            fc.constantFrom(...FILES),
            fc.constantFrom("CHANGE_SET_REPLACE", "CREATE_UPDATE"),
          ),
          {
            maxLength: 6,
          },
        ),
        (stages, targets) => {
          const present = new Set(
            Object.entries(stages).flatMap(([stage, stacks]) =>
              stacks.map((stack) => `assembly-${stage}/${stack}.template.json`),
            ),
          );
          const expected = new Map<string, Set<string>>();
          for (const [file] of targets) {
            const stack = (/(\w+)\.template\.json$/.exec(file) as RegExpExecArray)[1] as string;
            if (!present.has(file) || stack === "Tools") continue;
            const id = stack.charAt(0).toLowerCase() + stack.slice(1);
            expected.set(id, (expected.get(id) ?? new Set()).add(file));
          }
          const withActions = model(
            stages,
            targets.map(([file, mode]) => deployAction(file, mode)),
          );
          const without = model(stages, []);
          expect(
            relations(withActions.model).map(({ from, kind, to, via, confidence, evidence }) => [
              from,
              kind,
              to,
              via,
              confidence,
              evidence,
            ]),
          ).toEqual(
            [...expected]
              .sort(([a], [b]) => (a < b ? -1 : 1))
              .map(([to, files]) => [
                "tools.pipeline",
                "deploy",
                to,
                "pipeline",
                "high",
                [...files]
                  .sort()
                  .map((file) => `evidence 'P: AWS::CodePipeline::Pipeline TemplatePath ${file}'`),
              ]),
          );
          const strip = (text: string) =>
            text
              .replace(/^ {2}relationship deploy \{\n(?: {4}.*\n)+ {2}\}\n/m, "")
              .replace(/\n {2}tools\.pipeline -\[deploy\]-> \w+ \{\n(?: {4}.*\n)+ {2}\}/g, "")
              .replace(/\n\n\}\n\nviews/, "\n}\n\nviews");
          expect(strip(withActions.model)).toBe(without.model);
          expect(withActions.warnings).toEqual(without.warnings);
        },
      ),
    );
  });
});
