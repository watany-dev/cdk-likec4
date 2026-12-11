import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App, Duration, Stack } from "aws-cdk-lib";
import { Schedule } from "aws-cdk-lib/aws-applicationautoscaling";
import { SecurityGroup, Vpc } from "aws-cdk-lib/aws-ec2";
import type { IVpc } from "aws-cdk-lib/aws-ec2";
import { Cluster, ContainerImage } from "aws-cdk-lib/aws-ecs";
import type { ICluster } from "aws-cdk-lib/aws-ecs";
import { ScheduledFargateTask } from "aws-cdk-lib/aws-ecs-patterns";
import {
  AuroraPostgresEngineVersion,
  ClusterInstance,
  DatabaseCluster,
  DatabaseClusterEngine,
} from "aws-cdk-lib/aws-rds";
import { afterAll, describe, expect, it } from "vite-plus/test";
import { loadAssembly } from "../src/cli/load.js";
import { generate } from "../src/core/index.js";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** Issue #44: a scheduled Fargate task with its own security group, let in to an Aurora cluster. */
function synthScheduledTask(): string {
  const outdir = mkdtempSync(join(tmpdir(), "cdk-likec4-scheduled-task-"));
  dirs.push(outdir);
  const app = new App({
    outdir,
    analyticsReporting: false,
    context: { "aws:cdk:enable-path-metadata": true, "aws:cdk:enable-asset-metadata": true },
  });
  const stack = new Stack(app, "Batch");
  // As in fixtures/ecs-fargate: the classes miss their interfaces under exactOptionalPropertyTypes.
  const vpc = new Vpc(stack, "Vpc", { maxAzs: 2, natGateways: 1 }) as unknown as IVpc;
  const cluster = new Cluster(stack, "Cluster", { vpc }) as unknown as ICluster;
  const database = new DatabaseCluster(stack, "Db", {
    engine: DatabaseClusterEngine.auroraPostgres({ version: AuroraPostgresEngineVersion.VER_16_4 }),
    writer: ClusterInstance.serverlessV2("Writer"),
    vpc,
  });
  const jobSg = new SecurityGroup(stack, "JobSg", { vpc });
  new ScheduledFargateTask(stack, "Job", {
    cluster,
    scheduledFargateTaskImageOptions: { image: ContainerImage.fromRegistry("nginx") },
    schedule: Schedule.rate(Duration.hours(1)),
    securityGroups: [jobSg],
  });
  database.connections.allowDefaultPortFrom(jobSg);
  app.synth();
  return outdir;
}

describe("a security group of a task that an EventBridge rule runs", () => {
  it("folds into the task definition, so the SG arrow to the database starts at the task", () => {
    const { model } = generate(loadAssembly(synthScheduledTask()));
    expect(model.match(/^ {4}\S+ -\[connect\]-> \S+ \{$/gm)).toEqual([
      "    jobScheduledTaskDef -[connect]-> db {",
    ]);
    expect(model).not.toMatch(/^ {4}jobSg = /m);
    expect(model).toMatch(
      /jobScheduledTaskDef = ecs 'ScheduledTaskDef' \{[^}]*cfnTypes 'AWS::EC2::SecurityGroup, AWS::ECS::TaskDefinition/,
    );
  });
});
