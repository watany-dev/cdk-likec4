// PROTOTYPE input for comparing how shared security groups are shown. Not a golden fixture.
// Usage: npx tsx prototypes/shared-sg/app.ts <small|large> <outdir>
import { App, Stack } from "aws-cdk-lib";
import {
  Instance,
  InstanceClass,
  InstanceSize,
  InstanceType,
  MachineImage,
  Peer,
  Port,
  SecurityGroup,
  Vpc,
} from "aws-cdk-lib/aws-ec2";
import type { ISecurityGroup, IVpc } from "aws-cdk-lib/aws-ec2";
import {
  Cluster,
  ContainerImage,
  FargateService,
  FargateTaskDefinition,
} from "aws-cdk-lib/aws-ecs";
import type { ICluster } from "aws-cdk-lib/aws-ecs";
import { ApplicationLoadBalancer } from "aws-cdk-lib/aws-elasticloadbalancingv2";
import { Code, Function, Runtime } from "aws-cdk-lib/aws-lambda";
import {
  DatabaseInstance,
  DatabaseInstanceEngine,
  PostgresEngineVersion,
} from "aws-cdk-lib/aws-rds";

const instanceType = InstanceType.of(InstanceClass.T3, InstanceSize.MICRO);

export function define(app: App, size: "small" | "large"): void {
  const stack = new Stack(app, size === "small" ? "SharedSgSmall" : "SharedSgLarge");
  const vpc = new Vpc(stack, "Vpc", { maxAzs: 2, natGateways: 1 }) as unknown as IVpc;
  const cluster = new Cluster(stack, "Cluster", { vpc }) as unknown as ICluster;
  const group = (id: string) =>
    new SecurityGroup(stack, id, { vpc, allowAllOutbound: true }) as unknown as ISecurityGroup;
  const appSg = group("AppSg");
  const dbSg = group("DbSg");
  const albSg = group("AlbSg");
  albSg.addIngressRule(Peer.anyIpv4(), Port.tcp(443));
  appSg.addIngressRule(albSg, Port.tcp(8080), "from ALB");
  dbSg.addIngressRule(appSg, Port.tcp(5432), "from app");

  new ApplicationLoadBalancer(stack, "Alb", { vpc, internetFacing: true, securityGroup: albSg });
  new DatabaseInstance(stack, "Db", {
    engine: DatabaseInstanceEngine.postgres({ version: PostgresEngineVersion.VER_16 }),
    vpc,
    securityGroups: [dbSg],
  });

  const instance = (id: string, securityGroup: ISecurityGroup) =>
    new Instance(stack, id, {
      vpc,
      instanceType,
      machineImage: MachineImage.latestAmazonLinux2023(),
      securityGroup,
    });
  const service = (id: string, securityGroups: ISecurityGroup[]) => {
    const taskDefinition = new FargateTaskDefinition(stack, `${id}Task`);
    taskDefinition.addContainer("App", {
      image: ContainerImage.fromRegistry("public.ecr.aws/nginx/nginx:stable"),
    });
    return new FargateService(stack, id, { cluster, taskDefinition, securityGroups });
  };
  const lambda = (id: string, securityGroups: ISecurityGroup[]) =>
    new Function(stack, id, {
      runtime: Runtime.NODEJS_22_X,
      handler: "index.handler",
      code: Code.fromInline("exports.handler = async () => {};"),
      vpc,
      securityGroups,
    });

  if (size === "small") {
    // AppSg: 2 EC2 + 1 ECS service. A Lambda with a group of its own reaches the database too.
    instance("Web1", appSg);
    instance("Web2", appSg);
    service("Api", [appSg]);
    const jobSg = group("JobSg");
    dbSg.addIngressRule(jobSg, Port.tcp(5432), "from job");
    lambda("Job", [jobSg]);
    return;
  }
  // AppSg: 3 EC2 + 2 ECS services + 2 Lambdas. ToolsSg: a bastion and 2 Lambdas reach the
  // database and the app. CacheSg: one more peer of AppSg.
  for (const id of ["Web1", "Web2", "Web3"]) instance(id, appSg);
  service("Api", [appSg]);
  service("Worker", [appSg]);
  lambda("Thumbnail", [appSg]);
  lambda("Notify", [appSg]);
  const toolsSg = group("ToolsSg");
  appSg.addIngressRule(toolsSg, Port.tcp(22), "from tools");
  dbSg.addIngressRule(toolsSg, Port.tcp(5432), "from tools");
  instance("Bastion", toolsSg);
  lambda("Migrate", [toolsSg]);
  lambda("Report", [toolsSg]);
  const cacheSg = group("CacheSg");
  cacheSg.addIngressRule(appSg, Port.tcp(6379), "from app");
  new Instance(stack, "Cache", {
    vpc,
    instanceType,
    machineImage: MachineImage.latestAmazonLinux2023(),
    securityGroup: cacheSg,
  });
}

export function synth(size: "small" | "large", outdir: string): void {
  const app = new App({
    outdir,
    analyticsReporting: false,
    context: {
      "@aws-cdk/core:checkSecretUsage": true,
      "aws:cdk:enable-path-metadata": true,
      "aws:cdk:enable-asset-metadata": true,
    },
  });
  define(app, size);
  app.synth();
}

if (process.argv[1]?.endsWith("app.ts") === true) {
  const [size, outdir] = process.argv.slice(2);
  if ((size !== "small" && size !== "large") || outdir === undefined)
    throw new Error("Usage: app.ts <small|large> <outdir>");
  synth(size, outdir);
}
