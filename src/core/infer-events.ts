import type { CfnResource, Template } from "./assembly.js";
import { referencedIds } from "./infer-iam.js";
import { isJsonObject } from "./ir.js";
import type { ConstructPath, Edge, Json } from "./ir.js";
import type { InferResult } from "./infer-iam.js";

interface End {
  /** Property name used in warnings. */
  readonly name: string;
  readonly value: Json | undefined;
}

type Ends = (resource: CfnResource) => readonly [from: End, to: End];

const self = (resource: CfnResource): End => ({ name: "self", value: { Ref: resource.logicalId } });

function field(items: Json | undefined, keys: readonly string[]): Json[] {
  const list = items === undefined ? [] : Array.isArray(items) ? items : [items];
  return list
    .filter(isJsonObject)
    .flatMap((item) => keys.map((key) => item[key]).filter((value) => value !== undefined));
}

/** CloudFormation spells the destination `Function`; the S3 API used by CDK's custom resource spells it `LambdaFunctionArn`. */
function notificationTargets(configuration: Json | undefined): End {
  const value = isJsonObject(configuration)
    ? [
        ...field(configuration.LambdaFunctionConfigurations, ["Function", "LambdaFunctionArn"]),
        ...field(configuration.QueueConfigurations, ["Queue", "QueueArn"]),
        ...field(configuration.TopicConfigurations, ["Topic", "TopicArn"]),
      ]
    : [];
  return { name: "NotificationConfiguration", value };
}

const prop = (resource: CfnResource, name: string): End => ({
  name,
  value: resource.properties[name],
});

/** Event emitter → receiver, per CloudFormation type. */
export const EVENT_SOURCES: Readonly<Record<string, Ends>> = {
  "AWS::Lambda::EventSourceMapping": (r) => [prop(r, "EventSourceArn"), prop(r, "FunctionName")],
  "AWS::SNS::Subscription": (r) => [prop(r, "TopicArn"), prop(r, "Endpoint")],
  "AWS::S3::Bucket": (r) => [self(r), notificationTargets(r.properties.NotificationConfiguration)],
  "Custom::S3BucketNotifications": (r) => [
    prop(r, "BucketName"),
    notificationTargets(r.properties.NotificationConfiguration),
  ],
  "AWS::Events::Rule": (r) => [
    self(r),
    { name: "Targets", value: field(r.properties.Targets, ["Arn"]) },
  ],
};

const declaresNothing = (end: End) =>
  end.value === undefined || (Array.isArray(end.value) && end.value.length === 0);

export function inferEvents(
  template: Template,
  absorbedBy: ReadonlyMap<string, ConstructPath>,
): InferResult {
  const elementsOf = (end: End): ConstructPath[] => [
    ...new Set(
      referencedIds(end.value)
        .map((id) => absorbedBy.get(id))
        .filter((element) => element !== undefined),
    ),
  ];
  const warnings: string[] = [];
  const evidenceByPair = new Map<
    string,
    { from: ConstructPath; to: ConstructPath; evidence: Set<string> }
  >();

  for (const resource of template.resources) {
    const ends = EVENT_SOURCES[resource.type]?.(resource);
    if (ends === undefined || ends.some(declaresNothing)) continue;
    const [source, target] = ends;
    const sources = elementsOf(source);
    const targets = elementsOf(target);
    const missing = sources.length === 0 ? source : targets.length === 0 ? target : undefined;
    if (missing !== undefined) {
      warnings.push(
        `Event source ${resource.logicalId} (${resource.type}): ${missing.name} is not in this stack; no relation inferred.`,
      );
      continue;
    }
    for (const from of sources) {
      for (const to of targets.filter((target) => target !== from)) {
        const key = JSON.stringify([from, to]);
        const pair = evidenceByPair.get(key) ?? { from, to, evidence: new Set<string>() };
        pair.evidence.add(`${resource.logicalId}: ${resource.type}`);
        evidenceByPair.set(key, pair);
      }
    }
  }

  const edges = [...evidenceByPair.values()].map(({ from, to, evidence }): Edge => ({
    from,
    to,
    kind: "trigger",
    via: "event-source",
    confidence: "high",
    evidence: [...evidence].sort(),
  }));
  edges.sort((a, b) => (a.from < b.from || (a.from === b.from && a.to < b.to) ? -1 : 1));
  return { edges, warnings };
}
