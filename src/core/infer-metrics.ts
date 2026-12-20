import type { CfnResource, Template } from "./assembly.js";
import type { ResolvedTemplate } from "./cross-stack.js";
import { at, inferFromEnds, quiet, self, valuesAt } from "./infer-ends.js";
import { referencedIds } from "./cfn-values.js";
import { isJsonObject } from "./ir.js";
import type { ConstructPath, Edge, Json, InferResult } from "./ir.js";

const LOG_WRITERS: Readonly<Record<string, string>> = {
  "AWS::CloudTrail::Trail": "CloudWatchLogsLogGroupArn",
};

/** A template with the element of each resource and the log group, held by no element, of each id. */
interface Writers {
  readonly template: Template;
  readonly elements: ReadonlyMap<string, ConstructPath>;
  readonly logGroups: ReadonlyMap<string, ConstructPath>;
}

/** Each log group that no element holds → the element of the one trail that writes it. */
export function creditLogGroupsToSoleWriter(
  templates: readonly Writers[],
): Map<ConstructPath, ConstructPath> {
  const writers = new Map<ConstructPath, Set<ConstructPath | undefined>>();
  for (const { template, elements, logGroups } of templates)
    for (const resource of template.resources) {
      const property = LOG_WRITERS[resource.type];
      if (property === undefined) continue;
      const writer = elements.get(resource.logicalId);
      for (const id of referencedIds(valuesAt(resource, property))) {
        const logGroup = logGroups.get(id);
        if (logGroup !== undefined)
          writers.set(logGroup, (writers.get(logGroup) ?? new Set()).add(writer));
      }
    }
  return new Map(
    [...writers].flatMap(([logGroup, [writer, ...others]]) =>
      writer !== undefined && others.length === 0 ? [[logGroup, writer] as const] : [],
    ),
  );
}

function literalMetricKeys(metric: Json | undefined, namespaceKey: string): string[] {
  if (!isJsonObject(metric)) return [];
  const [namespace, name] = [metric[namespaceKey], metric.MetricName];
  return typeof namespace === "string" && typeof name === "string"
    ? [JSON.stringify([namespace, name])]
    : [];
}

const alarmMetrics = (alarm: CfnResource) =>
  [alarm.properties, ...valuesAt(alarm, "Metrics.MetricStat.Metric")].flatMap((metric) =>
    literalMetricKeys(metric, "Namespace"),
  );

const filterMetrics = (filter: CfnResource) =>
  valuesAt(filter, "MetricTransformations").flatMap((metric) =>
    literalMetricKeys(metric, "MetricNamespace"),
  );

interface Placed {
  readonly resource: CfnResource;
  readonly element: ConstructPath;
}

export function placed(templates: readonly ResolvedTemplate[], type: string): Placed[] {
  return templates.flatMap(({ template, refs }) =>
    template.resources.flatMap((resource) => {
      const element = refs.get(resource.logicalId);
      return resource.type === type && element !== undefined ? [{ resource, element }] : [];
    }),
  );
}

export function inferMetrics(stack: readonly ResolvedTemplate[]): InferResult {
  const logs = stack.map(({ template, refs, hidden }) =>
    inferFromEnds(
      { "AWS::Logs::MetricFilter": (r) => [quiet(at(r, "LogGroupName")), self(r)] },
      { kind: "write", via: "ref", confidence: "high", warningSubject: "Reference" },
      template,
      refs,
      hidden,
    ),
  );
  const filtersOf = new Map<string, Placed[]>();
  for (const filter of placed(stack, "AWS::Logs::MetricFilter"))
    for (const metric of filterMetrics(filter.resource))
      filtersOf.set(metric, [...(filtersOf.get(metric) ?? []), filter]);
  const edges = new Map<string, Edge>();
  for (const alarm of placed(stack, "AWS::CloudWatch::Alarm"))
    for (const filter of alarmMetrics(alarm.resource).flatMap((m) => filtersOf.get(m) ?? [])) {
      const [from, to] = [filter.element, alarm.element];
      const key = JSON.stringify([from, to]);
      const evidence = new Set([
        ...(edges.get(key)?.evidence ?? []),
        ...[alarm, filter].map(({ resource }) => `${resource.logicalId}: ${resource.type}`),
      ]);
      edges.set(key, {
        from,
        to,
        kind: "publish",
        via: "metric",
        confidence: "medium",
        evidence: [...evidence].sort(),
      });
    }
  return {
    edges: [...logs.flatMap((result) => result.edges), ...edges.values()],
    warnings: [],
  };
}
