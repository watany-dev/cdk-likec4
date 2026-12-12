import type { Template } from "./assembly.js";
import { isJsonObject } from "./ir.js";
import type { ConstructPath, Edge, Json } from "./ir.js";

/** The objects in an array property, or the property itself when it is one object. */
const objects = (value: Json | undefined) => [value].flat().filter(isJsonObject);

/**
 * A CodePipeline's CloudFormation deploy actions whose `TemplatePath` (`<artifact>::<file>`) names
 * the template file of a stack in this assembly, as CDK Pipelines writes them. Returns one edge from
 * the pipeline's element to that stack per pair; a file that is no stack's template, or a template
 * of the pipeline's own stack, gives none.
 */
export function inferDeploys(
  template: Template,
  absorbedBy: ReadonlyMap<string, ConstructPath>,
  ownStack: ConstructPath,
  stackOfTemplate: ReadonlyMap<string, ConstructPath>,
): Edge[] {
  const edges = new Map<string, Edge>();
  for (const resource of template.resources) {
    if (resource.type !== "AWS::CodePipeline::Pipeline") continue;
    // A pipeline is never auxiliary, so it always belongs to an element.
    const from = absorbedBy.get(resource.logicalId) as ConstructPath;
    for (const action of objects(resource.properties.Stages).flatMap((stage) =>
      objects(stage.Actions),
    )) {
      if (!isJsonObject(action.ActionTypeId)) continue;
      const { Category, Provider } = action.ActionTypeId;
      const path = isJsonObject(action.Configuration) ? action.Configuration.TemplatePath : null;
      if (Category !== "Deploy" || Provider !== "CloudFormation" || typeof path !== "string")
        continue;
      // Without `::` the file is "undefined", which no stack's template is.
      const file = String(path.split("::")[1]);
      const to = stackOfTemplate.get(file);
      if (to === undefined || to === ownStack) continue;
      // A stack has one template, so every action that deploys it gives the same evidence.
      edges.set(JSON.stringify([from, to]), {
        from,
        to,
        kind: "deploy",
        via: "pipeline",
        confidence: "high",
        evidence: [`${resource.logicalId}: ${resource.type} TemplatePath ${file}`],
      });
    }
  }
  return [...edges.values()];
}
