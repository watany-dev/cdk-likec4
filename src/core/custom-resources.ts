import type { CfnResource, StackTemplate } from "./assembly.js";
import { subParts } from "./cfn-values.js";
import { isJsonObject } from "./ir.js";
import type { Json } from "./ir.js";
import { must } from "./must.js";
import { isAuxiliary } from "./registry.js";

export const isCustomResource = (type: string) =>
  type.startsWith("Custom::") || type === "AWS::CloudFormation::CustomResource";

type Name = { readonly ref: string } | { readonly stack: string; readonly output: string };

/**
 * The `Ref`s and the `Fn::GetAtt`s of a nested stack's `Outputs.<key>` inside `value`, with the
 * `${...}` of `Fn::Sub` read as either; with `attributes`, the resource of every other `Fn::GetAtt`
 * too.
 */
function names(value: Json | undefined, attributes: boolean): Name[] {
  if (Array.isArray(value)) return value.flatMap((item) => names(item, attributes));
  if (!isJsonObject(value)) return [];
  if (typeof value.Ref === "string") return [{ ref: value.Ref }];
  if ("Fn::Sub" in value) {
    const { placeholders, variables } = subParts(value["Fn::Sub"] as Json);
    return [
      ...placeholders.flatMap((name) => {
        const dot = name.indexOf(".");
        return names(
          dot === -1 ? { Ref: name } : { "Fn::GetAtt": [name.slice(0, dot), name.slice(dot + 1)] },
          attributes,
        );
      }),
      ...names(variables, attributes),
    ];
  }
  const [stack, attribute] = Array.isArray(value["Fn::GetAtt"]) ? value["Fn::GetAtt"] : [];
  if (typeof stack === "string" && typeof attribute === "string")
    return attribute.startsWith("Outputs.")
      ? [{ stack, output: attribute.slice("Outputs.".length) }]
      : attributes
        ? [{ ref: stack }]
        : [];
  return Object.values(value).flatMap((inner) => names(inner, attributes));
}

/**
 * The resources that a value of a template names with `Ref` (with `attributes`, with `Fn::GetAtt`
 * of an attribute too), by template file. A name that a nested stack's `Parameters` or `Outputs`
 * passes on resolves to what the passed value names.
 */
export function namedResources(
  templates: readonly StackTemplate[],
  attributes: boolean,
): (file: string, value: Json | undefined) => (readonly [file: string, resource: CfnResource])[] {
  const byFile = new Map(templates.map((each) => [each.file, each]));
  const resolve = (
    file: string,
    name: Name,
    seen: ReadonlySet<string>,
  ): (readonly [file: string, resource: CfnResource])[] => {
    const key = JSON.stringify([file, name]);
    if (seen.has(key)) return [];
    const next = new Set([...seen, key]);
    const { template, parent } = must(byFile.get(file));
    const through = (into: string, value: Json | undefined) =>
      names(value, attributes).flatMap((inner) => resolve(into, inner, next));
    if ("ref" in name) {
      const resource = template.resources.find(({ logicalId }) => logicalId === name.ref);
      if (resource !== undefined) return [[file, resource]];
      return parent === undefined ? [] : through(parent.file, parent.parameters[name.ref]);
    }
    const child = templates.find(
      (each) => each.parent?.file === file && each.parent.logicalId === name.stack,
    );
    const output = child?.template.outputs.find(([key]) => key === name.output);
    return child === undefined || output === undefined ? [] : through(child.file, output[1]);
  };
  return (file, value) =>
    names(value, attributes).flatMap((name) => resolve(file, name, new Set()));
}

/**
 * Logical ids of the custom resources that a resource of a type that is not auxiliary names with
 * `Ref`, by template file (INV-39). A custom resource's `Ref` is its physical id, so such a resource
 * stands for what it creates, such as an EKS cluster of aws-eks.
 */
export function customResourcesNamedByRef(
  templates: readonly StackTemplate[],
): ReadonlyMap<string, ReadonlySet<string>> {
  const named = namedResources(templates, false);
  const namedByRef = new Map<string, Set<string>>();
  for (const { file, template } of templates) {
    const passesParameters = new Set(template.nestedStacks.map(([logicalId]) => logicalId));
    for (const { logicalId, type, properties } of template.resources) {
      if (isAuxiliary(type) || passesParameters.has(logicalId)) continue;
      for (const [targetFile, target] of named(file, properties))
        if (isCustomResource(target.type))
          namedByRef.set(
            targetFile,
            (namedByRef.get(targetFile) ?? new Set()).add(target.logicalId),
          );
    }
  }
  return namedByRef;
}
