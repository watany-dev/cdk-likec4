import { Stack } from "aws-cdk-lib";
import type { App } from "aws-cdk-lib";
import { Vpc } from "aws-cdk-lib/aws-ec2";
import type { IVpc } from "aws-cdk-lib/aws-ec2";
import { Cluster, ContainerImage } from "aws-cdk-lib/aws-ecs";
import type { ICluster } from "aws-cdk-lib/aws-ecs";
import { ApplicationLoadBalancedFargateService } from "aws-cdk-lib/aws-ecs-patterns";
import {
  AuroraPostgresEngineVersion,
  ClusterInstance,
  DatabaseCluster,
  DatabaseClusterEngine,
} from "aws-cdk-lib/aws-rds";
import { Bucket } from "aws-cdk-lib/aws-s3";

export function defineApp(app: App): void {
  const stack = new Stack(app, "WebService");
  // aws-cdk-lib's Vpc/Cluster classes are not assignable to their interfaces under this repo's
  // exactOptionalPropertyTypes; the casts only affect type checking.
  const vpc = new Vpc(stack, "Vpc", { maxAzs: 2, natGateways: 1 }) as unknown as IVpc;
  const cluster = new Cluster(stack, "Cluster", { vpc }) as unknown as ICluster;
  const uploads = new Bucket(stack, "Uploads");
  const web = new ApplicationLoadBalancedFargateService(stack, "Web", {
    cluster,
    desiredCount: 1,
    taskImageOptions: {
      image: ContainerImage.fromRegistry("public.ecr.aws/nginx/nginx:stable"),
      containerPort: 80,
    },
  });
  uploads.grantReadWrite(web.taskDefinition.taskRole);
  // The service reaches the database only through an SG-to-SG ingress rule, with no IAM grant.
  const database = new DatabaseCluster(stack, "Database", {
    engine: DatabaseClusterEngine.auroraPostgres({ version: AuroraPostgresEngineVersion.VER_16_4 }),
    writer: ClusterInstance.serverlessV2("Writer"),
    vpc,
  });
  database.connections.allowDefaultPortFrom(web.service);
}
