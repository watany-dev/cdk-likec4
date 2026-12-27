import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";
import { generate } from "./output-contract.js";
import type { Json } from "../src/core/ir.js";
import { stagedAssembly } from "./helpers.js";

const STAGES = ["Dev", "Prod"];
// A Stage's `Tools` is one logical module with the top-level `Tools`, which holds the pipeline or
// the Stack `Ci` that does; `Ci` is a module of its own.
const STACKS = ["Api", "Data", "Tools"];
const queueStack = { resources: { Q: { type: "AWS::SQS::Queue", path: "Q/Resource" } } };

const FILES = [
  ...STAGES.flatMap((stage) => STACKS.map((stack) => `assembly-${stage}/${stack}.template.json`)),
  "Tools.template.json",
  "Tools/Ci.template.json",
  "assembly-Dev/Gone.template.json",
  "Gone.template.json",
];

const deployAction = (file: string, mode: string): Json => ({
  Name: "Deploy",
  ActionTypeId: { Category: "Deploy", Owner: "AWS", Provider: "CloudFormation", Version: "1" },
  Configuration: { ActionMode: mode, TemplatePath: `Synth_Output::${file}` },
});

function model(
  stages: Record<string, readonly string[]>,
  actions: readonly Json[],
  inChild: boolean,
) {
  const pipeline = {
    resources: {
      P: {
        type: "AWS::CodePipeline::Pipeline",
        path: "Pipeline/Resource",
        properties: actions.length === 0 ? {} : { Stages: [{ Name: "S", Actions: [...actions] }] },
      },
    },
  };
  return generate(
    stagedAssembly({
      "": inChild
        ? { Tools: { ...queueStack, fqns: { Ci: "aws-cdk-lib.Stack" } }, "Tools/Ci": pipeline }
        : { Tools: pipeline },
      ...Object.fromEntries(
        Object.entries(stages).map(([stage, stacks]) => [
          stage,
          Object.fromEntries(stacks.map((stack) => [stack, queueStack])),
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
  it("INV-34: a CodePipeline's CloudFormation deploy actions give one pipeline → stack relation per logical stack whose template their TemplatePath names, and nothing else changes", async () => {
    await fc.assert(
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
        fc.boolean(),
        (stages, targets, inChild) => {
          const present = new Set([
            ...Object.entries(stages).flatMap(([stage, stacks]) =>
              stacks.map((stack) => `assembly-${stage}/${stack}.template.json`),
            ),
            "Tools.template.json",
            ...(inChild ? ["Tools/Ci.template.json"] : []),
          ]);
          const own = inChild ? "Ci" : "Tools";
          const expected = new Map<string, Set<string>>();
          for (const [file] of targets) {
            const stack = (/(\w+)\.template\.json$/.exec(file) as RegExpExecArray)[1] as string;
            if (!present.has(file) || stack === own) continue;
            const id = stack.charAt(0).toLowerCase() + stack.slice(1);
            expected.set(id, (expected.get(id) ?? new Set()).add(file));
          }
          const withActions = model(
            stages,
            targets.map(([file, mode]) => deployAction(file, mode)),
            inChild,
          );
          const without = model(stages, [], inChild);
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
                inChild ? "ci.pipeline" : "tools.pipeline",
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
              .replace(
                /\n {2}(?:tools|ci)\.pipeline -\[deploy\]-> \w+ \{\n(?: {4}.*\n)+ {2}\}/g,
                "",
              )
              .replace(/\n\n\}\n\n(deployment|views)/, "\n}\n\n$1");
          expect(strip(withActions.model)).toBe(without.model);
          expect(withActions.warnings).toEqual(without.warnings);
        },
      ),
    );
  });
});

const ACTION_POOL: readonly (readonly [
  action: Json,
  arrow?: string,
  evidence?: readonly string[],
])[] = [
  [
    actionOf("Deploy", "ECS", { ServiceName: { "Fn::GetAtt": ["Svc", "Name"] } }),
    "deploy svc",
    ["P: AWS::CodePipeline::Pipeline ECS ServiceName"],
  ],
  [
    actionOf("Deploy", "S3", { BucketName: { Ref: "Site" } }),
    "deploy site",
    ["P: AWS::CodePipeline::Pipeline S3 BucketName"],
  ],
  [
    actionOf("Deploy", "CodeDeployToECS", { DeploymentGroupName: { Ref: "G" } }),
    "deploy svc",
    [
      "P: AWS::CodePipeline::Pipeline CodeDeployToECS DeploymentGroupName",
      "G: AWS::CodeDeploy::DeploymentGroup ECSServices.ServiceName",
    ],
  ],
  [
    actionOf("Deploy", "CodeDeploy", { DeploymentGroupName: { Ref: "G" } }),
    "deploy fleet",
    [
      "P: AWS::CodePipeline::Pipeline CodeDeploy DeploymentGroupName",
      "G: AWS::CodeDeploy::DeploymentGroup AutoScalingGroups",
    ],
  ],
  [
    actionOf("Build", "CodeBuild", { ProjectName: { Ref: "Build" } }),
    "uses build",
    ["P: AWS::CodePipeline::Pipeline CodeBuild ProjectName"],
  ],
  [
    actionOf("Test", "CodeBuild", { ProjectName: { Ref: "SiteTests" } }),
    "uses site",
    ["P: AWS::CodePipeline::Pipeline CodeBuild ProjectName"],
  ],
  [actionOf("Deploy", "ECS", { ServiceName: "literal" })],
  [actionOf("Source", "S3", { S3Bucket: { Ref: "Site" }, BucketName: { Ref: "Site" } })],
  [actionOf("Deploy", "CodeDeploy", { DeploymentGroupName: { Ref: "Fleet" } })],
  [actionOf("Invoke", "Lambda", { FunctionName: { Ref: "Q" } })],
];

function actionOf(category: string, provider: string, configuration: Json): Json {
  return {
    Name: `${category}${provider}`,
    ActionTypeId: { Category: category, Owner: "AWS", Provider: provider, Version: "1" },
    Configuration: configuration,
  };
}

const TARGETS = {
  Svc: { type: "AWS::ECS::Service", path: "Svc/Resource" },
  Site: { type: "AWS::S3::Bucket", path: "Site/Resource" },
  Fleet: { type: "AWS::AutoScaling::AutoScalingGroup", path: "Fleet/Resource" },
  Build: { type: "AWS::CodeBuild::Project", path: "Build/Resource" },
  SiteTests: { type: "AWS::CodeBuild::Project", path: "Site/Tests/Resource" },
  Q: { type: "AWS::SQS::Queue", path: "Q/Resource" },
  G: {
    type: "AWS::CodeDeploy::DeploymentGroup",
    path: "G/Resource",
    properties: {
      ECSServices: [{ ClusterName: "c", ServiceName: { "Fn::GetAtt": ["Svc", "Name"] } }],
      AutoScalingGroups: [{ Ref: "Fleet" }],
    },
  },
};

const pipelineRelations = (text: string) =>
  [
    ...text.matchAll(
      /^ +p -\[(\w+)\]-> (\S+) \{\n +metadata \{\n +via '(\w+)'\n +confidence '(\w+)'\n((?: +evidence '[^']*'\n)+)/gm,
    ),
  ].map(([, kind, to, via, confidence, evidence]) => [
    `${kind} ${to}`,
    via,
    confidence,
    [...(evidence ?? "").matchAll(/evidence '([^']*)'/g)].map((match) => match[1]),
  ]);

describe("pipeline action relations", () => {
  it("INV-37: a CodePipeline's ECS, S3, CodeDeploy, CodeDeployToECS and CodeBuild actions give one pipeline → target relation per target their configuration names, and nothing else changes", async () => {
    await fc.assert(
      fc.property(
        fc.array(fc.tuple(fc.nat(ACTION_POOL.length - 1), fc.nat(2)), { maxLength: 8 }),
        (picks) => {
          // The template lists the actions stage by stage, and so does the evidence.
          const ordered = picks.toSorted(([, a], [, b]) => a - b);
          const actions = ordered.map(
            ([index]) => ACTION_POOL[index] as (typeof ACTION_POOL)[number],
          );
          const stages = (list: readonly Json[]) =>
            [0, 1, 2]
              .map((stage) => ({
                Name: `S${stage}`,
                Actions: list.filter((_, at) => ordered[at]?.[1] === stage),
              }))
              .filter(({ Actions }) => Actions.length > 0);
          const generated = (list: readonly Json[]) =>
            generate(
              stagedAssembly({
                "": {
                  Tools: {
                    resources: {
                      P: {
                        type: "AWS::CodePipeline::Pipeline",
                        path: "P/Resource",
                        properties: list.length === 0 ? {} : { Stages: stages(list) },
                      },
                      ...TARGETS,
                    },
                  },
                },
              }),
            );
          // Of one target, deploy wins over uses, whatever the stage order.
          const deployed = new Set(
            actions.flatMap(([, arrow]) => (arrow?.startsWith("deploy ") ? [arrow.slice(7)] : [])),
          );
          const expected = new Map<string, string[]>();
          for (const [, arrow, evidence] of actions)
            if (arrow !== undefined && !(arrow.startsWith("uses ") && deployed.has(arrow.slice(5))))
              expected.set(arrow, [
                ...new Set([...(expected.get(arrow) ?? []), ...(evidence ?? [])]),
              ]);
          const withActions = generated(actions.map(([action]) => action));
          const without = generated([]);
          expect(pipelineRelations(withActions.model)).toEqual(
            [...expected]
              .sort(([a], [b]) =>
                (a.split(" ")[1] as string) < (b.split(" ")[1] as string) ? -1 : 1,
              )
              .map(([arrow, evidence]) => [arrow, "pipeline", "high", evidence]),
          );
          const strip = (text: string) =>
            text
              .replace(/^ {2}relationship (deploy|uses) \{\n(?: {4}.*\n)+ {2}\}\n/gm, "")
              .replace(/\n +p -\[\w+\]-> \w+ \{\n(?: +.*\n)+? {4}\}/g, "")
              .replace(/\n\n( *\}\n)/g, "\n$1");
          expect(strip(withActions.model)).toBe(strip(without.model));
          expect(withActions.warnings).toEqual(without.warnings);
        },
      ),
    );
  });

  it("INV-38: IAM grants on the S3 bucket and KMS key of a pipeline's artifact store inside the pipeline's element give no relation and no warning", async () => {
    const STORE = ["Bucket", "Key"];
    const OTHERS = ["Own", "Gone"];
    const arn = (id: string): Json => ({ "Fn::GetAtt": [id, "Arn"] });
    await fc.assert(
      fc.property(
        fc.array(fc.subarray([...STORE, ...OTHERS], { minLength: 1 }), {
          minLength: 1,
          maxLength: 4,
        }),
        fc.constantFrom("ArtifactStore", "ArtifactStores"),
        fc.boolean(),
        (statements, shape, keyed) => {
          const location = {
            Location: { Ref: "Bucket" },
            ...(keyed ? { EncryptionKey: { Id: arn("Key") } } : {}),
          };
          const properties =
            shape === "ArtifactStore"
              ? { ArtifactStore: location }
              : { ArtifactStores: [{ Region: "us-east-1", ArtifactStore: location }] };
          const store = new Set(keyed ? STORE : ["Bucket"]);
          const generated = (resourceLists: readonly (readonly string[])[]) =>
            generate(
              stagedAssembly({
                "": {
                  Tools: {
                    resources: {
                      P: { type: "AWS::CodePipeline::Pipeline", path: "P/Resource", properties },
                      Bucket: { type: "AWS::S3::Bucket", path: "P/ArtifactsBucket/Resource" },
                      Key: { type: "AWS::KMS::Key", path: "P/ArtifactsKey/Resource" },
                      Own: { type: "AWS::S3::Bucket", path: "Own/Resource" },
                      Build: {
                        type: "AWS::CodeBuild::Project",
                        path: "Build/Resource",
                        properties: { ServiceRole: arn("Role") },
                      },
                      Role: { type: "AWS::IAM::Role", path: "Build/Role/Resource" },
                      Policy: {
                        type: "AWS::IAM::Policy",
                        path: "Build/Role/DefaultPolicy/Resource",
                        properties: {
                          Roles: [{ Ref: "Role" }],
                          PolicyDocument: {
                            Statement: resourceLists
                              .filter((ids) => ids.length > 0)
                              .map((ids) => ({
                                Effect: "Allow",
                                Action: "s3:GetObject",
                                Resource: ids.map(arn),
                              })),
                          },
                        },
                      },
                    },
                  },
                },
              }),
            );
          expect(generated(statements)).toEqual(
            generated(statements.map((ids) => ids.filter((id) => !store.has(id)))),
          );
        },
      ),
    );
  });
});
