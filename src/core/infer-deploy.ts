import type { Template } from "./assembly.js";
import { dig } from "./infer-ends.js";
import { isJsonObject } from "./ir.js";
import type { ConstructPath, Edge } from "./ir.js";

export function inferDeploys(
  template: Template,
  absorbedBy: ReadonlyMap<string, ConstructPath>,
  stackOfTemplate: ReadonlyMap<string, ConstructPath>,
): Edge[] {
  const edges = new Map<string, Edge>();
  for (const resource of template.resources) {
    if (resource.type !== "AWS::CodePipeline::Pipeline") continue;
    const from = absorbedBy.get(resource.logicalId) as ConstructPath;
    for (const action of dig(resource.properties, ["Stages", "Actions"]).filter(isJsonObject)) {
      if (!isJsonObject(action.ActionTypeId)) continue;
      const { Category, Provider } = action.ActionTypeId;
      const path = isJsonObject(action.Configuration) ? action.Configuration.TemplatePath : null;
      if (Category !== "Deploy" || Provider !== "CloudFormation" || typeof path !== "string")
        continue;
      const [, file] = path.split("::");
      if (file === undefined) continue;
      const to = stackOfTemplate.get(file);
      if (to === undefined) continue;
      const key = JSON.stringify([from, to]);
      const evidence = `${resource.logicalId}: ${resource.type} TemplatePath ${file}`;
      edges.set(key, {
        from,
        to,
        kind: "deploy",
        via: "pipeline",
        confidence: "high",
        evidence: [...new Set([...(edges.get(key)?.evidence ?? []), evidence])],
      });
    }
  }
  return [...edges.values()];
}
