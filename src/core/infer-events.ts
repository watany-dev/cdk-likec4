import type { Template } from "./assembly.js";
import { at, inferFromEnds, self } from "./infer-ends.js";
import type { Ends } from "./infer-ends.js";
import type { InferResult } from "./infer-iam.js";
import type { ConstructPath } from "./ir.js";

/** Event emitter → receiver, per CloudFormation type. */
const EVENT_SOURCES: Readonly<Record<string, Ends>> = {
  "AWS::Lambda::EventSourceMapping": (r) => [at(r, "EventSourceArn"), at(r, "FunctionName")],
  "AWS::SNS::Subscription": (r) => [at(r, "TopicArn"), at(r, "Endpoint")],
  "AWS::S3::Bucket": (r) => [
    self(r),
    at(
      r,
      "NotificationConfiguration.LambdaFunctionConfigurations.Function",
      "NotificationConfiguration.QueueConfigurations.Queue",
      "NotificationConfiguration.TopicConfigurations.Topic",
    ),
  ],
  "Custom::S3BucketNotifications": (r) => [
    at(r, "BucketName"),
    at(
      r,
      "NotificationConfiguration.LambdaFunctionConfigurations.LambdaFunctionArn",
      "NotificationConfiguration.QueueConfigurations.QueueArn",
      "NotificationConfiguration.TopicConfigurations.TopicArn",
    ),
  ],
  "AWS::Events::Rule": (r) => [self(r), at(r, "Targets.Arn")],
};

export function inferEvents(
  template: Template,
  absorbedBy: ReadonlyMap<string, ConstructPath>,
): InferResult {
  return inferFromEnds(
    EVENT_SOURCES,
    { kind: "trigger", via: "event-source", confidence: "high", warningSubject: "Event source" },
    template,
    absorbedBy,
  );
}
