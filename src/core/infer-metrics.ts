import type { CfnResource, Template } from "./assembly.js";
import type { ResolvedTemplate } from "./cross-stack.js";
import { at, inferFromEnds, quiet, self } from "./infer-ends.js";
import { referencedIds } from "./infer-iam.js";
import type { InferResult } from "./infer-iam.js";
import { isJsonObject } from "./ir.js";
import type { ConstructPath, Edge, Json } from "./ir.js";

const LOG_WRITERS: Readonly<Record<string, string>> = {
  "AWS::CloudTrail::Trail": "CloudWatchLogsLogGroupArn",
};

export function creditLogGroupsToSoleWriter(
  template: Template,
  paths: ReadonlyMap<string, ConstructPath>,
  absorbedBy: ReadonlyMap<ConstructPath, ConstructPath>,
): [ConstructPath, ConstructPath][] {
  const writers = new Map<ConstructPath, Set<ConstructPath | undefined>>();
  for (const resource of template.resources) {
    const property = LOG_WRITERS[resource.type];
    if (property === undefined) continue;
    const writer = absorbedBy.get(paths.get(resource.logicalId) as ConstructPath);
    for (const id of referencedIds(at(resource, property).values)) {
      const logGroup = paths.get(id);
      if (logGroup !== undefined && !absorbedBy.has(logGroup))
        writers.set(logGroup, (writers.get(logGroup) ?? new Set()).add(writer));
    }
  }
  return [...writers].flatMap(([logGroup, [writer, ...others]]) =>
    writer !== undefined && others.length === 0 ? [[logGroup, writer]] : [],
  );
}

function literalMetricKeys(metric: Json | undefined, namespaceKey: string): string[] {
  if (!isJsonObject(metric)) return [];
  const [namespace, name] = [metric[namespaceKey], metric.MetricName];
  return typeof namespace === "string" && typeof name === "string" ? [`${namespace}/${name}`] : [];
}

const alarmMetrics = (alarm: CfnResource) =>
  [alarm.properties, ...at(alarm, "Metrics.MetricStat.Metric").values].flatMap((metric) =>
    literalMetricKeys(metric, "Namespace"),
  );

const filterMetrics = (filter: CfnResource) =>
  at(filter, "MetricTransformations").values.flatMap((metric) =>
    literalMetricKeys(metric, "MetricNamespace"),
  );

interface Placed {
  readonly resource: CfnResource;
  readonly element: ConstructPath;
}

function placed(templates: readonly ResolvedTemplate[], type: string): Placed[] {
  return templates.flatMap(({ template, absorbedBy }) =>
    template.resources.flatMap((resource) => {
      const element = absorbedBy.get(resource.logicalId);
      return resource.type === type && element !== undefined ? [{ resource, element }] : [];
    }),
  );
}

export function inferMetrics(stack: readonly ResolvedTemplate[]): InferResult {
  const logs = stack.map(({ template, absorbedBy, hidden }) =>
    inferFromEnds(
      { "AWS::Logs::MetricFilter": (r) => [quiet(at(r, "LogGroupName")), self(r)] },
      { kind: "write", via: "ref", confidence: "high", warningSubject: "Reference" },
      template,
      absorbedBy,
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
