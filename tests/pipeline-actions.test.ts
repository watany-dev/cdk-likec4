import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App, Duration, Stack } from "aws-cdk-lib";
import { AutoScalingGroup } from "aws-cdk-lib/aws-autoscaling";
import { BuildSpec, PipelineProject } from "aws-cdk-lib/aws-codebuild";
import { Repository } from "aws-cdk-lib/aws-codecommit";
import {
  EcsApplication,
  EcsDeploymentGroup,
  ServerDeploymentGroup,
} from "aws-cdk-lib/aws-codedeploy";
import { Artifact, Pipeline } from "aws-cdk-lib/aws-codepipeline";
import {
  CodeBuildAction,
  CodeCommitSourceAction,
  CodeDeployEcsDeployAction,
  CodeDeployServerDeployAction,
  EcsDeployAction,
  S3DeployAction,
} from "aws-cdk-lib/aws-codepipeline-actions";
import { InstanceClass, InstanceSize, InstanceType, MachineImage, Vpc } from "aws-cdk-lib/aws-ec2";
import {
  Cluster,
  ContainerImage,
  DeploymentControllerType,
  FargateService,
  FargateTaskDefinition,
} from "aws-cdk-lib/aws-ecs";
import {
  ApplicationLoadBalancer,
  ApplicationTargetGroup,
  TargetType,
} from "aws-cdk-lib/aws-elasticloadbalancingv2";
import { Bucket } from "aws-cdk-lib/aws-s3";
import { LikeC4 } from "likec4";
import type { IServerDeploymentGroup } from "aws-cdk-lib/aws-codedeploy";
import type { IVpc } from "aws-cdk-lib/aws-ec2";
import type { ICluster } from "aws-cdk-lib/aws-ecs";
import type { IBucket } from "aws-cdk-lib/aws-s3";
import { afterAll, describe, expect, it } from "vite-plus/test";
import { loadAssembly } from "../src/cli/load.js";
import { generate } from "../src/core/index.js";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function service(stack: Stack, id: string, cluster: ICluster, codeDeploy: boolean) {
  const taskDefinition = new FargateTaskDefinition(stack, `${id}Task`);
  taskDefinition.addContainer("App", {
    image: ContainerImage.fromRegistry("public.ecr.aws/nginx/nginx"),
    portMappings: [{ containerPort: 80 }],
  });
  return new FargateService(stack, id, {
    cluster,
    taskDefinition,
    ...(codeDeploy ? { deploymentController: { type: DeploymentControllerType.CODE_DEPLOY } } : {}),
  });
}

function synthPipeline(): string {
  const outdir = mkdtempSync(join(tmpdir(), "cdk-likec4-actions-"));
  dirs.push(outdir);
  const app = new App({
    outdir,
    analyticsReporting: false,
    context: { "aws:cdk:enable-path-metadata": true, "aws:cdk:enable-asset-metadata": true },
  });
  const stack = new Stack(app, "Delivery");
  const vpc = new Vpc(stack, "Vpc", { maxAzs: 2, natGateways: 0 }) as unknown as IVpc;
  const cluster = new Cluster(stack, "Cluster", { vpc }) as unknown as ICluster;
  const rolling = service(stack, "Rolling", cluster, false);
  const blueGreen = service(stack, "BlueGreen", cluster, true);
  const alb = new ApplicationLoadBalancer(stack, "Alb", { vpc });
  const blue = new ApplicationTargetGroup(stack, "Blue", {
    vpc,
    port: 80,
    targetType: TargetType.IP,
  });
  const green = new ApplicationTargetGroup(stack, "Green", {
    vpc,
    port: 80,
    targetType: TargetType.IP,
  });
  alb.addListener("Listener", { port: 80, defaultTargetGroups: [blue] });
  blueGreen.attachToApplicationTargetGroup(blue);
  const ecsGroup = new EcsDeploymentGroup(stack, "EcsGroup", {
    application: new EcsApplication(stack, "EcsApp"),
    service: blueGreen,
    blueGreenDeploymentConfig: {
      blueTargetGroup: blue,
      greenTargetGroup: green,
      listener: alb.listeners[0] as NonNullable<(typeof alb.listeners)[0]>,
      terminationWaitTime: Duration.minutes(0),
    },
  });
  const fleet = new AutoScalingGroup(stack, "Fleet", {
    vpc,
    instanceType: InstanceType.of(InstanceClass.T3, InstanceSize.MICRO),
    machineImage: MachineImage.latestAmazonLinux2023(),
  });
  const serverGroup = new ServerDeploymentGroup(stack, "ServerGroup", {
    autoScalingGroups: [fleet],
  }) as unknown as IServerDeploymentGroup;
  const site = new Bucket(stack, "Site") as unknown as IBucket;
  const build = new PipelineProject(stack, "Build", {
    buildSpec: BuildSpec.fromObject({ version: "0.2", phases: { build: { commands: ["true"] } } }),
  });

  const source = new Artifact("Source");
  const built = new Artifact("Built");
  new Pipeline(stack, "Pipeline", {
    stages: [
      {
        stageName: "Source",
        actions: [
          new CodeCommitSourceAction({
            actionName: "Source",
            repository: new Repository(stack, "Repo", { repositoryName: "app" }),
            output: source,
          }),
        ],
      },
      {
        stageName: "Build",
        actions: [
          new CodeBuildAction({
            actionName: "Build",
            project: build,
            input: source,
            outputs: [built],
          }),
        ],
      },
      {
        stageName: "Deploy",
        actions: [
          new S3DeployAction({ actionName: "Site", bucket: site, input: built }),
          new EcsDeployAction({ actionName: "Rolling", service: rolling, input: built }),
          new CodeDeployEcsDeployAction({
            actionName: "BlueGreen",
            deploymentGroup: ecsGroup,
            appSpecTemplateInput: built,
            taskDefinitionTemplateInput: built,
          }),
          new CodeDeployServerDeployAction({
            actionName: "Fleet",
            deploymentGroup: serverGroup,
            input: built,
          }),
        ],
      },
    ],
  });
  app.synth();
  return outdir;
}

const arrows = (model: string, from: string) =>
  (model.match(/^ {4}\S+ -\[\w+\]-> \S+ \{$/gm) ?? [])
    .map((line) => line.trim())
    .filter((line) => line.startsWith(`${from} `) || line.includes(`-> ${from} `));

describe("CodePipeline actions", () => {
  it("draws the pipeline → what its CodeDeploy, ECS and S3 actions deploy and its CodeBuild action runs, and no arrow into the pipeline from its artifact bucket", async () => {
    const { model } = generate(loadAssembly(synthPipeline()));
    expect(arrows(model, "pipeline")).toEqual([
      "pipeline -[deploy]-> blueGreenService {",
      "pipeline -[uses]-> build {",
      "pipeline -[read]-> ecsApp {",
      "pipeline -[read]-> ecsGroup {",
      "pipeline -[deploy]-> fleetASG {",
      "pipeline -[read]-> repo {",
      "pipeline -[deploy]-> rollingService {",
      "pipeline -[read]-> serverGroup {",
      "pipeline -[deploy]-> site {",
      "repo -[trigger]-> pipeline {",
    ]);
    expect(model).toMatch(
      /evidence 'Pipeline\w+: AWS::CodePipeline::Pipeline CodeDeployToECS DeploymentGroupName'\n +evidence 'EcsGroup\w+: AWS::CodeDeploy::DeploymentGroup ECSServices\.ServiceName'/,
    );
    expect(model).toMatch(
      /evidence 'Pipeline\w+: AWS::CodePipeline::Pipeline CodeDeploy DeploymentGroupName'\n +evidence 'ServerGroup\w+: AWS::CodeDeploy::DeploymentGroup AutoScalingGroups'/,
    );
    expect(model).toMatch(/evidence 'Pipeline\w+: AWS::CodePipeline::Pipeline ECS ServiceName'/);
    expect(model).toMatch(/evidence 'Pipeline\w+: AWS::CodePipeline::Pipeline S3 BucketName'/);
    const likec4 = await LikeC4.fromSource(model);
    try {
      expect(likec4.getErrors()).toEqual([]);
    } finally {
      await likec4.dispose();
    }
  });
});
