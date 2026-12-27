import { isJsonObject } from "./ir.js";
import type { Json } from "./ir.js";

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

/** What a `Ref`, `Fn::GetAtt`, `${...}` of `Fn::Sub` or literal `Fn::ImportValue` names, as written. */
export type Reference =
  | { readonly ref: string }
  | { readonly resource: string; readonly attribute: string | undefined }
  | { readonly importName: string };

/** `Fn::GetAtt` of an attribute. A cross-region reader's attribute is the path of the export it reads. */
const attributeOf = (resource: string, attribute: string | undefined): Reference =>
  attribute?.startsWith(CROSS_REGION_EXPORT_PREFIX) === true
    ? { importName: attribute }
    : { resource, attribute };

/** The reference that `<logicalId>.<attribute>` spells. */
function dotted(text: string): Reference {
  const dot = text.indexOf(".");
  return dot === -1
    ? attributeOf(text, undefined)
    : attributeOf(text.slice(0, dot), text.slice(dot + 1));
}

/** The reference of `Fn::GetAtt`, whose value is `[<logicalId>, <attribute>]` or `<logicalId>.<attribute>`. */
function getAtt(value: Json | undefined): Reference | undefined {
  if (typeof value === "string") return dotted(value);
  if (!Array.isArray(value) || typeof value[0] !== "string") return undefined;
  const [resource, attribute] = value;
  return attributeOf(resource, typeof attribute === "string" ? attribute : undefined);
}

/**
 * `Fn::Sub`'s text as its literal pieces and the names of its `${...}`, with `${!...}` as the
 * `${...}` it stands for, and its variable map. A variable stands only for the `${...}` of its own
 * whole name: `Queue` leaves `${Queue.Arn}` a reference.
 */
function parseSub(sub: Json): {
  readonly pieces: readonly (string | { readonly name: string })[];
  readonly variables: ReadonlyMap<string, Json>;
} {
  const [text, variables] = Array.isArray(sub) ? sub : [sub];
  // `split` puts what each `${...}` holds at the odd indices.
  const pieces = (typeof text === "string" ? text : "")
    .split(/\$\{([^}]+)\}/)
    .map((piece, i) =>
      i % 2 === 0 ? piece : piece.startsWith("!") ? `\${${piece.slice(1)}}` : { name: piece },
    );
  return { pieces, variables: new Map(isJsonObject(variables) ? Object.entries(variables) : []) };
}

const referenceNamed = (name: string): Reference =>
  name.includes(".") ? dotted(name) : { ref: name };

/** Every reference anywhere inside a value, pseudo parameters such as `AWS::Region` included. */
export function references(value: Json | undefined): Reference[] {
  if (Array.isArray(value)) return value.flatMap(references);
  if (!isJsonObject(value)) return [];
  return Object.entries(value).flatMap(([key, inner]): Reference[] => {
    if (key === "Ref" && typeof inner === "string") return [{ ref: inner }];
    if (key === "Fn::ImportValue" && typeof inner === "string") return [{ importName: inner }];
    const attribute = key === "Fn::GetAtt" ? getAtt(inner) : undefined;
    if (attribute !== undefined) return [attribute];
    if (key !== "Fn::Sub") return references(inner);
    const { pieces, variables } = parseSub(inner);
    return [
      ...pieces.flatMap((piece) =>
        typeof piece === "string" || variables.has(piece.name) ? [] : [referenceNamed(piece.name)],
      ),
      ...references([...variables.values()]),
    ];
  });
}

/** The nested stack's output that a reference reads, if it reads one. */
export function outputOf(reference: Reference): { stack: string; output: string } | undefined {
  return "attribute" in reference && reference.attribute?.startsWith("Outputs.") === true
    ? { stack: reference.resource, output: reference.attribute.slice("Outputs.".length) }
    : undefined;
}

function idOf(reference: Reference): string {
  if ("ref" in reference) return reference.ref;
  if ("importName" in reference) return importKey(reference.importName);
  const output = outputOf(reference);
  return output === undefined ? reference.resource : outputKey(output.stack, output.output);
}

/**
 * One key for each reference anywhere inside a value: the logical id that `Ref` or `Fn::GetAtt`
 * names, the `outputKey` of a nested stack's output, or the `importKey` of a literal
 * `Fn::ImportValue` or a cross-region reader attribute. Pseudo parameters are left out.
 */
export const referencedIds = (value: Json | undefined): string[] =>
  references(value)
    .map(idOf)
    .filter((id) => !id.startsWith("AWS::"));

/** What `refs` gives for each reference inside a value. One that it does not resolve gives nothing. */
export const resolved = <T extends {}>(
  value: Json | undefined,
  refs: ReadonlyMap<string, T>,
): T[] => referencedIds(value).flatMap((id) => refs.get(id) ?? []);

/** A piece of the string that a value makes: its text, or the value that CloudFormation resolves. */
export type TextPart = { readonly text: string } | { readonly value: Json };

/**
 * The string that `value` makes, in order, reading through `Fn::Join` and `Fn::Sub`. A pseudo
 * parameter is the text that `pseudo` gives for its name, such as `AWS::Region`.
 */
export function textParts(value: Json, pseudo: (name: string) => string): TextPart[] {
  if (typeof value === "string") return [{ text: value }];
  if (!isJsonObject(value)) return [{ value }];
  const [entry, ...others] = Object.entries(value);
  if (entry === undefined || others.length > 0) return [{ value }];
  const [key, inner] = entry;
  if (key === "Ref" && typeof inner === "string" && inner.startsWith("AWS::"))
    return [{ text: pseudo(inner) }];
  if (key === "Fn::Sub") {
    const { pieces, variables } = parseSub(inner);
    return pieces.flatMap((piece) => {
      if (typeof piece === "string") return [{ text: piece }];
      const { name } = piece;
      const reference = name.includes(".") ? { "Fn::GetAtt": name } : { Ref: name };
      return textParts(variables.get(name) ?? reference, pseudo);
    });
  }
  if (key === "Fn::Join" && Array.isArray(inner)) {
    const [separator, parts] = inner;
    if (typeof separator === "string" && Array.isArray(parts))
      return parts.flatMap((part, i) => [
        ...(i === 0 ? [] : [{ text: separator }]),
        ...textParts(part, pseudo),
      ]);
  }
  return [{ value }];
}

/**
 * The text of a value built only from literals and pseudo parameters, each pseudo parameter as
 * what `pseudo` gives for its name, else undefined.
 */
export function literalText(
  value: Json,
  pseudo: (name: string) => string = () => "*",
): string | undefined {
  const parts = textParts(value, pseudo);
  return parts.every((part) => "text" in part)
    ? parts.map((part) => part.text).join("")
    : undefined;
}

const isNoValue = (value: Json) => isJsonObject(value) && value.Ref === "AWS::NoValue";

/**
 * Every value that `value` can be in some deployment: each item of a list and each branch of
 * `Fn::If`, however they nest, without `AWS::NoValue`, which stands for no value at all.
 */
export function possibleValues(value: Json | undefined): Json[] {
  if (value === undefined) return [];
  if (Array.isArray(value)) return value.flatMap(possibleValues);
  const branches = isJsonObject(value) ? value["Fn::If"] : undefined;
  if (Array.isArray(branches)) return possibleValues(branches.slice(1));
  return isNoValue(value) ? [] : [value];
}

/** Each possible value at the property path `keys` below `value`. */
export function dig(value: Json | undefined, keys: readonly string[]): Json[] {
  const [key, ...rest] = keys;
  if (key === undefined) return possibleValues(value);
  return possibleValues(value).flatMap((each) => (isJsonObject(each) ? dig(each[key], rest) : []));
}
