import { Stack } from "aws-cdk-lib";
import type { App } from "aws-cdk-lib";
import { AutoScalingGroup } from "aws-cdk-lib/aws-autoscaling";
import {
  Instance,
  InstanceClass,
  InstanceSize,
  InstanceType,
  LaunchTemplate,
  MachineImage,
  Port,
  SecurityGroup,
  Vpc,
} from "aws-cdk-lib/aws-ec2";
import type { ISecurityGroup, IVpc } from "aws-cdk-lib/aws-ec2";
import { ApplicationLoadBalancer } from "aws-cdk-lib/aws-elasticloadbalancingv2";
import { Construct } from "constructs";

const instanceType = InstanceType.of(InstanceClass.T3, InstanceSize.MICRO);
const machineImage = MachineImage.latestAmazonLinux2023();

export function defineApp(app: App): void {
  const stack = new Stack(app, "Ec2Web");
  // aws-cdk-lib's Vpc class is not assignable to IVpc under exactOptionalPropertyTypes.
  const vpc = new Vpc(stack, "Vpc", { maxAzs: 2, natGateways: 1 }) as unknown as IVpc;
  const appSg = new SecurityGroup(stack, "AppSg", { vpc }) as unknown as ISecurityGroup;
  const alb = new ApplicationLoadBalancer(stack, "Alb", { vpc, internetFacing: true });
  appSg.connections.allowFrom(alb, Port.tcp(80));
  for (const id of ["Web0", "Web1"])
    new Instance(stack, id, { vpc, instanceType, machineImage, securityGroup: appSg });
  const web = new AutoScalingGroup(stack, "WebAsg", {
    vpc,
    instanceType,
    machineImage,
    securityGroup: appSg,
  });
  web.scaleOnCpuUtilization("KeepSpareCpu", { targetUtilizationPercent: 50 });

  const worker = new Construct(stack, "Worker");
  worker.node.setContext(
    "@aws-cdk/aws-autoscaling:generateLaunchTemplateInsteadOfLaunchConfig",
    true,
  );
  new AutoScalingGroup(worker, "Asg", { vpc, instanceType, machineImage });

  const batch = new LaunchTemplate(stack, "BatchTemplate", {
    instanceType,
    machineImage,
    securityGroup: new SecurityGroup(stack, "BatchSg", { vpc }) as unknown as ISecurityGroup,
  });
  for (const id of ["BatchA", "BatchB"])
    new AutoScalingGroup(stack, id, { vpc, launchTemplate: batch });
}
