import { Duration, RemovalPolicy, Stack } from "aws-cdk-lib";
import type { App } from "aws-cdk-lib";
import { AttributeType, BillingMode, Table } from "aws-cdk-lib/aws-dynamodb";
import { Rule, Schedule } from "aws-cdk-lib/aws-events";
import { LambdaFunction } from "aws-cdk-lib/aws-events-targets";
import { Code, Function, Runtime } from "aws-cdk-lib/aws-lambda";
import { SqsEventSource } from "aws-cdk-lib/aws-lambda-event-sources";
import { Bucket, EventType } from "aws-cdk-lib/aws-s3";
import { SqsDestination } from "aws-cdk-lib/aws-s3-notifications";
import { Topic } from "aws-cdk-lib/aws-sns";
import { SqsSubscription } from "aws-cdk-lib/aws-sns-subscriptions";
import { Queue } from "aws-cdk-lib/aws-sqs";

const code = Code.fromInline("exports.handler = async () => {};");

export function defineApp(app: App): void {
  const stack = new Stack(app, "EventPipeline");
  const jobs = new Queue(stack, "Jobs");
  const audit = new Queue(stack, "AuditQueue");
  const notifications = new Topic(stack, "Notifications");
  notifications.addSubscription(new SqsSubscription(audit));
  const results = new Table(stack, "Results", {
    partitionKey: { name: "jobId", type: AttributeType.STRING },
    billingMode: BillingMode.PAY_PER_REQUEST,
  });
  // Both add a CDK-internal handler Lambda directly under the stack, which the diagram hides.
  const archive = new Bucket(stack, "Archive", {
    removalPolicy: RemovalPolicy.DESTROY,
    autoDeleteObjects: true,
  });
  archive.addEventNotification(EventType.OBJECT_CREATED, new SqsDestination(audit));

  const producer = new Function(stack, "Producer", {
    runtime: Runtime.NODEJS_22_X,
    handler: "index.handler",
    code,
  });
  jobs.grantSendMessages(producer);
  new Rule(stack, "Nightly", {
    schedule: Schedule.rate(Duration.days(1)),
    targets: [new LambdaFunction(producer)],
  });

  const worker = new Function(stack, "Worker", {
    runtime: Runtime.NODEJS_22_X,
    handler: "index.handler",
    code,
  });
  worker.addEventSource(new SqsEventSource(jobs));
  results.grantWriteData(worker);
  archive.grantPut(worker);
  notifications.grantPublish(worker);
}
