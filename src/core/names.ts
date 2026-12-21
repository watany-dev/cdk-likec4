import type { Template } from "./assembly.js";
import { dig } from "./infer-ends.js";
import { isJsonObject } from "./ir.js";
import type { ConstructPath, Json } from "./ir.js";
import { literalText } from "./cfn-values.js";

const NAMED: Readonly<
  Record<
    string,
    {
      name: string;
      service: string;
      arns: readonly string[];
      global?: true;
      catalog?: true;
      /** The ARN drops the leading `/` of the name, so it never reads `parameter//a`. */
      rooted?: true;
    }
  >
> = {
  "AWS::ECR::Repository": { name: "RepositoryName", service: "ecr", arns: ["repository/{}"] },
  "AWS::Glue::Database": {
    name: "DatabaseInput.Name",
    service: "glue",
    arns: ["database/{}", "table/{}/*"],
    catalog: true,
  },
  "AWS::S3::Bucket": { name: "BucketName", service: "s3", arns: ["{}", "{}/*"], global: true },
  "AWS::SSM::Parameter": { name: "Name", service: "ssm", arns: ["parameter/{}"], rooted: true },
};

export interface Place {
  readonly deployGroup: string;
  readonly account?: string | undefined;
  readonly region?: string | undefined;
}

export interface NamedTemplate extends Place {
  readonly template: Template;
  /** Reference → full construct path of the element that holds the resource it names. */
  readonly refs: ReadonlyMap<string, ConstructPath>;
  readonly hidden: ReadonlySet<string>;
}

export interface Named {
  readonly element: ConstructPath;
  readonly evidence: string;
  /** The resource the name matched, so a caller can tell it from others in the same element. */
  readonly template: Template;
  readonly logicalId: string;
}

export type NameLookup = (value: Json) => Named | undefined;

interface Target extends Place, Named {
  /** The name as the ARN's resource part spells it. */
  readonly name: string;
  readonly rule: (typeof NAMED)[string];
}

const REGION = "\0region\0";
const ACCOUNT = "\0account\0";
const PARTITION = "\0partition\0";
const pseudo = (name: string) =>
  name === "AWS::Region"
    ? REGION
    : name === "AWS::AccountId"
      ? ACCOUNT
      : name === "AWS::Partition"
        ? PARTITION
        : "\0";

const partitionOf = (region: string | undefined) =>
  region === undefined
    ? undefined
    : region.startsWith("cn-")
      ? "aws-cn"
      : region.startsWith("us-gov-")
        ? "aws-us-gov"
        : "aws";

/** A Glue database lives in the catalog `CatalogId` names, which is the stack's own account here. */
function inOwnCatalog(catalogId: Json | undefined, account: string | undefined): boolean {
  return (
    (isJsonObject(catalogId) && catalogId.Ref === "AWS::AccountId") ||
    (catalogId !== undefined && catalogId === account)
  );
}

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

interface Arn {
  readonly partition: string;
  readonly service: string;
  readonly region: string;
  readonly account: string;
  readonly resource: string;
}

/** The fields of an ARN of literals and pseudo parameters, a pseudo parameter as its marker. */
export function parseArn(value: Json): Arn | undefined {
  const text = literalText(value, pseudo);
  const arn = text === undefined ? null : /^arn:([^:]+):([^:]*):([^:]*):([^:]*):(.*)$/s.exec(text);
  if (arn === null) return undefined;
  const [, partition, service, region, account, resource] = arn as unknown as [
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  return { partition, service, region, account, resource };
}

/**
 * Whether an ARN written in a template at `place` names that same account and region. A literal
 * field never matches a place that is unknown.
 */
export function isInPlace({ region, account }: Arn, place: Omit<Place, "deployGroup">): boolean {
  return (
    sameField(region, REGION, true, place.region, place.region) &&
    sameField(account, ACCOUNT, true, place.account, place.account)
  );
}

function matchesArn(rule: Target["rule"], name: string, resource: string): boolean {
  return rule.arns.some((arn) =>
    arn.endsWith("/*")
      ? resource.startsWith(arn.slice(0, -1).replace("{}", () => name))
      : resource === arn.replace("{}", () => name),
  );
}

export function nameLookup(templates: readonly NamedTemplate[]): (referrer: Place) => NameLookup {
  const targets: Target[] = templates.flatMap(({ template, refs, hidden, ...place }) =>
    template.resources.flatMap(({ logicalId, type, properties }) => {
      const rule = NAMED[type];
      if (rule === undefined || hidden.has(logicalId)) return [];
      const [name] = dig(properties, rule.name.split("."));
      const element = refs.get(logicalId);
      if (typeof name !== "string" || element === undefined) return [];
      if (rule.catalog && !inOwnCatalog(properties.CatalogId, place.account)) return [];
      const evidence = `${logicalId}: ${type} ${rule.name} ${name}`;
      const inArn = rule.rooted ? name.replace(/^\//, "") : name;
      return [{ ...place, rule, name: inArn, element, evidence, template, logicalId }];
    }),
  );
  return (referrer) => (value) => {
    const arn = parseArn(value);
    if (arn === undefined) return undefined;
    const { partition, service, region, account, resource } = arn;
    const found = targets.filter((target) => {
      const together = target.deployGroup === referrer.deployGroup;
      if (service !== target.rule.service || !matchesArn(target.rule, target.name, resource))
        return false;
      if (
        !sameField(
          partition,
          PARTITION,
          together,
          partitionOf(referrer.region),
          partitionOf(target.region),
        )
      )
        return false;
      if (target.rule.global) return region === "" && account === "";
      return (
        sameField(region, REGION, together, referrer.region, target.region) &&
        sameField(account, ACCOUNT, together, referrer.account, target.account)
      );
    });
    if (found.length !== 1) return undefined;
    const [{ element, evidence, template, logicalId }] = found as [Target];
    return { element, evidence, template, logicalId };
  };
}
