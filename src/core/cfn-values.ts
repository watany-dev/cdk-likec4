import { isJsonObject } from "./ir.js";
import type { Json } from "./ir.js";
import { must } from "./must.js";

/**
 * Reference to an export by name: `{"Fn::ImportValue": name}`, or a `crossRegionReferences` reader
 * attribute named by its SSM parameter path. The `:` keeps it apart from every logical id.
 */
export function importKey(name: string): string {
  return `Fn::ImportValue:${name}`;
}

/** The SSM parameter path prefix of every `crossRegionReferences` export, and so of every reader attribute. */
const CROSS_REGION_EXPORT_PREFIX = "/cdk/exports/";

/** Reference to `{"Fn::GetAtt": [logicalId, "Outputs.<output>"]}` of a nested stack. */
export function outputKey(logicalId: string, output: string): string {
  return `${logicalId}.Outputs.${output}`;
}

/**
 * The logical id of `Fn::GetAtt`, and the `outputKey` too for an `Outputs.<output>` attribute. A
 * cross-region reader attribute is its SSM parameter path, read as the `importKey` of that path.
 */
function getAttIds(logicalId: string, attribute: Json | undefined): string[] {
  if (typeof attribute !== "string") return [logicalId];
  if (attribute.startsWith(CROSS_REGION_EXPORT_PREFIX)) return [importKey(attribute)];
  return attribute.startsWith("Outputs.") ? [logicalId, `${logicalId}.${attribute}`] : [logicalId];
}

/** `getAttIds` of `<logicalId>.<attribute>`, the string form of `Fn::GetAtt` and of `${...}` in `Fn::Sub`. */
function dottedIds(text: string): string[] {
  const dot = text.indexOf(".");
  return dot === -1 ? [text] : getAttIds(text.slice(0, dot), text.slice(dot + 1));
}

/**
 * The `${...}` of `Fn::Sub`'s text that name a logical id or `<logicalId>.<attribute>`, leaving out
 * `${!...}` literals and the names of its own variable map, and that map.
 */
export function subParts(sub: Json): { placeholders: string[]; variables: Json | undefined } {
  const [text, variables] = Array.isArray(sub) ? sub : [sub];
  const local = new Set(isJsonObject(variables) ? Object.keys(variables) : []);
  const matches = typeof text === "string" ? [...text.matchAll(/\$\{([^!}][^}]*)/g)] : [];
  return {
    placeholders: matches
      .map((match) => must(match[1]))
      .filter((name) => !local.has(must(name.split(".")[0]))),
    variables,
  };
}

/**
 * Logical ids named by `Ref`, `Fn::GetAtt` and `${...}` in `Fn::Sub`, the `importKey` of each
 * literal `Fn::ImportValue` and each cross-region reader attribute, and the `outputKey` of each
 * `Fn::GetAtt` or `${...}` of a stack output, anywhere inside a value. `AWS::Region` and other
 * pseudo parameters are not logical ids, so they are left out.
 */
export const referencedIds = (value: Json | undefined): string[] =>
  namedIds(value).filter((id) => !id.startsWith("AWS::"));

function namedIds(value: Json | undefined): string[] {
  if (Array.isArray(value)) return value.flatMap(namedIds);
  if (!isJsonObject(value)) return [];
  return Object.entries(value).flatMap(([key, inner]): string[] => {
    if (key === "Ref" && typeof inner === "string") return [inner];
    if (key === "Fn::ImportValue" && typeof inner === "string") return [importKey(inner)];
    if (key === "Fn::GetAtt") {
      if (typeof inner === "string") return dottedIds(inner);
      if (Array.isArray(inner) && typeof inner[0] === "string")
        return getAttIds(inner[0], inner[1]);
    }
    if (key === "Fn::Sub") {
      const { placeholders, variables } = subParts(inner);
      return [...placeholders.flatMap(dottedIds), ...namedIds(variables)];
    }
    return namedIds(inner);
  });
}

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
  const [entry, ...others] = Object.entries(value);
  if (entry === undefined || others.length > 0) return undefined;
  const [key, inner] = entry;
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
