import type { Template } from "./assembly.js";
import { literalText } from "./cfn-values.js";
import { compare } from "./compare.js";
import type { ResolvedTemplate } from "./cross-stack.js";
import { at, inferFromEnds, quiet, self, valuesAt } from "./infer-ends.js";
import type { Ends } from "./infer-ends.js";
import { placed } from "./infer-metrics.js";
import type { ConstructPath, Edge, Json, InferResult } from "./ir.js";
import { isInPlace, parseArn } from "./names.js";
import type { Place } from "./names.js";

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

const EMITTER_TYPES_BY_SOURCE: Readonly<Record<string, readonly string[]>> = {
  "aws.guardduty": ["AWS::GuardDuty::Detector"],
  "aws.securityhub": ["AWS::SecurityHub::Hub"],
};

/** The `detail-type` of the events that CloudTrail, not the resource, sends for API calls. */
const CLOUDTRAIL_API_CALL = "AWS API Call via CloudTrail";

/**
 * Whether a rule is on the default bus of its own stack's account and region. `EventBusName` takes
 * a name or an ARN; absent, the rule is on that bus. Every account and region has a `default` bus.
 */
function onOwnDefaultBus(name: Json | undefined, place: Place): boolean {
  if (name === undefined || literalText(name) === "default") return true;
  const arn = parseArn(name);
  return (
    arn !== undefined &&
    arn.service === "events" &&
    arn.resource === "event-bus/default" &&
    isInPlace(arn, place)
  );
}

interface PlacedTemplate extends ResolvedTemplate {
  readonly place: Place;
}

export function inferEventPatterns(stack: readonly PlacedTemplate[]): InferResult {
  const edges = new Map<string, Edge>();
  // AWS services send their events only to the default bus of the account and region they are in.
  const rules = stack.flatMap((each) =>
    placed([each], "AWS::Events::Rule").filter(({ resource }) =>
      onOwnDefaultBus(resource.properties.EventBusName, each.place),
    ),
  );
  for (const { resource: rule, element: to } of rules) {
    const detailTypes = valuesAt(rule, "EventPattern.detail-type");
    if (detailTypes.length > 0 && detailTypes.every((each) => each === CLOUDTRAIL_API_CALL))
      continue;
    const sources = valuesAt(rule, "EventPattern.source");
    for (const [source, types] of Object.entries(EMITTER_TYPES_BY_SOURCE)) {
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
