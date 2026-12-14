import type { CfnResource } from "./assembly.js";
import { isJsonObject } from "./ir.js";
import type { Json } from "./ir.js";

/** `alias/<name>`, alone or at the end of a KMS alias ARN. */
const ALIAS = /^(?:arn:[^:]*:kms:[^:]*:[^:]*:)?(alias\/.+)$/;

/** Functions whose literals are pieces of one string, never a whole value of their own. */
const FRAGMENTS = new Set(["Fn::Join", "Fn::Sub"]);

/**
 * The text of a value built only from literals and pseudo parameters, each pseudo parameter as
 * what `pseudo` gives for its name, such as `AWS::Region`, else undefined.
 */
export function literalText(
  value: Json,
  pseudo: (name: string) => string = () => "*",
): string | undefined {
  if (typeof value === "string") return value;
  if (!isJsonObject(value)) return undefined;
  const entries = Object.entries(value);
  if (entries.length !== 1) return undefined;
  const [[key, inner]] = entries as [[string, Json]];
  if (key === "Ref")
    return typeof inner === "string" && inner.startsWith("AWS::") ? pseudo(inner) : undefined;
  if (key === "Fn::Sub")
    return typeof inner === "string" && /^(?:[^$]|\$\{AWS::[^}]*\})*$/.test(inner)
      ? inner.replaceAll(/\$\{(AWS::[^}]*)\}/g, (_, name: string) => pseudo(name))
      : undefined;
  if (key !== "Fn::Join" || !Array.isArray(inner)) return undefined;
  const [separator, parts] = inner;
  if (typeof separator !== "string" || !Array.isArray(parts)) return undefined;
  const texts = parts.map((part) => literalText(part, pseudo));
  return texts.every((text) => text !== undefined) ? texts.join(separator) : undefined;
}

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
  const visit = (value: Json): Json => {
    const name = aliasName(value);
    const alias = name === undefined ? undefined : aliases.get(name);
    if (alias !== undefined) return { Ref: alias };
    if (Array.isArray(value)) return value.map(visit);
    if (!isJsonObject(value)) return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, inner]) => [key, FRAGMENTS.has(key) ? inner : visit(inner)]),
    );
  };
  return resources.map((resource) =>
    resource.type === "AWS::KMS::Alias"
      ? resource
      : { ...resource, properties: visit(resource.properties) as CfnResource["properties"] },
  );
}
