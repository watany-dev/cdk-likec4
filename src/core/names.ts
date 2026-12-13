import type { Template } from "./assembly.js";
import { dig } from "./infer-ends.js";
import type { ConstructPath, Json } from "./ir.js";
import { literalText } from "./kms-alias.js";

/**
 * Types whose resources other resources name by a literal name or ARN: the property that holds
 * the name, the service and resource part of its ARNs (`{}` is the name; a trailing `/*` allows
 * anything after the `/`), and whether the name is global (S3 bucket ARNs leave the region and
 * account empty).
 */
const NAMED: Readonly<
  Record<string, { name: string; service: string; arns: readonly string[]; global?: true }>
> = {
  "AWS::ECR::Repository": { name: "RepositoryName", service: "ecr", arns: ["repository/{}"] },
  "AWS::Glue::Database": {
    name: "DatabaseInput.Name",
    service: "glue",
    arns: ["database/{}", "table/{}/*"],
  },
  "AWS::S3::Bucket": { name: "BucketName", service: "s3", arns: ["{}", "{}/*"], global: true },
};

/** Where a template's resources are deployed; account and region are absent when not known. */
export interface Place {
  /** Templates with the same `stack` deploy together: a stack and its nested stacks. */
  readonly stack: string;
  readonly account?: string | undefined;
  readonly region?: string | undefined;
}

export interface NamedTemplate extends Place {
  readonly template: Template;
  /** Logical id → full construct path of the element that holds it. */
  readonly absorbedBy: ReadonlyMap<string, ConstructPath>;
  readonly hidden: ReadonlySet<string>;
}

export interface Named {
  readonly element: ConstructPath;
  /** `<logicalId>: <type> <name property> <name>` of the resource the value names. */
  readonly evidence: string;
}

/** The element a literal value names, by ARN or, when `bare`, by the name alone. */
export type NameLookup = (value: Json, bare: boolean) => Named | undefined;

interface Target extends Place, Named {
  readonly name: string;
  readonly rule: (typeof NAMED)[string];
}

const REGION = "\0region\0";
const ACCOUNT = "\0account\0";
const pseudo = (name: string) =>
  name === "AWS::Region" ? REGION : name === "AWS::AccountId" ? ACCOUNT : "\0";

/**
 * Whether an ARN's region or account, as `field`, is where the target is: the referrer's own,
 * through a pseudo parameter, when both deploy together or to the same known place, or a literal
 * equal to the target's known one.
 */
function sameField(
  field: string,
  marker: string,
  together: boolean,
  referrer: string | undefined,
  target: string | undefined,
): boolean {
  if (field === marker) return together || (referrer !== undefined && referrer === target);
  return field !== "" && field === target;
}

function matchesArn(rule: Target["rule"], name: string, resource: string): boolean {
  return rule.arns.some((arn) =>
    arn.endsWith("/*")
      ? resource.startsWith(arn.slice(0, -1).replace("{}", name))
      : resource === arn.replace("{}", name),
  );
}

/**
 * Looks values up by the names of the resources in `templates` (every template of the assembly).
 * A value resolves only when it is built from literals and pseudo parameters and names exactly one
 * of them where it is deployed.
 */
export function nameLookup(templates: readonly NamedTemplate[]): (referrer: Place) => NameLookup {
  const targets: Target[] = templates.flatMap(({ template, absorbedBy, hidden, ...place }) =>
    template.resources.flatMap(({ logicalId, type, properties }) => {
      const rule = NAMED[type];
      if (rule === undefined || hidden.has(logicalId)) return [];
      const [name] = dig(properties, rule.name.split("."));
      const element = absorbedBy.get(logicalId);
      if (typeof name !== "string" || element === undefined) return [];
      const evidence = `${logicalId}: ${type} ${rule.name} ${name}`;
      return [{ ...place, rule, name, element, evidence }];
    }),
  );
  return (referrer) => (value, bare) => {
    const text = literalText(value, pseudo);
    if (text === undefined) return undefined;
    const arn = /^arn:[^:]*:([^:]*):([^:]*):([^:]*):(.*)$/s.exec(text);
    const found = targets.filter((target) => {
      const together = target.stack === referrer.stack;
      if (arn === null) {
        if (!bare || text !== target.name) return false;
        if (target.rule.global) return true;
        return (
          together ||
          (referrer.account !== undefined &&
            referrer.account === target.account &&
            referrer.region !== undefined &&
            referrer.region === target.region)
        );
      }
      const [, service, region, account, resource] = arn as unknown as [string, ...string[]];
      if (
        service !== target.rule.service ||
        !matchesArn(target.rule, target.name, resource as string)
      )
        return false;
      if (target.rule.global) return region === "" && account === "";
      return (
        sameField(region as string, REGION, together, referrer.region, target.region) &&
        sameField(account as string, ACCOUNT, together, referrer.account, target.account)
      );
    });
    if (found.length !== 1) return undefined;
    const [{ element, evidence }] = found as [Target];
    return { element, evidence };
  };
}
