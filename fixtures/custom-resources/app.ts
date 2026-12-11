import { CustomResource, Duration, Stack } from "aws-cdk-lib";
import type { App } from "aws-cdk-lib";
import { AttributeType, BillingMode, Table } from "aws-cdk-lib/aws-dynamodb";
import { Code, Function, Runtime } from "aws-cdk-lib/aws-lambda";
import { Bucket } from "aws-cdk-lib/aws-s3";
import type { IBucket } from "aws-cdk-lib/aws-s3";
import { BucketDeployment, Source } from "aws-cdk-lib/aws-s3-deployment";
import { Provider } from "aws-cdk-lib/custom-resources";

const inline = (body: string) => Code.fromInline(`exports.handler = async () => (${body});`);

export function defineApp(app: App): void {
  const stack = new Stack(app, "Site");
  // aws-cdk-lib's class types do not satisfy its interfaces under exactOptionalPropertyTypes; the
  // cast only affects type checking.
  const website = new Bucket(stack, "Website") as unknown as IBucket;
  new BucketDeployment(stack, "DeployWebsite", {
    sources: [Source.data("index.html", "<h1>hello</h1>")],
    destinationBucket: website,
  });
  // Same settings share DeployWebsite's handler, which loads only DeployWebsite's AwsCliLayer.
  new BucketDeployment(stack, "DeployDocs", {
    sources: [Source.data("docs.html", "<h1>docs</h1>")],
    destinationBucket: website,
    destinationKeyPrefix: "docs/",
  });
  // Another memory size gets another singleton handler.
  new BucketDeployment(stack, "DeployAssets", {
    sources: [Source.data("app.js", "console.log('hello');")],
    destinationBucket: website,
    destinationKeyPrefix: "assets/",
    memoryLimit: 512,
  });

  const seeds = new Table(stack, "Seeds", {
    partitionKey: { name: "id", type: AttributeType.STRING },
    billingMode: BillingMode.PAY_PER_REQUEST,
  });
  const onEvent = new Function(stack, "SeedHandler", {
    runtime: Runtime.NODEJS_22_X,
    handler: "index.handler",
    code: inline("{ PhysicalResourceId: 'seed' }"),
    environment: { TABLE_NAME: seeds.tableName },
  });
  seeds.grantWriteData(onEvent);
  const isComplete = new Function(stack, "SeedStatus", {
    runtime: Runtime.NODEJS_22_X,
    handler: "index.handler",
    code: inline("{ IsComplete: true }"),
  });
  const provider = new Provider(stack, "SeedProvider", {
    onEventHandler: onEvent,
    isCompleteHandler: isComplete,
    totalTimeout: Duration.minutes(10),
  });
  new CustomResource(stack, "Seed", { serviceToken: provider.serviceToken });

  const legacy = new Function(stack, "LegacyProvider", {
    runtime: Runtime.NODEJS_22_X,
    handler: "index.handler",
    code: inline("{ PhysicalResourceId: 'legacy' }"),
  });
  new CustomResource(stack, "Legacy", { serviceToken: legacy.functionArn });
}
