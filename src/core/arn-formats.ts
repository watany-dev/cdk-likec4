import { referencedIds, textParts } from "./cfn-values.js";
import { arnResourceFormats } from "./iam-actions.js";
import type { Json } from "./ir.js";
import { must } from "./must.js";

/** Stands for a pseudo parameter in an ARN, with no `:` or wildcard of its own. */
export const PSEUDO = "PSEUDO";

/**
 * ARN formats the Service Authorization Reference leaves out, whose tail names no other resource:
 * `:*` after a log group (its streams), and the six random characters Secrets Manager adds to a
 * secret's name.
 */
const MORE_FORMATS: ReadonlyMap<string, readonly string[]> = new Map([
  ["logs", ["log-group:{}:*"]],
  ["secretsmanager", ["secret:{}-??????"]],
]);

/** The variables that an ARN's resource part fills in one format of its service, in order. */
export interface FormatMatch {
  readonly variables: readonly string[];
  /** The format starts with the resource's own name, so later variables are a path inside it. */
  readonly startsWithName: boolean;
}

interface Format {
  readonly pattern: RegExp;
  readonly startsWithName: boolean;
}

function formatOf(text: string): Format {
  const literals = text.split("{}").map((each) => each.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const [first, ...rest] = literals;
  return {
    pattern: new RegExp(
      `^${must(first)}${rest.map((each, i) => `${i === 0 ? "(.+?)" : "(.+)"}${each}`).join("")}$`,
    ),
    startsWithName: first === "",
  };
}

let formats: ReadonlyMap<string, readonly Format[]> | undefined;

/** How the resource part of an ARN of `service` fills each format it matches. */
export function matchFormats(service: string, resource: string): FormatMatch[] {
  formats ??= new Map(
    arnResourceFormats()
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => {
        const [name, ...each] = line.split(" ");
        return [must(name), [...each, ...(MORE_FORMATS.get(must(name)) ?? [])].map(formatOf)];
      }),
  );
  return (formats.get(service) ?? []).flatMap(({ pattern, startsWithName }) => {
    const match = pattern.exec(resource);
    return match === null ? [] : [{ variables: match.slice(1), startsWithName }];
  });
}

/** The service and the resource part of an ARN, or undefined for any other text. */
export function splitArn(text: string): { service: string; resource: string } | undefined {
  const parts = text.split(":");
  return parts.length < 6 || parts[0] !== "arn"
    ? undefined
    : { service: must(parts[2]), resource: parts.slice(5).join(":") };
}

/** Private-use characters, which no ARN holds: each stands for one reference in its text. */
const FIRST_MARK = 0xe000;

/**
 * The references in an ARN that name the resource it is of, and those that only qualify it, such as
 * a function's name in an object key (`${Bucket.Arn}/${Fn}/*`) or in the name of its log group. An
 * ARN that starts with a reference is of that resource. Otherwise the references that fill a whole
 * variable of a format of the ARN's service name it; when no format matches, all of them do.
 */
export function arnReferences(value: Json): {
  readonly targets: readonly string[];
  readonly qualifiers: readonly string[];
} {
  const parts = textParts(value, () => PSEUDO)
    .filter((part) => !("text" in part && part.text === ""))
    .map((part) => ("text" in part ? part.text : referencedIds(part.value)));
  const split = (isTarget: (index: number) => boolean) => ({
    targets: parts.flatMap((part, i) => (typeof part === "string" || !isTarget(i) ? [] : part)),
    qualifiers: parts.flatMap((part, i) => (typeof part === "string" || isTarget(i) ? [] : part)),
  });
  if (typeof parts[0] !== "string") return split((i) => i === 0);
  const markOf = (index: number) => String.fromCharCode(FIRST_MARK + index);
  const arn = splitArn(
    parts.map((part, i) => (typeof part === "string" ? part : markOf(i))).join(""),
  );
  if (arn === undefined) return split(() => true);
  const matches = matchFormats(arn.service, arn.resource);
  if (matches.length === 0) return split((i) => arn.resource.includes(markOf(i)));
  const names = new Set(
    matches
      .flatMap(({ variables, startsWithName }) =>
        startsWithName ? variables.slice(0, 1) : variables,
      )
      .map((variable) => variable.replace(/[-*?]+$/, "")),
  );
  return split((i) => names.has(markOf(i)));
}
