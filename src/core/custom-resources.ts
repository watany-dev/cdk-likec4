import type { StackTemplate } from "./assembly.js";
import { resourceLookup } from "./cross-stack.js";
import { isAuxiliary } from "./registry.js";

export const isCustomResource = (type: string) =>
  type.startsWith("Custom::") || type === "AWS::CloudFormation::CustomResource";

/**
 * Logical ids of the custom resources that a resource of a type that is not auxiliary names with
 * `Ref`, by template file (INV-39). A custom resource's `Ref` is its physical id, so such a resource
 * stands for what it creates, such as an EKS cluster of aws-eks.
 */
export function customResourcesNamedByRef(
  templates: readonly StackTemplate[],
): ReadonlyMap<string, ReadonlySet<string>> {
  const named = resourceLookup(templates, "ref");
  const namedByRef = new Map<string, Set<string>>();
  for (const { file, template } of templates) {
    const passesParameters = new Set(template.nestedStacks.map(([logicalId]) => logicalId));
    for (const { logicalId, type, properties } of template.resources) {
      if (isAuxiliary(type) || passesParameters.has(logicalId)) continue;
      for (const { file: targetFile, resource: target } of named(file, properties))
        if (isCustomResource(target.type))
          namedByRef.set(
            targetFile,
            (namedByRef.get(targetFile) ?? new Set()).add(target.logicalId),
          );
    }
  }
  return namedByRef;
}
