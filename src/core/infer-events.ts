import type { Template } from "./assembly.js";
import { compare } from "./compare.js";
import type { ResolvedTemplate } from "./cross-stack.js";
import { at, inferFromEnds, quiet, self } from "./infer-ends.js";
import type { Ends } from "./infer-ends.js";
import type { InferResult } from "./infer-iam.js";
import { placed } from "./infer-metrics.js";
import type { ConstructPath, Edge, Json } from "./ir.js";

const ADDRESS_PROTOCOLS: readonly (Json | undefined)[] = [
  "email",
  "email-json",
  "sms",
  "http",
  "https",
];

/** Event emitter → receiver, per CloudFormation type. */
const EVENT_SOURCES: Readonly<Record<string, Ends>> = {
  "AWS::Lambda::EventSourceMapping": (r) => [at(r, "EventSourceArn"), at(r, "FunctionName")],
  "AWS::SNS::Subscription": (r) => [
    at(r, "TopicArn"),
    ADDRESS_PROTOCOLS.includes(r.properties.Protocol)
      ? quiet(at(r, "Endpoint"))
      : at(r, "Endpoint"),
  ],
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
  hidden: ReadonlySet<string> = new Set(),
): InferResult {
  return inferFromEnds(
    EVENT_SOURCES,
    { kind: "trigger", via: "event-source", confidence: "high", warningSubject: "Event source" },
    template,
    absorbedBy,
    hidden,
  );
}

/** `EventPattern.source` of an AWS service → the CloudFormation types that emit its events. */
const EVENT_PATTERN_SOURCES: Readonly<Record<string, readonly string[]>> = {
  "aws.guardduty": ["AWS::GuardDuty::Detector"],
  "aws.securityhub": ["AWS::SecurityHub::Hub"],
};

/** The `detail-type` of the events that CloudTrail, not the resource, sends for API calls. */
const CLOUDTRAIL_API_CALL = "AWS API Call via CloudTrail";

/**
 * Relations to each rule on the default bus from the one element of the stack (its nested stacks
 * included) that emits the events of a service its `EventPattern.source` names.
 */
export function inferEventPatterns(stack: readonly ResolvedTemplate[]): InferResult {
  const edges = new Map<string, Edge>();
  for (const { resource: rule, element: to } of placed(stack, "AWS::Events::Rule")) {
    // AWS services send their events only to the default bus.
    if ((rule.properties.EventBusName ?? "default") !== "default") continue;
    const detailTypes = at(rule, "EventPattern.detail-type").values;
    if (detailTypes.length > 0 && detailTypes.every((each) => each === CLOUDTRAIL_API_CALL))
      continue;
    const sources = at(rule, "EventPattern.source").values;
    for (const [source, types] of Object.entries(EVENT_PATTERN_SOURCES)) {
      if (!sources.includes(source)) continue;
      const emitters = types.flatMap((type) => placed(stack, type));
      const [from, ...others] = new Set(emitters.map(({ element }) => element));
      if (from === undefined || others.length > 0 || from === to) continue;
      const key = JSON.stringify([from, to]);
      const evidence = new Set([
        ...(edges.get(key)?.evidence ?? []),
        `${rule.logicalId}: ${rule.type}`,
        ...emitters.map(
          ({ resource }) => `${resource.logicalId}: ${resource.type} source ${source}`,
        ),
      ]);
      edges.set(key, {
        from,
        to,
        kind: "trigger",
        via: "event-source",
        confidence: "medium",
        evidence: [...evidence].sort(compare),
      });
    }
  }
  return { edges: [...edges.values()], warnings: [] };
}
