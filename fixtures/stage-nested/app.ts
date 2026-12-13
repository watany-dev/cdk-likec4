import { NestedStack, Stack, Stage } from "aws-cdk-lib";
import type { App } from "aws-cdk-lib";
import { Alarm, ComparisonOperator } from "aws-cdk-lib/aws-cloudwatch";
import { AttributeType, BillingMode, Table } from "aws-cdk-lib/aws-dynamodb";
import { Code, Function, Runtime } from "aws-cdk-lib/aws-lambda";
import { SqsEventSource } from "aws-cdk-lib/aws-lambda-event-sources";
import { Queue } from "aws-cdk-lib/aws-sqs";

const code = Code.fromInline("exports.handler = async () => {};");

function fn(scope: NestedStack | Stack, id: string): Function {
  return new Function(scope, id, { runtime: Runtime.NODEJS_22_X, handler: "index.handler", code });
}

/**
 * The same two stacks in the Stages Dev and Prod. In Api, the nested stack Workers consumes the
 * parent's queue and reads Data's table, the nested stack Audit writes to Workers' queue, and the
 * parent's Notifier sends to Workers' queue. Only Prod has the alarm. Dev is environment-agnostic;
 * Prod fixes its region and leaves the account to the CLI, so no account ID is written.
 */
export function defineApp(app: App): void {
  for (const name of ["Dev", "Prod"]) {
    const stage = new Stage(
      app,
      name,
      name === "Prod" ? { env: { region: "ap-northeast-1" } } : {},
    );
    const data = new Stack(stage, "Data");
    const orders = new Table(data, "Orders", {
      partitionKey: { name: "id", type: AttributeType.STRING },
      billingMode: BillingMode.PAY_PER_REQUEST,
    });

    const api = new Stack(stage, "Api");
    const jobs = new Queue(api, "Jobs");
    const workers = new NestedStack(api, "Workers");
    const worker = fn(workers, "Worker");
    worker.addEventSource(new SqsEventSource(jobs));
    orders.grantReadData(worker);
    const failures = new Queue(workers, "Failures");
    failures.grantSendMessages(fn(api, "Notifier"));

    const audit = new NestedStack(api, "Audit");
    failures.grantSendMessages(fn(audit, "Recorder"));

    if (name === "Prod")
      new Alarm(api, "Backlog", {
        metric: jobs.metricApproximateNumberOfMessagesVisible(),
        threshold: 100,
        evaluationPeriods: 1,
        comparisonOperator: ComparisonOperator.GREATER_THAN_THRESHOLD,
      });
  }
}
