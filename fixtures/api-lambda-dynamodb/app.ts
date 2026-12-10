import { Stack } from "aws-cdk-lib";
import type { App } from "aws-cdk-lib";
import { LambdaRestApi } from "aws-cdk-lib/aws-apigateway";
import { SnsAction } from "aws-cdk-lib/aws-cloudwatch-actions";
import { AttributeType, BillingMode, Table, TableEncryption } from "aws-cdk-lib/aws-dynamodb";
import { Key } from "aws-cdk-lib/aws-kms";
import { Code, Function, Runtime } from "aws-cdk-lib/aws-lambda";
import { Topic } from "aws-cdk-lib/aws-sns";

export function defineApp(app: App): void {
  const stack = new Stack(app, "OrdersApi");
  const ordersKey = new Key(stack, "OrdersKey");
  const orders = new Table(stack, "Orders", {
    partitionKey: { name: "id", type: AttributeType.STRING },
    billingMode: BillingMode.PAY_PER_REQUEST,
    encryption: TableEncryption.CUSTOMER_MANAGED,
    encryptionKey: ordersKey,
  });
  const handler = new Function(stack, "Handler", {
    runtime: Runtime.NODEJS_22_X,
    handler: "index.handler",
    code: Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: '[]' });"),
    environment: { TABLE_NAME: orders.tableName },
  });
  orders.grantReadWriteData(handler);
  new LambdaRestApi(stack, "Api", { handler });
  const alerts = new Topic(stack, "Alerts");
  handler
    .metricErrors()
    .createAlarm(stack, "HandlerErrors", { threshold: 1, evaluationPeriods: 1 })
    .addAlarmAction(new SnsAction(alerts));
}
