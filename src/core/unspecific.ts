import { actionsWithoutResourceTypes, arnResourceFormats } from "./iam-actions.js";
import type { Json } from "./ir.js";
import { literalText } from "./cfn-values.js";
import { aliasName } from "./kms-alias.js";
import { must } from "./must.js";

let actions: ReadonlySet<string> | undefined;
let formats: ReadonlyMap<string, readonly RegExp[]> | undefined;

function lines(table: string): string[] {
  return table.split("\n").filter((line) => line !== "");
}

/** Whether the Service Authorization Reference lists no resource type for the action (no wildcards). */
export function hasNoResourceTypes(action: string): boolean {
  actions ??= new Set(
    lines(actionsWithoutResourceTypes()).flatMap((line) => {
      const [service, names] = line.split(":");
      return must(names)
        .split(" ")
        .map((name) => `${must(service)}:${name}`.toLowerCase());
    }),
  );
  return actions.has(action.toLowerCase());
}

function formatRegExp(format: string): RegExp {
  const literals = format.split("{}").map((text) => text.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const [first, ...rest] = literals;
  return new RegExp(
    `^${must(first)}${rest.map((text, i) => `${i === 0 ? "(.+?)" : ".+"}${text}`).join("")}$`,
  );
}

/** Stands for a pseudo parameter in an ARN, with no `:` or wildcard of its own. */
const PSEUDO = "PSEUDO";

/**
 * ARN formats the Service Authorization Reference leaves out, whose tail names no other resource:
 * `:*` after a log group (its streams), and the six random characters Secrets Manager adds to a
 * secret's name.
 */
const MORE_FORMATS: ReadonlyMap<string, readonly string[]> = new Map([
  ["logs", ["log-group:{}:*"]],
  ["secretsmanager", ["secret:{}-??????"]],
]);

/**
 * Whether the value is an ARN, built only from text and pseudo parameters, whose resource name has a
 * wildcard: under every ARN format of its service that it matches, the first variable after the
 * account (`key/*`, `log-group:/aws/lambda/*`) holds `*` or `?`. With `MORE_FORMATS`,
 * `<bucket>/*` names its bucket, and `log-group:<name>:*` its log group.
 */
export function isWildcardArn(value: Json): boolean {
  const text = literalText(value, () => PSEUDO);
  const parts = text?.split(":") ?? [];
  if (parts.length < 6 || parts[0] !== "arn") return false;
  formats ??= new Map(
    lines(arnResourceFormats()).map((line) => {
      const [name, ...each] = line.split(" ");
      const service = must(name);
      return [service, [...each, ...(MORE_FORMATS.get(service) ?? [])].map(formatRegExp)];
    }),
  );
  const resource = parts.slice(5).join(":");
  const names = (formats.get(must(parts[2])) ?? [])
    .map((format) => format.exec(resource))
    .filter((match) => match !== null)
    .map((match) => match[1] ?? "");
  return names.length > 0 && names.every((name) => /[*?]/.test(name));
}

/** Whether the value names an AWS managed KMS key: the `aws/` alias prefix is reserved for them. */
export function isAwsManagedKey(value: Json): boolean {
  return aliasName(value)?.startsWith("alias/aws/") === true;
}

/**
 * `<account>-<region>` that ends a bootstrap resource's name, either part a pseudo parameter.
 * Regions start with two letters, except for `eusc-…` in the European Sovereign Cloud.
 */
const ACCOUNT_REGION = `(?:\\d{12}|${PSEUDO})-(?:(?:[a-z]{2}|eusc)(?:-[a-z]+)+-\\d|${PSEUDO})`;
/** `cdk bootstrap` allows these qualifiers (the template's `Qualifier` parameter). */
const QUALIFIER = "[A-Za-z0-9_-]{1,10}";
/** The bootstrap bucket (and its objects) and container repository, under any qualifier. */
const BOOTSTRAP_ASSET = new RegExp(
  `^arn:[^:]+:(?:s3:::cdk-${QUALIFIER}-assets-${ACCOUNT_REGION}(?:/.*)?` +
    `|ecr:[^:]+:[^:]+:repository/cdk-${QUALIFIER}-container-assets-${ACCOUNT_REGION})$`,
);

/**
 * Whether the value is an ARN, built only from text and pseudo parameters, of the file asset bucket
 * `cdk-<qualifier>-assets-<account>-<region>` or the container asset repository
 * `cdk-<qualifier>-container-assets-<account>-<region>` that `cdk bootstrap` creates: the bootstrap
 * stack holds them, never a stack of the app.
 */
export function isBootstrapAsset(value: Json): boolean {
  return BOOTSTRAP_ASSET.test(literalText(value, () => PSEUDO) ?? "");
}
