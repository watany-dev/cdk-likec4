import { Stack, Stage } from "aws-cdk-lib";
import type { App } from "aws-cdk-lib";
import { EcsDeploymentGroup } from "aws-cdk-lib/aws-codedeploy";
import { SecurityGroup, SubnetType, Vpc } from "aws-cdk-lib/aws-ec2";
import type { IVpc } from "aws-cdk-lib/aws-ec2";
import {
  Cluster,
  ContainerImage,
  DeploymentControllerType,
  FargateService,
  FargateTaskDefinition,
} from "aws-cdk-lib/aws-ecs";
import type { ICluster } from "aws-cdk-lib/aws-ecs";
import {
  ApplicationLoadBalancer,
  ApplicationTargetGroup,
  TargetType,
} from "aws-cdk-lib/aws-elasticloadbalancingv2";
import { Alias, Key } from "aws-cdk-lib/aws-kms";
import { Code, Function, Runtime } from "aws-cdk-lib/aws-lambda";

const code = Code.fromInline("exports.handler = async () => {};");

/**
 * The same stack App in the Stages Dev and Prod, configured differently, so that its accessories
 * have one owner in one Stage and not in the other. Only Prod swaps the service's target groups with CodeDeploy, only Prod runs a second function in the Workers security group, and the
 * alias names a different key in each Stage.
 */
export function defineApp(app: App): void {
  for (const name of ["Dev", "Prod"]) {
    const prod = name === "Prod";
    const stack = new Stack(new Stage(app, name), "App");
    // aws-cdk-lib's Vpc/Cluster classes are not assignable to their interfaces under this repo's
    // exactOptionalPropertyTypes; the casts only affect type checking.
    const vpc = new Vpc(stack, "Vpc", {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [{ name: "Public", subnetType: SubnetType.PUBLIC }],
    }) as unknown as IVpc;
    const cluster = new Cluster(stack, "Cluster", { vpc }) as unknown as ICluster;
    const taskDefinition = new FargateTaskDefinition(stack, "TaskDef");
    taskDefinition.addContainer("Web", {
      image: ContainerImage.fromRegistry("public.ecr.aws/nginx/nginx:stable"),
      portMappings: [{ containerPort: 80 }],
    });
    const service = new FargateService(stack, "Service", {
      cluster,
      taskDefinition,
      assignPublicIp: true,
      vpcSubnets: { subnetType: SubnetType.PUBLIC },
      deploymentController: {
        type: prod ? DeploymentControllerType.CODE_DEPLOY : DeploymentControllerType.ECS,
      },
    });
    const listener = new ApplicationLoadBalancer(stack, "Lb", {
      vpc,
      internetFacing: true,
    }).addListener("Http", { port: 80 });
    const targetGroup = (id: string) =>
      new ApplicationTargetGroup(stack, id, { vpc, port: 80, targetType: TargetType.IP });
    const blue = targetGroup("Blue");
    blue.addTarget(service);
    listener.addTargetGroups("Default", { targetGroups: [blue] });
    if (prod)
      new EcsDeploymentGroup(stack, "Deploy", {
        service,
        blueGreenDeploymentConfig: {
          blueTargetGroup: blue,
          greenTargetGroup: targetGroup("Green"),
          listener,
        },
      });

    const workers = new SecurityGroup(stack, "Workers", { vpc });
    for (const id of prod ? ["Ingest", "Replay"] : ["Ingest"])
      new Function(stack, id, {
        runtime: Runtime.NODEJS_22_X,
        handler: "index.handler",
        code,
        vpc,
        allowPublicSubnet: true,
        securityGroups: [workers],
      });

    new Alias(stack, "Alias", {
      aliasName: "alias/app",
      targetKey: new Key(stack, prod ? "ProdKey" : "DevKey"),
    });
  }
}
