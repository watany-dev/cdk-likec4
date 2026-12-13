import { actionsWithoutResourceTypes, arnResourceFormats } from "./iam-actions.js";
import { isJsonObject } from "./ir.js";
import type { Json } from "./ir.js";

let actions: ReadonlySet<string> | undefined;
let formats: ReadonlyMap<string, readonly RegExp[]> | undefined;

function lines(table: string): string[] {
  return table.split("\n").filter((line) => line !== "");
}

/** Whether the Service Authorization Reference lists no resource type for the action (no wildcards). */
export function hasNoResourceTypes(action: string): boolean {
  actions ??= new Set(
    lines(actionsWithoutResourceTypes()).flatMap((line) => {
      const [service, names] = line.split(":") as [string, string];
      return names.split(" ").map((name) => `${service}:${name}`.toLowerCase());
    }),
  );
  return actions.has(action.toLowerCase());
}

function formatRegExp(format: string): RegExp {
  const literals = format.split("{}").map((text) => text.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const [first, ...rest] = literals as [string, ...string[]];
  return new RegExp(
    `^${first}${rest.map((text, i) => `${i === 0 ? "(.+?)" : ".+"}${text}`).join("")}$`,
  );
}

const PSEUDO = "PSEUDO";

/**
 * The text of a string, or of `Fn::Join`/`Fn::Sub` over strings and pseudo parameters, each pseudo
 * parameter as `PSEUDO`; undefined if the value refers to anything else.
 */
function literalText(value: Json | undefined): string | undefined {
  if (typeof value === "string") return value;
  if (!isJsonObject(value) || Object.keys(value).length !== 1) return undefined;
  const { Ref: ref, "Fn::Join": join, "Fn::Sub": sub } = value;
  if (typeof ref === "string") return ref.startsWith("AWS::") ? PSEUDO : undefined;
  if (Array.isArray(join) && typeof join[0] === "string" && Array.isArray(join[1])) {
    const parts = join[1].map(literalText);
    return parts.every((part) => part !== undefined) ? parts.join(join[0]) : undefined;
  }
  if (typeof sub !== "string") return undefined;
  const names = [...sub.matchAll(/\$\{([^}]*)\}/g)].map((match) => match[1] as string);
  return names.every((name) => name.startsWith("AWS::"))
    ? sub.replaceAll(/\$\{[^}]*\}/g, PSEUDO)
    : undefined;
}

/**
 * Suffixes of a resource name that name no other resource: `:*` after a log group (its streams,
 * which the ARN formats do not list), and the six random characters Secrets Manager adds to a
 * secret's name.
 */
const QUALIFIERS: ReadonlyMap<string, RegExp> = new Map([
  ["logs", /:\*$/],
  ["secretsmanager", /-\?{6}$/],
]);

/**
 * Whether the value is an ARN, built only from text and pseudo parameters, whose resource name has a
 * wildcard: under every ARN format of its service that it matches, the first variable after the
 * account (`key/*`, `log-group:/aws/lambda/*`) holds `*` or `?`, apart from `QUALIFIERS`.
 * `<bucket>/*` names its bucket, and `log-group:<name>:*` its log group.
 */
export function isWildcardArn(value: Json): boolean {
  const text = literalText(value);
  const parts = text?.split(":") ?? [];
  if (parts.length < 6 || parts[0] !== "arn") return false;
  formats ??= new Map(
    lines(arnResourceFormats()).map((line) => {
      const [service, ...each] = line.split(" ") as [string, ...string[]];
      return [service, each.map(formatRegExp)];
    }),
  );
  const service = parts[2] as string;
  const resource = parts.slice(5).join(":");
  const qualifier = QUALIFIERS.get(service);
  const names = (formats.get(service) ?? [])
    .map((format) => format.exec(resource))
    .filter((match) => match !== null)
    .map((match) => (match[1] ?? "").replace(qualifier ?? /$^/, ""));
  return names.length > 0 && names.every((name) => /[*?]/.test(name));
}

/** Whether the value names an AWS managed KMS key: the `aws/` alias prefix is reserved for them. */
export function isAwsManagedKey(value: Json): boolean {
  return /^(?:arn:[^:]+:kms:[^:]*:[^:]*:)?alias\/aws\//.test(literalText(value) ?? "");
}
