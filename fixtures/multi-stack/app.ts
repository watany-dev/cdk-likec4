import { Stack } from "aws-cdk-lib";
import type { App } from "aws-cdk-lib";
import { LambdaRestApi } from "aws-cdk-lib/aws-apigateway";
import { Dashboard, GraphWidget } from "aws-cdk-lib/aws-cloudwatch";
import { AttributeType, BillingMode, Table } from "aws-cdk-lib/aws-dynamodb";
import { Code, Function, Runtime } from "aws-cdk-lib/aws-lambda";
import { SqsEventSource } from "aws-cdk-lib/aws-lambda-event-sources";
import { Queue } from "aws-cdk-lib/aws-sqs";

const code = Code.fromInline("exports.handler = async () => ({ statusCode: 202, body: '' });");

/**
 * Two top-level stacks: Api reads Data's table and queue through CloudFormation exports, and its
 * dashboard graphs the handler and, through an export too, the table.
 */
export function defineApp(app: App): void {
  const data = new Stack(app, "Data");
  const orders = new Table(data, "Orders", {
    partitionKey: { name: "id", type: AttributeType.STRING },
    billingMode: BillingMode.PAY_PER_REQUEST,
  });
  const jobs = new Queue(data, "Jobs");

  const api = new Stack(app, "Api");
  const handler = new Function(api, "Handler", {
    runtime: Runtime.NODEJS_22_X,
    handler: "index.handler",
    code,
    environment: { TABLE_NAME: orders.tableName, QUEUE_URL: jobs.queueUrl },
  });
  orders.grantWriteData(handler);
  jobs.grantSendMessages(handler);
  new LambdaRestApi(api, "Endpoint", { handler });

  const worker = new Function(api, "Worker", {
    runtime: Runtime.NODEJS_22_X,
    handler: "index.handler",
    code,
  });
  worker.addEventSource(new SqsEventSource(jobs));

  new Dashboard(api, "Board", {
    widgets: [
      [
        new GraphWidget({ left: [handler.metricErrors(), handler.metricDuration()] }),
        new GraphWidget({ left: [orders.metricConsumedReadCapacityUnits()] }),
      ],
    ],
  });
}
