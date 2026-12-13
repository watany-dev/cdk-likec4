import type { Template } from "./assembly.js";
import { dig } from "./infer-ends.js";
import type { ConstructPath, Json } from "./ir.js";
import { literalText } from "./kms-alias.js";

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

export interface Place {
  readonly deployGroup: string;
  readonly account?: string | undefined;
  readonly region?: string | undefined;
}

export interface NamedTemplate extends Place {
  readonly template: Template;
  readonly absorbedBy: ReadonlyMap<string, ConstructPath>;
  readonly hidden: ReadonlySet<string>;
}

export interface Named {
  readonly element: ConstructPath;
  readonly evidence: string;
}

export type NameLookup = (value: Json) => Named | undefined;

interface Target extends Place, Named {
  readonly name: string;
  readonly rule: (typeof NAMED)[string];
}

const REGION = "\0region\0";
const ACCOUNT = "\0account\0";
const pseudo = (name: string) =>
  name === "AWS::Region" ? REGION : name === "AWS::AccountId" ? ACCOUNT : "\0";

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
  return (referrer) => (value) => {
    const text = literalText(value, pseudo);
    const arn = text === undefined ? null : /^arn:[^:]*:([^:]*):([^:]*):([^:]*):(.*)$/s.exec(text);
    if (arn === null) return undefined;
    const [, service, region, account, resource] = arn as unknown as [string, ...string[]];
    const found = targets.filter((target) => {
      const together = target.deployGroup === referrer.deployGroup;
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
