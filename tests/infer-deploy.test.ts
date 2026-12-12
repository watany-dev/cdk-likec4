import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App, Stack, Stage } from "aws-cdk-lib";
import { Queue } from "aws-cdk-lib/aws-sqs";
import { CodePipeline, CodePipelineSource, ShellStep } from "aws-cdk-lib/pipelines";
import type { IFileSetProducer } from "aws-cdk-lib/pipelines";
import { LikeC4 } from "likec4";
import { afterAll, describe, expect, it } from "vite-plus/test";
import { loadAssembly } from "../src/cli/load.js";
import { generate } from "../src/core/index.js";
import type { Json } from "../src/core/ir.js";
import { stagedAssembly } from "./helpers.js";
import type { TestStack } from "./helpers.js";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function synthPipeline(): string {
  const outdir = mkdtempSync(join(tmpdir(), "cdk-likec4-pipeline-"));
  dirs.push(outdir);
  const app = new App({
    outdir,
    analyticsReporting: false,
    context: { "aws:cdk:enable-path-metadata": true, "aws:cdk:enable-asset-metadata": true },
  });
  const tools = new Stack(app, "Tools", {
    env: { account: "111111111111", region: "ap-northeast-1" },
  });
  // exactOptionalPropertyTypes rejects the optional `primaryOutput` of the steps as IFileSetProducer.
  const source = CodePipelineSource.connection("owner/repo", "main", {
    connectionArn: "arn:aws:codestar-connections:ap-northeast-1:111111111111:connection/x",
  }) as IFileSetProducer;
  const synth = new ShellStep("Synth", { input: source, commands: ["npx cdk synth"] });
  const pipeline = new CodePipeline(tools, "Pipeline", {
    crossAccountKeys: true,
    synth: synth as IFileSetProducer,
  });
  const stage = new Stage(app, "Dev");
  new Queue(
    new Stack(stage, "Api", { env: { account: "111111111111", region: "ap-northeast-1" } }),
    "Q",
  );
  new Queue(
    new Stack(stage, "Edge", { env: { account: "222222222222", region: "us-east-1" } }),
    "Q",
  );
  pipeline.addStage(stage);
  app.synth();
  return outdir;
}

const arrows = (model: string) => model.match(/^ {2}\S+ -\[\w+\]-> \S+ \{$/gm) ?? [];

describe("CDK Pipelines", () => {
  it("draws the pipeline → each stack its CloudFormation actions deploy, in any account and region", () => {
    const { model } = generate(loadAssembly(synthPipeline()));
    expect(arrows(model)).toEqual([
      "  tools.pipelinePipeline -[deploy]-> api {",
      "  tools.pipelinePipeline -[deploy]-> edge {",
    ]);
    expect(model).toMatch(
      /evidence 'Pipeline\w+: AWS::CodePipeline::Pipeline TemplatePath assembly-Dev\/DevApi\w+\.template\.json'/,
    );
    const block = (id: string) => model.slice(model.indexOf(`    ${id} = `)).split("\n    }\n")[0];
    expect(block("pipelinePipeline")).toMatch(/= devtools 'Pipeline' \{[^]*icon aws:code-pipeline/);
    expect(block("pipelineUpdatePipelineSelfMutation")).toMatch(
      /= devtools 'SelfMutation' \{[^]*icon aws:code-build/,
    );
    expect(model).not.toMatch(/= resource /);
  });
});

const action = (stage: string, configuration: Json, type: Json = {}): Json => ({
  Name: stage,
  Actions: [
    {
      Name: "Prepare",
      ActionTypeId: {
        Category: "Deploy",
        Owner: "AWS",
        Provider: "CloudFormation",
        Version: "1",
        ...(type as object),
      },
      Configuration: configuration,
    },
  ],
});

function pipelineWith(stages: Json[], more: Record<string, Record<string, TestStack>> = {}) {
  return generate(
    stagedAssembly({
      "": {
        Tools: {
          resources: {
            P: {
              type: "AWS::CodePipeline::Pipeline",
              path: "P/Resource",
              properties: { Stages: stages },
            },
          },
        },
      },
      Dev: { App: { resources: { Q: { type: "AWS::SQS::Queue", path: "Q/Resource" } } } },
      ...more,
    }),
  ).model;
}

describe("deploy relations", () => {
  it("joins the actions of every Stage that deploys one logical stack into one relation", () => {
    const model = pipelineWith(
      [
        action("Prod", { TemplatePath: "Out::assembly-Prod/App.template.json" }),
        action("Dev", { TemplatePath: "Out::assembly-Dev/App.template.json" }),
        action("Again", { TemplatePath: "Out::assembly-Dev/App.template.json" }),
      ],
      { Prod: { App: { resources: { Q: { type: "AWS::SQS::Queue", path: "Q/Resource" } } } } },
    );
    expect(arrows(model)).toEqual(["  tools.p -[deploy]-> app {"]);
    expect(model).toContain(
      [
        "      via 'pipeline'",
        "      confidence 'high'",
        "      evidence 'P: AWS::CodePipeline::Pipeline TemplatePath assembly-Dev/App.template.json'",
        "      evidence 'P: AWS::CodePipeline::Pipeline TemplatePath assembly-Prod/App.template.json'",
        "    }",
      ].join("\n"),
    );
  });
  it.each<[string, Json]>([
    [
      "a template that is no stack's",
      action("Dev", { TemplatePath: "Out::other/App.template.json" }),
    ],
    [
      "a path without an artifact",
      action("Dev", { TemplatePath: "assembly-Dev/App.template.json" }),
    ],
    ["a TemplatePath that is not a string", action("Dev", { TemplatePath: { Ref: "X" } })],
    [
      "no Configuration",
      {
        Name: "Dev",
        Actions: [{ ActionTypeId: { Category: "Deploy", Provider: "CloudFormation" } }],
      },
    ],
    [
      "an action of another category",
      action("Dev", { TemplatePath: "Out::assembly-Dev/App.template.json" }, { Category: "Build" }),
    ],
    [
      "an action of another provider",
      action(
        "Dev",
        { TemplatePath: "Out::assembly-Dev/App.template.json" },
        { Provider: "CodeDeploy" },
      ),
    ],
    ["the pipeline's own stack", action("Self", { TemplatePath: "Out::Tools.template.json" })],
    [
      "an action without an action type",
      {
        Name: "Dev",
        Actions: [{ Configuration: { TemplatePath: "Out::assembly-Dev/App.template.json" } }, "x"],
      },
    ],
    ["a stage that is not an object", "Dev"],
    ["an action that is null", { Name: "Dev", Actions: [null] }],
  ])("draws nothing for %s", (_, stage) => {
    expect(arrows(pipelineWith([stage]))).toEqual([]);
  });
  it("draws one relation per pipeline when two pipelines of a stack deploy one stack", () => {
    const stages = [action("Dev", { TemplatePath: "Out::assembly-Dev/App.template.json" })];
    const { model } = generate(
      stagedAssembly({
        "": {
          Tools: {
            resources: {
              A: {
                type: "AWS::CodePipeline::Pipeline",
                path: "A/Resource",
                properties: { Stages: stages },
              },
              B: {
                type: "AWS::CodePipeline::Pipeline",
                path: "B/Resource",
                properties: { Stages: stages },
              },
            },
          },
        },
        Dev: { App: { resources: { Q: { type: "AWS::SQS::Queue", path: "Q/Resource" } } } },
      }),
    );
    expect(arrows(model)).toEqual(["  tools.a -[deploy]-> app {", "  tools.b -[deploy]-> app {"]);
  });
  const deploying = (file: string): TestStack => ({
    resources: {
      P: {
        type: "AWS::CodePipeline::Pipeline",
        path: "P/Resource",
        properties: { Stages: [action("S", { TemplatePath: `Out::${file}` })] },
      },
    },
  });
  const queue: TestStack = { resources: { Q: { type: "AWS::SQS::Queue", path: "Q/Resource" } } };
  it.each<[string, Record<string, Record<string, TestStack>>]>([
    [
      "a top-level stack deploying its namesake in a Stage",
      {
        "": { Tools: deploying("assembly-Prod/Tools.template.json"), Other: queue },
        Prod: { Tools: queue },
      },
    ],
    [
      "a Stage's stack deploying its top-level namesake",
      { "": { Tools: queue, Other: queue }, Ops: { Tools: deploying("Tools.template.json") } },
    ],
  ])("draws nothing for %s, since both are one logical module", async (_, stages) => {
    const { model } = generate(stagedAssembly(stages));
    expect(arrows(model)).toEqual([]);
    const likec4 = await LikeC4.fromSource(model);
    try {
      expect(likec4.getErrors()).toEqual([]);
    } finally {
      await likec4.dispose();
    }
  });
  it("joins the evidence of two pipelines in one element", () => {
    const deploys = (stage: string) => ({
      Stages: [action(stage, { TemplatePath: "Out::assembly-Dev/App.template.json" })],
    });
    const { model } = generate(
      stagedAssembly({
        "": {
          Tools: {
            resources: {
              B: {
                type: "AWS::CodePipeline::Pipeline",
                path: "P/Resource",
                properties: deploys("B"),
              },
              A: {
                type: "AWS::CodePipeline::Pipeline",
                path: "P/Inner/Resource",
                properties: deploys("A"),
              },
            },
          },
        },
        Dev: { App: { resources: { Q: { type: "AWS::SQS::Queue", path: "Q/Resource" } } } },
      }),
    );
    expect(arrows(model)).toEqual(["  tools.p -[deploy]-> app {"]);
    expect(model).toContain(
      [
        "      evidence 'A: AWS::CodePipeline::Pipeline TemplatePath assembly-Dev/App.template.json'",
        "      evidence 'B: AWS::CodePipeline::Pipeline TemplatePath assembly-Dev/App.template.json'",
      ].join("\n"),
    );
  });
  it("reads only CodePipeline pipelines", () => {
    const { model } = generate(
      stagedAssembly({
        "": {
          Tools: {
            resources: {
              P: {
                type: "AWS::Custom::Pipeline",
                path: "P/Resource",
                properties: {
                  Stages: [action("Dev", { TemplatePath: "Out::assembly-Dev/App.template.json" })],
                },
              },
            },
          },
        },
        Dev: { App: { resources: { Q: { type: "AWS::SQS::Queue", path: "Q/Resource" } } } },
      }),
    );
    expect(arrows(model)).toEqual([]);
  });
});
