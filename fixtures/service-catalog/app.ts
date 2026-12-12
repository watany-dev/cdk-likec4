import { Stack } from "aws-cdk-lib";
import type { App } from "aws-cdk-lib";
import { Code, Function, Runtime } from "aws-cdk-lib/aws-lambda";
import { Bucket } from "aws-cdk-lib/aws-s3";
import {
  CloudFormationProduct,
  CloudFormationTemplate,
  Portfolio,
  ProductStack,
} from "aws-cdk-lib/aws-servicecatalog";
import { Topic } from "aws-cdk-lib/aws-sns";

/** What each account provisions from the catalog: a bucket, a topic and a function that uses both. */
class Baseline extends ProductStack {
  constructor(scope: Stack, id: string) {
    super(scope, id);
    const reports = new Bucket(this, "Reports");
    const alerts = new Topic(this, "Alerts");
    const reporter = new Function(this, "Reporter", {
      runtime: Runtime.NODEJS_22_X,
      handler: "index.handler",
      code: Code.fromInline("exports.handler = async () => {};"),
    });
    reports.grantWrite(reporter);
    alerts.grantPublish(reporter);
  }
}

/**
 * A Service Catalog portfolio with one product. The product's template is the ProductStack
 * Baseline, which CDK writes to an asset file instead of a stack template.
 */
export function defineApp(app: App): void {
  const stack = new Stack(app, "Catalog");
  const portfolio = new Portfolio(stack, "Portfolio", {
    displayName: "Baseline",
    providerName: "Platform team",
  });
  const product = new CloudFormationProduct(stack, "Product", {
    productName: "Baseline",
    owner: "Platform team",
    productVersions: [
      {
        productVersionName: "v1",
        cloudFormationTemplate: CloudFormationTemplate.fromProductStack(
          new Baseline(stack, "Baseline"),
        ),
      },
    ],
  });
  portfolio.addProduct(product);
}
