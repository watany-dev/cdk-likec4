import { Stack } from "aws-cdk-lib";
import type { App } from "aws-cdk-lib";
import { LambdaRestApi } from "aws-cdk-lib/aws-apigateway";
import { AttributeType, BillingMode, Table } from "aws-cdk-lib/aws-dynamodb";
import { Code, Function, Runtime } from "aws-cdk-lib/aws-lambda";

export function defineApp(app: App): void {
  const stack = new Stack(app, "OrdersApi");
  const orders = new Table(stack, "Orders", {
    partitionKey: { name: "id", type: AttributeType.STRING },
    billingMode: BillingMode.PAY_PER_REQUEST,
  });
  const handler = new Function(stack, "Handler", {
    runtime: Runtime.NODEJS_22_X,
    handler: "index.handler",
    code: Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: '[]' });"),
    environment: { TABLE_NAME: orders.tableName },
  });
  orders.grantReadWriteData(handler);
  new LambdaRestApi(stack, "Api", { handler });
  handler
    .metricErrors()
    .createAlarm(stack, "HandlerErrors", { threshold: 1, evaluationPeriods: 1 });
}
