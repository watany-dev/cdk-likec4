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
import type { TestResource, TestStack } from "./helpers.js";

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
      "  tools.pipelinePipeline -[readwrite]-> crossRegionStackUsEast1.defaultCrossRegionCodePipelineReplicationBucket {",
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
  it("draws the pipeline of a Stack inside a Stack deploying its parent, which is another module", async () => {
    const { model } = generate(
      stagedAssembly({
        "": {
          Parent: { ...queue, fqns: { Child: "aws-cdk-lib.Stack" } },
          "Parent/Child": deploying("Parent.template.json"),
          "Parent/Own": deploying("Parent/Own.template.json"),
        },
      }),
    );
    expect(model).toContain("  child = module 'Child' {");
    expect(arrows(model)).toEqual(["  child.p -[deploy]-> parent {"]);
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

describe("pipeline action relations", () => {
  const pipelineStack = (actions: Json[], more: Record<string, TestResource> = {}): TestStack => ({
    resources: {
      P: {
        type: "AWS::CodePipeline::Pipeline",
        path: "P/Resource",
        properties: { Stages: [{ Name: "S", Actions: actions }] },
      },
      Svc: { type: "AWS::ECS::Service", path: "Svc/Resource" },
      Site: { type: "AWS::S3::Bucket", path: "Site/Resource" },
      Fleet: { type: "AWS::AutoScaling::AutoScalingGroup", path: "Fleet/Resource" },
      Build: { type: "AWS::CodeBuild::Project", path: "Build/Resource" },
      G: {
        type: "AWS::CodeDeploy::DeploymentGroup",
        path: "G/Resource",
        properties: {
          ECSServices: [{ ClusterName: "c", ServiceName: { "Fn::GetAtt": ["Svc", "Name"] } }],
          AutoScalingGroups: [{ Ref: "Fleet" }],
        },
      },
      Q: { type: "AWS::SQS::Queue", path: "Q/Resource" },
      NotGroup: {
        type: "AWS::Custom::Group",
        path: "NotGroup/Resource",
        properties: { AutoScalingGroups: [{ Ref: "Fleet" }] },
      },
      ...more,
    },
  });
  const act = (category: string, provider: string, configuration: Json): Json => ({
    Name: provider,
    ActionTypeId: { Category: category, Owner: "AWS", Provider: provider, Version: "1" },
    Configuration: configuration,
  });
  const modelOf = (actions: Json[], more: Record<string, TestResource> = {}) =>
    generate(stagedAssembly({ "": { Tools: pipelineStack(actions, more) } }));
  const fromPipeline = (model: string) =>
    (model.match(/^ {4}p -\[\w+\]-> \S+ \{$/gm) ?? []).map((line) => line.trim());

  it.each<[string, Json, string, string[]]>([
    [
      "an ECS action's service",
      act("Deploy", "ECS", { ClusterName: "c", ServiceName: { "Fn::GetAtt": ["Svc", "Name"] } }),
      "p -[deploy]-> svc {",
      ["P: AWS::CodePipeline::Pipeline ECS ServiceName"],
    ],
    [
      "an S3 action's bucket",
      act("Deploy", "S3", { BucketName: { Ref: "Site" }, Extract: "true" }),
      "p -[deploy]-> site {",
      ["P: AWS::CodePipeline::Pipeline S3 BucketName"],
    ],
    [
      "the services of a CodeDeployToECS action's deployment group",
      act("Deploy", "CodeDeployToECS", { DeploymentGroupName: { Ref: "G" } }),
      "p -[deploy]-> svc {",
      [
        "P: AWS::CodePipeline::Pipeline CodeDeployToECS DeploymentGroupName",
        "G: AWS::CodeDeploy::DeploymentGroup ECSServices.ServiceName",
      ],
    ],
    [
      "the Auto Scaling groups of a CodeDeploy action's deployment group",
      act("Deploy", "CodeDeploy", { DeploymentGroupName: { Ref: "G" } }),
      "p -[deploy]-> fleet {",
      [
        "P: AWS::CodePipeline::Pipeline CodeDeploy DeploymentGroupName",
        "G: AWS::CodeDeploy::DeploymentGroup AutoScalingGroups",
      ],
    ],
    [
      "a CodeBuild build action's project",
      act("Build", "CodeBuild", { ProjectName: { Ref: "Build" } }),
      "p -[uses]-> build {",
      ["P: AWS::CodePipeline::Pipeline CodeBuild ProjectName"],
    ],
    [
      "a CodeBuild test action's project",
      act("Test", "CodeBuild", { ProjectName: { Ref: "Build" } }),
      "p -[uses]-> build {",
      ["P: AWS::CodePipeline::Pipeline CodeBuild ProjectName"],
    ],
  ])("draws the pipeline → %s", (_, action, arrow, evidence) => {
    const { model, warnings } = modelOf([action]);
    expect(fromPipeline(model)).toEqual([arrow]);
    expect(model).toContain(
      [
        `    ${arrow}`,
        "      metadata {",
        "        via 'pipeline'",
        "        confidence 'high'",
        ...evidence.toSorted().map((line) => `        evidence '${line}'`),
        "      }",
      ].join("\n"),
    );
    expect(warnings).toEqual(modelOf([]).warnings);
  });
  it.each<[string, Json]>([
    ["a service named by a string", act("Deploy", "ECS", { ServiceName: "svc" })],
    ["a service of no element", act("Deploy", "ECS", { ServiceName: { Ref: "Gone" } })],
    ["an S3 source action", act("Source", "S3", { BucketName: { Ref: "Site" } })],
    ["an S3 action without a bucket", act("Deploy", "S3", { ObjectKey: "x" })],
    [
      "a provider with no table entry",
      act("Deploy", "ElasticBeanstalk", { ServiceName: { Ref: "Svc" } }),
    ],
    [
      "a deployment group named by a string",
      act("Deploy", "CodeDeployToECS", { DeploymentGroupName: "group" }),
    ],
    [
      "a deployment group name that is another type's",
      act("Deploy", "CodeDeploy", { DeploymentGroupName: { Ref: "Fleet" } }),
    ],
    ["a CodeBuild invoke action", act("Invoke", "CodeBuild", { ProjectName: { Ref: "Build" } })],
    [
      "a deployment group name that names another type with the same properties",
      act("Deploy", "CodeDeploy", { DeploymentGroupName: { Ref: "NotGroup" } }),
    ],
    [
      "an action type whose Category is a list",
      {
        Name: "S3",
        ActionTypeId: { Category: ["Deploy"], Owner: "AWS", Provider: "S3", Version: "1" },
        Configuration: { BucketName: { Ref: "Site" } },
      },
    ],
    [
      "an action type whose Provider is a list",
      {
        Name: "S3",
        ActionTypeId: { Category: "Deploy", Owner: "AWS", Provider: ["S3"], Version: "1" },
        Configuration: { BucketName: { Ref: "Site" } },
      },
    ],
  ])("draws nothing for %s", (_, action) => {
    expect(fromPipeline(modelOf([action]).model)).toEqual([]);
  });
  it("joins the evidence of every action that deploys one target", () => {
    const { model } = modelOf([
      act("Deploy", "ECS", { ServiceName: { "Fn::GetAtt": ["Svc", "Name"] } }),
      act("Deploy", "CodeDeployToECS", { DeploymentGroupName: { Ref: "G" } }),
    ]);
    expect(fromPipeline(model)).toEqual(["p -[deploy]-> svc {"]);
    expect(model).toContain(
      [
        "        evidence 'G: AWS::CodeDeploy::DeploymentGroup ECSServices.ServiceName'",
        "        evidence 'P: AWS::CodePipeline::Pipeline CodeDeployToECS DeploymentGroupName'",
        "        evidence 'P: AWS::CodePipeline::Pipeline ECS ServiceName'",
      ].join("\n"),
    );
  });
  it.each([
    ["before", (deploy: Json, test: Json) => [deploy, test]],
    ["after", (deploy: Json, test: Json) => [test, deploy]],
  ])(
    "draws deploy with only the deploy action's evidence when a CodeBuild action %s it names the same element",
    (_, order) => {
      const { model } = modelOf(
        order(
          act("Deploy", "S3", { BucketName: { Ref: "Site" } }),
          act("Test", "CodeBuild", { ProjectName: { Ref: "SiteTests" } }),
        ),
        { SiteTests: { type: "AWS::CodeBuild::Project", path: "Site/Tests/Resource" } },
      );
      expect(fromPipeline(model)).toEqual(["p -[deploy]-> site {"]);
      expect(model).toContain(
        ["        evidence 'P: AWS::CodePipeline::Pipeline S3 BucketName'", "      }"].join("\n"),
      );
      expect(model).not.toContain(
        "evidence 'P: AWS::CodePipeline::Pipeline CodeBuild ProjectName'",
      );
    },
  );
  const writer = (role: string, ...resources: Json[]): Record<string, TestResource> => ({
    [role]: { type: "AWS::IAM::Role", path: `Build/Role/Resource` },
    [`${role}Policy`]: {
      type: "AWS::IAM::Policy",
      path: "Build/Role/DefaultPolicy/Resource",
      properties: {
        Roles: [{ Ref: role }],
        PolicyDocument: {
          Statement: resources.map((Resource) => ({
            Effect: "Allow",
            Action: ["s3:GetObject", "s3:PutObject"],
            Resource,
          })),
        },
      },
    },
  });
  it("lets a deploy action win over an IAM grant of the same direction, and a build action lose to one", () => {
    const grants = (action: string): Record<string, TestResource> => ({
      R: { type: "AWS::IAM::Role", path: "P/Role/Resource" },
      RPolicy: {
        type: "AWS::IAM::Policy",
        path: "P/Role/DefaultPolicy/Resource",
        properties: {
          Roles: [{ Ref: "R" }],
          PolicyDocument: {
            Statement: [
              {
                Effect: "Allow",
                Action: "s3:PutObject",
                Resource: { "Fn::GetAtt": ["Site", "Arn"] },
              },
              { Effect: "Allow", Action: action, Resource: { "Fn::GetAtt": ["Build", "Arn"] } },
            ],
          },
        },
      },
    });
    const { model } = modelOf(
      [
        act("Deploy", "S3", { BucketName: { Ref: "Site" } }),
        act("Build", "CodeBuild", { ProjectName: { Ref: "Build" } }),
      ],
      grants("codebuild:StartBuild"),
    );
    expect(fromPipeline(model)).toEqual(["p -[uses]-> build {", "p -[deploy]-> site {"]);
    expect(model).toContain("        evidence 'RPolicy: codebuild:StartBuild'");
    expect(model).not.toContain("evidence 'P: AWS::CodePipeline::Pipeline CodeBuild ProjectName'");
  });

  it("lets a build action lose even to a medium-confidence relation of the same direction", () => {
    const { model } = generate(
      stagedAssembly({
        "": {
          Tools: {
            environment: "aws://123456789012/ap-northeast-1",
            resources: {
              P: {
                type: "AWS::CodePipeline::Pipeline",
                path: "P/Resource",
                properties: {
                  Stages: [
                    {
                      Name: "S",
                      Actions: [act("Build", "CodeBuild", { ProjectName: { Ref: "Build" } })],
                    },
                  ],
                },
              },
              Build: { type: "AWS::CodeBuild::Project", path: "Build/Resource" },
              Cache: {
                type: "AWS::S3::Bucket",
                path: "Build/Cache/Resource",
                properties: { BucketName: "build-cache" },
              },
              R: { type: "AWS::IAM::Role", path: "P/Role/Resource" },
              RPolicy: {
                type: "AWS::IAM::Policy",
                path: "P/Role/DefaultPolicy/Resource",
                properties: {
                  Roles: [{ Ref: "R" }],
                  PolicyDocument: {
                    Statement: [
                      {
                        Effect: "Allow",
                        Action: "s3:GetObject",
                        Resource: "arn:aws:s3:::build-cache/*",
                      },
                    ],
                  },
                },
              },
            },
          },
        },
      }),
    );
    expect(fromPipeline(model)).toEqual(["p -[read]-> build {"]);
    expect(model).toContain(
      [
        "        confidence 'medium'",
        "        evidence 'Cache: AWS::S3::Bucket BucketName build-cache'",
        "        evidence 'RPolicy: s3:GetObject'",
      ].join("\n"),
    );
    expect(model).not.toContain("evidence 'P: AWS::CodePipeline::Pipeline CodeBuild ProjectName'");
  });

  describe("the artifact store", () => {
    const store = (stores: Record<string, TestResource>): Record<string, TestResource> => ({
      Bucket: { type: "AWS::S3::Bucket", path: "P/ArtifactsBucket/Resource" },
      Key: { type: "AWS::KMS::Key", path: "P/ArtifactsKey/Resource" },
      Own: { type: "AWS::S3::Bucket", path: "Own/Resource" },
      ...stores,
    });
    const withStore = (properties: Json, more: Record<string, TestResource>) => {
      const stack = pipelineStack([], more);
      return generate(
        stagedAssembly({
          "": {
            Tools: {
              resources: {
                ...stack.resources,
                P: { ...stack.resources.P, properties } as TestResource,
                Build: {
                  type: "AWS::CodeBuild::Project",
                  path: "Build/Resource",
                  properties: { ServiceRole: { "Fn::GetAtt": ["BuildRole", "Arn"] } },
                },
              },
            },
          },
        }),
      );
    };
    const arn = (id: string): Json => ({ "Fn::GetAtt": [id, "Arn"] });
    it.each<[string, Json]>([
      [
        "ArtifactStore",
        { ArtifactStore: { Location: { Ref: "Bucket" }, EncryptionKey: { Id: arn("Key") } } },
      ],
      [
        "ArtifactStores",
        {
          ArtifactStores: [
            {
              Region: "us-east-1",
              ArtifactStore: { Location: { Ref: "Bucket" }, EncryptionKey: { Id: arn("Key") } },
            },
          ],
        },
      ],
    ])(
      "drops grants on the pipeline's own %s, with no warning, and keeps the others",
      (_, properties) => {
        const granted = withStore(
          properties,
          store(writer("BuildRole", arn("Bucket"), arn("Key"), arn("Own"))),
        );
        const plain = withStore(properties, store(writer("BuildRole", arn("Own"))));
        expect(granted).toEqual(plain);
        expect(granted.model).toContain("    build -[readwrite]-> own {");
        expect(granted.model).not.toContain("-> p {");
      },
    );
    it("keeps grants on a bucket that a resource other than a pipeline names as its ArtifactStore", () => {
      const { model } = withStore(
        {},
        store({
          ...writer("BuildRole", arn("Bucket")),
          Other: {
            type: "AWS::Custom::Store",
            path: "P/Other/Resource",
            properties: { ArtifactStore: { Location: { Ref: "Bucket" } } },
          },
        }),
      );
      expect(model).toContain("    build -[readwrite]-> p {");
    });
    it("keeps grants on an artifact store that is an element of its own", () => {
      const { model } = withStore(
        { ArtifactStore: { Location: { Ref: "Own" } } },
        store(writer("BuildRole", arn("Own"), arn("Bucket"))),
      );
      expect(model).toContain("    build -[readwrite]-> own {");
      expect(model).toContain("    build -[readwrite]-> p {");
    });
  });
});
