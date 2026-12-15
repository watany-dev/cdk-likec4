import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { BUILD_THE_ARN, NAME_THE_RESOURCE } from "../src/core/infer-iam.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App, Stack, Stage } from "aws-cdk-lib";
import type { Construct } from "constructs";
import { LambdaInvokeAction } from "aws-cdk-lib/aws-codepipeline-actions";
import { DockerImageAsset } from "aws-cdk-lib/aws-ecr-assets";
import { Policy, PolicyStatement, Role, ServicePrincipal } from "aws-cdk-lib/aws-iam";
import { Code, Function, Runtime } from "aws-cdk-lib/aws-lambda";
import { CodeBuildStep, CodePipeline, CodePipelineSource, ShellStep } from "aws-cdk-lib/pipelines";
import type { IFileSetProducer } from "aws-cdk-lib/pipelines";
import { afterAll, describe, expect, it } from "vite-plus/test";
import { loadAssembly } from "../src/cli/load.js";
import { generate } from "../src/core/index.js";
import type { Json } from "../src/core/ir.js";
import { assembly } from "./helpers.js";
import type { TestResource } from "./helpers.js";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const env = { account: "123456789012", region: "ap-northeast-1" };
const REST =
  "they come from its own policies, and from any statement your code adds to those roles " +
  "(rolePolicy, addToRolePolicy, grants, dockerCredentials).";
const anything = (action: string) => new PolicyStatement({ actions: [action], resources: ["*"] });

class StageWithFileAndDockerAssets extends Stage {
  constructor(scope: Construct, id: string, code: string) {
    super(scope, id, { env });
    const stack = new Stack(this, "App");
    new Function(stack, "Fn", {
      runtime: Runtime.NODEJS_22_X,
      handler: "index.handler",
      code: Code.fromAsset(code),
    });
    new DockerImageAsset(stack, "Image", { directory: code });
  }
}

function synthPipelineWithUserRolesPoliciesAndActions(): string {
  const outdir = mkdtempSync(join(tmpdir(), "cdk-likec4-pipelines-"));
  dirs.push(outdir);
  const code = mkdtempSync(join(tmpdir(), "cdk-likec4-pipelines-code-"));
  dirs.push(code);
  writeFileSync(join(code, "index.js"), "exports.handler = async () => {};\n");
  writeFileSync(join(code, "Dockerfile"), "FROM scratch\n");
  const app = new App({ outdir, analyticsReporting: false });
  const stack = new Stack(app, "Delivery", { env });
  const userRole = new Role(stack, "SynthRole", {
    assumedBy: new ServicePrincipal("codebuild.amazonaws.com"),
  });
  userRole.addToPolicy(anything("ec2:DescribeRegions"));
  const source = CodePipelineSource.connection("owner/repo", "main", {
    connectionArn: "arn:aws:codestar-connections:ap-northeast-1:123456789012:connection/x",
  });
  const synth = new CodeBuildStep("Synth", {
    input: source as IFileSetProducer,
    commands: ["npx cdk synth"],
    role: userRole,
  });
  // `primaryOutput` is optional on a Step but required by IFileSetProducer under exactOptionalPropertyTypes.
  const pipeline = new CodePipeline(stack, "Pipeline", { synth: synth as IFileSetProducer });
  pipeline.addStage(new StageWithFileAndDockerAssets(stack, "Dev", code), {
    post: [
      new CodeBuildStep("Check", {
        commands: ["true"],
        rolePolicyStatements: [anything("sts:GetCallerIdentity")],
      }),
      new ShellStep("Echo", { commands: ["true"] }),
    ],
  });
  pipeline.buildPipeline();
  new Policy(stack, "Extra", {
    roles: [pipeline.pipeline.role],
    statements: [
      new PolicyStatement({ actions: ["s3:GetObject"], resources: ["arn:aws:s3:::mine/*"] }),
    ],
  });
  const ping = Function.fromFunctionArn(
    stack,
    "Ping",
    "arn:aws:lambda:ap-northeast-1:123456789012:function:ping",
  );
  pipeline.pipeline.addStage({
    stageName: "Notify",
    actions: [new LambdaInvokeAction({ actionName: "Ping", lambda: ping })],
  });
  app.synth();
  return outdir;
}

describe("roles that CDK Pipelines creates", () => {
  const outdir = synthPipelineWithUserRolesPoliciesAndActions();
  const generated = () => generate(loadAssembly(outdir));
  const check = `IAM policy PipelineDevCheckRoleDefaultPolicyEFF280E8: Resource "*" for sts:GetCallerIdentity; no relation inferred. ${NAME_THE_RESOURCE}`;

  it("folds the warnings on them into one line, and lists those on the user's roles, policies and actions", () => {
    const outside = (id: string, arn: string) =>
      `IAM policy ${id}: resource "${arn}" is not in this stack; no relation inferred. ${BUILD_THE_ARN}`;
    const ping = "PipelineNotifyPingCodePipelineActionRoleDefaultPolicyBFE4C0B2";
    const fn = "arn:aws:lambda:ap-northeast-1:************:function:ping";
    expect(generated().warnings).toEqual([
      `CDK Pipelines Delivery/Pipeline: IAM warnings on the roles it creates are not listed (14); ${REST}`,
      outside("Extra6C4EAC05", "arn:aws:s3:::mine/*"),
      outside(ping, fn),
      outside(ping, `${fn}:*`),
      expect.stringMatching(
        /^IAM warnings on statements that name no specific resource are not listed \(3\); /,
      ),
    ]);
  });

  it("draws the asset projects as one box with one arrow, and keeps SelfMutation its own box", () => {
    const { model } = generated();
    const boxes = model.match(/^ {4}pipeline\w+ = \w+ '[^']+'/gm);
    expect(boxes).toEqual([
      "    pipelineAssets = devtools 'Assets'",
      "    pipelinePipeline = devtools 'Pipeline'",
      "    pipelineUpdatePipelineSelfMutation = devtools 'SelfMutation'",
    ]);
    const assets = model.slice(model.indexOf("    pipelineAssets = ")).split("\n    }\n")[0];
    expect(assets).toMatch(/icon aws:code-build/);
    expect(model.match(/^ {4}pipelinePipeline -\[uses\]-> \S+/gm)).toEqual([
      "    pipelinePipeline -[uses]-> pipelineAssets",
      "    pipelinePipeline -[uses]-> pipelineUpdatePipelineSelfMutation",
    ]);
  });

  it("lists the summed-up warnings for --verbose, the step's own role included", () => {
    // A CodeBuildStep's project creates its role; the statement from rolePolicyStatements joins its DefaultPolicy.
    const { warnings, unlisted } = generated();
    expect(unlisted).toContain(check);
    expect(unlisted).toContain(
      `IAM policy SynthRoleDefaultPolicyE17FAFBF: Resource "*" for ec2:DescribeRegions; no relation inferred. ${NAME_THE_RESOURCE}`,
    );
    expect(unlisted).toHaveLength(17);
    expect(unlisted.filter((warning) => warnings.includes(warning))).toEqual([]);
  });
});

const arn = (id: string): Json => ({ "Fn::GetAtt": [id, "Arn"] });
const PIPELINES = "aws-cdk-lib.pipelines.CodePipeline";
const ROLE = "aws-cdk-lib.aws_iam.Role";
const policy = (path: string, roles: readonly string[], resource: Json): TestResource => ({
  type: "AWS::IAM::Policy",
  path,
  properties: {
    PolicyDocument: {
      Statement: [{ Effect: "Allow", Action: "s3:GetObject", Resource: resource }],
    },
    Roles: roles.map((role) => ({ Ref: role })),
  },
});
const resources = (
  rolePath: string,
  roles: readonly string[] = ["R"],
): Record<string, TestResource> => ({
  R: { type: "AWS::IAM::Role", path: `${rolePath}/Resource` },
  Other: { type: "AWS::IAM::Role", path: "Other/Resource" },
  Fn: { type: "AWS::Lambda::Function", path: "Fn/Resource", properties: { Role: arn("R") } },
  Bucket: { type: "AWS::S3::Bucket", path: "Bucket/Resource" },
  P: policy(`${rolePath}/DefaultPolicy/Resource`, roles, ["*", arn("Bucket")]),
});
const summary = (count: number) =>
  `CDK Pipelines S/P: IAM warnings on the roles it creates are not listed (${count}); ${REST}`;

describe("which roles count as CDK Pipelines' own", () => {
  it.each([
    "P/Pipeline/Role",
    "P/CodeBuildActionRole",
    "P/UpdatePipeline/SelfMutation/Role",
    "P/Assets/FileRole",
    "P/Assets/DockerRole",
    "P/Pipeline/Source/repo/CodePipelineActionRole",
  ])("%s, with the same diagram", (rolePath) => {
    const own = generate(assembly(resources(rolePath), "S", { P: PIPELINES, [rolePath]: ROLE }));
    const plain = generate(assembly(resources(rolePath)));
    expect(own.warnings).toEqual([summary(1)]);
    expect(plain.warnings).toEqual([
      `IAM policy P: Resource "*" for s3:GetObject; no relation inferred. ${NAME_THE_RESOURCE}`,
    ]);
    expect(own.model).toBe(plain.model);
  });

  it.each([
    ["a role below a step", "P/Pipeline/Build/Synth/CdkBuildProject/Role", PIPELINES, ROLE],
    [
      "a role at a listed path outside a CodePipeline",
      "P/Pipeline/Role",
      "constructs.Construct",
      ROLE,
    ],
    ["a construct of another class at a listed path", "P/Pipeline/Role", PIPELINES, "x.MyRole"],
    ["a listed path that only starts the same", "P/Pipeline/RoleX", PIPELINES, ROLE],
    ["a longer id than CodeBuildActionRole", "P/CodeBuildActionRoleX", PIPELINES, ROLE],
    ["CodeBuildActionRole deeper down", "P/Extra/CodeBuildActionRole", PIPELINES, ROLE],
    [
      "a longer id than the self-mutation role",
      "P/UpdatePipeline/SelfMutation/RoleX",
      PIPELINES,
      ROLE,
    ],
    [
      "the self-mutation role path deeper down",
      "P/Extra/UpdatePipeline/SelfMutation/Role",
      PIPELINES,
      ROLE,
    ],
    ["a longer id than the asset role", "P/Assets/FileRoleX", PIPELINES, ROLE],
    ["the asset role path deeper down", "P/Extra/Assets/FileRole", PIPELINES, ROLE],
    ["the service role path deeper down", "P/Extra/Pipeline/Role", PIPELINES, ROLE],
    [
      "a longer id than an action role",
      "P/Pipeline/Source/repo/CodePipelineActionRoleX",
      PIPELINES,
      ROLE,
    ],
    [
      "an action role path deeper down",
      "P/Extra/Pipeline/Source/repo/CodePipelineActionRole",
      PIPELINES,
      ROLE,
    ],
    [
      "the role of an action outside the Source stage",
      "P/Pipeline/Notify/Ping/CodePipelineActionRole",
      PIPELINES,
      ROLE,
    ],
    [
      "a listed path one level deeper",
      "P/Pipeline/Source/a/b/CodePipelineActionRole",
      PIPELINES,
      ROLE,
    ],
  ])("not %s", (_, rolePath, pipelineFqn, roleFqn) => {
    const { warnings } = generate(
      assembly(resources(rolePath), "S", { P: pipelineFqn, [rolePath]: roleFqn }),
    );
    expect(warnings).toEqual([
      `IAM policy P: Resource "*" for s3:GetObject; no relation inferred. ${NAME_THE_RESOURCE}`,
    ]);
  });

  it("lists a policy attached to one of them and to another role", () => {
    const rolePath = "P/Pipeline/Role";
    const { warnings } = generate(
      assembly(resources(rolePath, ["R", "Other"]), "S", { P: PIPELINES, [rolePath]: ROLE }),
    );
    expect(warnings).toEqual([
      `IAM policy P: Resource "*" for s3:GetObject; no relation inferred. ${NAME_THE_RESOURCE}`,
    ]);
  });

  it("lists a policy of the user's that is attached to one of them", () => {
    const rolePath = "P/CodeBuildActionRole";
    const two = {
      ...resources(rolePath),
      Q: policy("Mine/Resource", ["R"], "arn:aws:s3:::outside"),
    };
    const { warnings } = generate(assembly(two, "S", { P: PIPELINES, [rolePath]: ROLE }));
    expect(warnings).toEqual([
      summary(1),
      `IAM policy Q: resource "arn:aws:s3:::outside" is not in this stack; no relation inferred. ${BUILD_THE_ARN}`,
    ]);
  });

  it("counts every warning of the policy", () => {
    const rolePath = "P/CodeBuildActionRole";
    const two = {
      ...resources(rolePath),
      P: policy(`${rolePath}/DefaultPolicy/Resource`, ["R"], ["*", "arn:aws:s3:::outside"]),
    };
    const { warnings } = generate(assembly(two, "S", { P: PIPELINES, [rolePath]: ROLE }));
    expect(warnings).toEqual([summary(2)]);
  });

  it("counts a policy whose role only an action of the pipeline refers to", () => {
    const rolePath = "P/CodeBuildActionRole";
    const unused = {
      ...resources(rolePath),
      Fn: { type: "AWS::Lambda::Function", path: "Fn/Resource" },
      Pipeline: {
        type: "AWS::CodePipeline::Pipeline",
        path: "P/Pipeline/Resource",
        properties: { Stages: [{ Actions: [{ RoleArn: arn("R") }] }] },
      },
    };
    const { warnings } = generate(assembly(unused, "S", { P: PIPELINES, [rolePath]: ROLE }));
    expect(warnings).toEqual([summary(1)]);
  });
});
