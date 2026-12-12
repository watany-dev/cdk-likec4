import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App, Stack, Stage } from "aws-cdk-lib";
import type { Construct } from "constructs";
import { PolicyStatement, Role, ServicePrincipal } from "aws-cdk-lib/aws-iam";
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
const anything = (action: string) => new PolicyStatement({ actions: [action], resources: ["*"] });

class App1 extends Stage {
  constructor(scope: Construct, id: string, code: string) {
    super(scope, id, { env });
    new Function(new Stack(this, "App"), "Fn", {
      runtime: Runtime.NODEJS_22_X,
      handler: "index.handler",
      code: Code.fromAsset(code),
    });
  }
}

/**
 * A pipeline as BLEA writes one: the synth step runs with the user's own role, a post step adds
 * its own statement, and the deployed Stage has a file asset, so CDK Pipelines makes every role
 * of `CDK_PIPELINES_ROLES` but the Docker one.
 */
function synthPipeline(): string {
  const outdir = mkdtempSync(join(tmpdir(), "cdk-likec4-pipelines-"));
  dirs.push(outdir);
  const code = mkdtempSync(join(tmpdir(), "cdk-likec4-pipelines-code-"));
  dirs.push(code);
  writeFileSync(join(code, "index.js"), "exports.handler = async () => {};\n");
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
  pipeline.addStage(new App1(stack, "Dev", code), {
    post: [
      new CodeBuildStep("Check", {
        commands: ["true"],
        rolePolicyStatements: [anything("sts:GetCallerIdentity")],
      }),
      new ShellStep("Echo", { commands: ["true"] }),
    ],
  });
  app.synth();
  return outdir;
}

describe("roles that CDK Pipelines creates", () => {
  const { warnings } = generate(loadAssembly(synthPipeline()));

  it("folds the warnings on them into one line for the pipeline, and lists those on the user's role and on a step's own role", () => {
    expect(warnings).toEqual([
      "CDK Pipelines Delivery/Pipeline: IAM warnings on the roles it creates are not listed (10); " +
        "they come from its own policies, and from any statement you add to those roles (rolePolicy).",
      'IAM policy PipelineDevCheckRoleDefaultPolicyEFF280E8: Resource "*" for sts:GetCallerIdentity; no relation inferred.',
      'IAM policy SynthRoleDefaultPolicyE17FAFBF: Resource "*" for ec2:DescribeRegions; no relation inferred.',
    ]);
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
  `CDK Pipelines S/P: IAM warnings on the roles it creates are not listed (${count}); ` +
  "they come from its own policies, and from any statement you add to those roles (rolePolicy).";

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
      'IAM policy P: Resource "*" for s3:GetObject; no relation inferred.',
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
      'IAM policy P: Resource "*" for s3:GetObject; no relation inferred.',
    ]);
  });

  it("lists a policy attached to one of them and to another role", () => {
    const rolePath = "P/Pipeline/Role";
    const { warnings } = generate(
      assembly(resources(rolePath, ["R", "Other"]), "S", { P: PIPELINES, [rolePath]: ROLE }),
    );
    expect(warnings).toEqual([
      'IAM policy P: Resource "*" for s3:GetObject; no relation inferred.',
    ]);
  });

  it("counts every warning of every policy on them", () => {
    const rolePath = "P/CodeBuildActionRole";
    const two = {
      ...resources(rolePath),
      Q: policy(`${rolePath}/Extra/Resource`, ["R"], ["*", "arn:aws:s3:::outside"]),
    };
    const { warnings } = generate(assembly(two, "S", { P: PIPELINES, [rolePath]: ROLE }));
    expect(warnings).toEqual([summary(3)]);
  });

  it("counts a policy whose role nothing uses", () => {
    const rolePath = "P/CodeBuildActionRole";
    const unused = {
      ...resources(rolePath),
      Fn: { type: "AWS::Lambda::Function", path: "Fn/Resource" },
    };
    const { warnings } = generate(assembly(unused, "S", { P: PIPELINES, [rolePath]: ROLE }));
    expect(warnings).toEqual([summary(1)]);
  });
});
