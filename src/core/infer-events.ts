import type { CfnResource, Template } from "./assembly.js";
import { referencedIds } from "./infer-iam.js";
import { isJsonObject } from "./ir.js";
import type { ConstructPath, Edge, Json } from "./ir.js";
import type { InferResult } from "./infer-iam.js";

export interface End {
  /** Property name used in warnings. */
  readonly name: string;
  readonly values: Json[];
}

export type Ends = (resource: CfnResource) => readonly [from: End, to: End];

export const self = (resource: CfnResource): End => ({
  name: "self",
  values: [{ Ref: resource.logicalId }],
});

/** Values under `keys`, stepping into every item of an array on the way. */
function dig(value: Json | undefined, keys: readonly string[]): Json[] {
  if (Array.isArray(value)) return value.flatMap((item) => dig(item, keys));
  if (keys.length === 0) return value === undefined ? [] : [value];
  const [key, ...rest] = keys;
  return isJsonObject(value) ? dig(value[key as string], rest) : [];
}

/** One end named after its first key, read from each dotted property path. */
export const at = (resource: CfnResource, ...paths: readonly string[]): End => ({
  name: (paths[0] as string).split(".")[0] as string,
  values: paths.flatMap((path) => dig(resource.properties, path.split("."))),
});

/** Event emitter → receiver, per CloudFormation type. */
const EVENT_SOURCES: Readonly<Record<string, Ends>> = {
  "AWS::Lambda::EventSourceMapping": (r) => [at(r, "EventSourceArn"), at(r, "FunctionName")],
  "AWS::SNS::Subscription": (r) => [at(r, "TopicArn"), at(r, "Endpoint")],
  // CloudFormation spells the destination `Function`; the S3 API used by CDK's custom resource spells it `LambdaFunctionArn`.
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

export interface Relation {
  readonly kind: Edge["kind"];
  readonly via: Edge["via"];
  /** Names the resource in warnings, e.g. `Event source`. */
  readonly label: string;
}

/** One edge per pair of elements that some resource's ends join, with every such resource as evidence. */
export function inferFromEnds(
  table: Readonly<Record<string, Ends>>,
  relation: Relation,
  template: Template,
  absorbedBy: ReadonlyMap<string, ConstructPath>,
): InferResult {
  const elementsOf = (end: End): ConstructPath[] => [
    ...new Set(
      referencedIds(end.values)
        .map((id) => absorbedBy.get(id))
        .filter((element) => element !== undefined),
    ),
  ];
  const warnings: string[] = [];
  // Resources arrive sorted by logical id, so evidence is already in order.
  const evidenceByPair = new Map<
    string,
    { from: ConstructPath; to: ConstructPath; evidence: Set<string> }
  >();

  for (const resource of template.resources) {
    const ends = table[resource.type]?.(resource);
    if (ends === undefined || ends.some((end) => end.values.length === 0)) continue;
    const [source, target] = ends;
    const sources = elementsOf(source);
    const targets = elementsOf(target);
    const missing = sources.length === 0 ? source : targets.length === 0 ? target : undefined;
    if (missing !== undefined) {
      warnings.push(
        `${relation.label} ${resource.logicalId} (${resource.type}): ${missing.name} is not in this stack; no relation inferred.`,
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
    kind: relation.kind,
    via: relation.via,
    confidence: "high",
    evidence: [...evidence],
  }));
  return { edges, warnings };
}

export function inferEvents(
  template: Template,
  absorbedBy: ReadonlyMap<string, ConstructPath>,
): InferResult {
  return inferFromEnds(
    EVENT_SOURCES,
    { kind: "trigger", via: "event-source", label: "Event source" },
    template,
    absorbedBy,
  );
}
