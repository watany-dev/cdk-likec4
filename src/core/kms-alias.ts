import type { CfnResource } from "./assembly.js";
import { isJsonObject } from "./ir.js";
import { literalText } from "./cfn-values.js";
import type { Json, JsonObject } from "./ir.js";

/** `alias/<name>`, alone or at the end of a KMS alias ARN. */
const ALIAS = /^(?:arn:[^:]*:kms:[^:]*:[^:]*:)?(alias\/.+)$/;

/** Functions whose literals are pieces of one string, never a whole value of their own. */
const FRAGMENTS = new Set(["Fn::Join", "Fn::Sub"]);

/** The `alias/<name>` that a value names, alone or in a KMS alias ARN, else undefined. */
export function aliasName(value: Json): string | undefined {
  return literalText(value)?.match(ALIAS)?.[1];
}

/**
 * Rewrites each value that names an `AWS::KMS::Alias` of the template by its `AliasName`, alone or
 * in an alias ARN, to a `Ref` to that alias. CDK writes an `Alias` given as a key that way, with no
 * `Ref` or `Fn::GetAtt`, so without this the key looks outside the stack.
 */
export function refAliases(resources: readonly CfnResource[]): CfnResource[] {
  const aliases = new Map<string, string>();
  for (const { type, logicalId, properties } of resources)
    if (type === "AWS::KMS::Alias" && typeof properties.AliasName === "string")
      aliases.set(properties.AliasName, logicalId);
  if (aliases.size === 0) return [...resources];
  const visitObject = (value: JsonObject): JsonObject =>
    Object.fromEntries(
      Object.entries(value).map(([key, inner]) => [key, FRAGMENTS.has(key) ? inner : visit(inner)]),
    );
  const visit = (value: Json): Json => {
    const name = aliasName(value);
    const alias = name === undefined ? undefined : aliases.get(name);
    if (alias !== undefined) return { Ref: alias };
    if (Array.isArray(value)) return value.map(visit);
    return isJsonObject(value) ? visitObject(value) : value;
  };
  return resources.map((resource) =>
    resource.type === "AWS::KMS::Alias"
      ? resource
      : { ...resource, properties: visitObject(resource.properties) },
  );
}
