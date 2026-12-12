import type { StackTemplate } from "./assembly.js";
import { isJsonObject } from "./ir.js";
import type { Json } from "./ir.js";
import { isAuxiliary } from "./registry.js";

const isCustomResource = (type: string) =>
  type.startsWith("Custom::") || type === "AWS::CloudFormation::CustomResource";

type Name = { readonly ref: string } | { readonly stack: string; readonly output: string };

/** `value` as a `Ref`, or as the `Fn::GetAtt` of a nested stack's `Outputs.<key>`. */
function nameOf(value: Json | undefined): Name | undefined {
  if (!isJsonObject(value)) return undefined;
  if (typeof value.Ref === "string") return { ref: value.Ref };
  const [stack, attribute] = Array.isArray(value["Fn::GetAtt"]) ? value["Fn::GetAtt"] : [];
  return typeof stack === "string" &&
    typeof attribute === "string" &&
    attribute.startsWith("Outputs.")
    ? { stack, output: attribute.slice("Outputs.".length) }
    : undefined;
}

/** Every name inside `value`. */
function names(value: Json | undefined): Name[] {
  const name = nameOf(value);
  if (name !== undefined) return [name];
  if (Array.isArray(value)) return value.flatMap(names);
  return isJsonObject(value) ? Object.values(value).flatMap(names) : [];
}

/**
 * Logical ids of the custom resources that a resource of a type that is not auxiliary names with
 * `Ref`, by template file. A custom resource's `Ref` is its physical id, so such a resource stands
 * for what it creates, such as an EKS cluster of aws-eks. The `Ref` may reach it through a nested
 * stack's `Parameters` and `Outputs` (INV-22); `Fn::GetAtt` of its attributes does not count.
 */
export function customResourcesInUse(
  templates: readonly StackTemplate[],
): ReadonlyMap<string, ReadonlySet<string>> {
  const byFile = new Map(templates.map((each) => [each.file, each]));
  /** The template and logical id of the resource that `name`, written in `file`, names. */
  const resolve = (
    file: string,
    name: Name | undefined,
    seen: ReadonlySet<string>,
  ): readonly [file: string, logicalId: string] | undefined => {
    const key = JSON.stringify([file, name]);
    if (name === undefined || seen.has(key)) return undefined;
    const next = new Set([...seen, key]);
    const each = byFile.get(file) as StackTemplate;
    if ("ref" in name) {
      if (each.template.resources.some(({ logicalId }) => logicalId === name.ref))
        return [file, name.ref];
      const { parent } = each;
      const passed = parent?.parameters[name.ref];
      return parent === undefined ? undefined : resolve(parent.file, nameOf(passed), next);
    }
    const child = templates.find(
      ({ parent }) => parent?.file === file && parent.logicalId === name.stack,
    );
    const output = child?.template.outputs.find(([key]) => key === name.output);
    return child === undefined || output === undefined
      ? undefined
      : resolve(child.file, nameOf(output[1]), next);
  };
  const inUse = new Map<string, Set<string>>();
  for (const { file, template } of templates) {
    const nested = new Set(template.nestedStacks.map(([logicalId]) => logicalId));
    for (const { logicalId, type, properties } of template.resources) {
      if (isAuxiliary(type) || nested.has(logicalId)) continue;
      for (const name of names(properties)) {
        const target = resolve(file, name, new Set());
        if (target === undefined) continue;
        const [targetFile, targetId] = target;
        const resource = byFile
          .get(targetFile)
          ?.template.resources.find((each) => each.logicalId === targetId);
        if (resource !== undefined && isCustomResource(resource.type))
          inUse.set(targetFile, (inUse.get(targetFile) ?? new Set()).add(targetId));
      }
    }
  }
  return inUse;
}
