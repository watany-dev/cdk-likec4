import type { Template } from "./assembly.js";
import type { ConstructPath, Json } from "./ir.js";
import { dig, literalText } from "./cfn-values.js";
import { must } from "./must.js";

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
  /** Reference → construct path of the resource it names. */
  readonly resources: ReadonlyMap<string, ConstructPath>;
  readonly hidden: ReadonlySet<string>;
}

export interface Named {
  readonly element: ConstructPath;
  readonly evidence: string;
  /** The resource the name matched, so a caller can tell it from others in the same element. */
  readonly resource: ConstructPath;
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

/** The partition of the regions that start with each prefix; every other region is in `aws`. */
const PARTITIONS: readonly (readonly [regionPrefix: string, partition: string])[] = [
  ["cn-", "aws-cn"],
  ["eu-isoe-", "aws-iso-e"],
  ["eusc-", "aws-eusc"],
  ["us-gov-", "aws-us-gov"],
  ["us-iso-", "aws-iso"],
  ["us-isob-", "aws-iso-b"],
  ["us-isof-", "aws-iso-f"],
];

const partitionOf = (region: string | undefined) =>
  region === undefined
    ? undefined
    : (PARTITIONS.find(([prefix]) => region.startsWith(prefix))?.[1] ?? "aws");

/** A Glue database lives in the catalog `CatalogId` names, which is the stack's own account here. */
function inOwnCatalog(catalogId: Json | undefined, account: string | undefined): boolean {
  const catalog = catalogId === undefined ? undefined : literalText(catalogId, pseudo);
  return catalog !== undefined && (catalog === ACCOUNT || catalog === account);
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
  return {
    partition: must(arn[1]),
    service: must(arn[2]),
    region: must(arn[3]),
    account: must(arn[4]),
    resource: must(arn[5]),
  };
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
  const targets: Target[] = templates.flatMap(({ template, refs, resources, hidden, ...place }) =>
    template.resources.flatMap(({ logicalId, type, properties }) => {
      const rule = NAMED[type];
      if (rule === undefined || hidden.has(logicalId)) return [];
      const [name] = dig(properties, rule.name.split("."));
      const element = refs.get(logicalId);
      if (typeof name !== "string" || element === undefined) return [];
      if (rule.catalog && !inOwnCatalog(properties.CatalogId, place.account)) return [];
      const evidence = `${logicalId}: ${type} ${rule.name} ${name}`;
      const inArn = rule.rooted ? name.replace(/^\//, "") : name;
      return [
        {
          ...place,
          rule,
          name: inArn,
          element,
          evidence,
          resource: must(resources.get(logicalId)),
        },
      ];
    }),
  );
  return (referrer) => (value) => {
    const arn = parseArn(value);
    if (arn === undefined) return undefined;
    const { partition, service, region, account, resource } = arn;
    const [found, ...others] = targets.filter((target) => {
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
    if (found === undefined || others.length > 0) return undefined;
    const { element, evidence, resource: path } = found;
    return { element, evidence, resource: path };
  };
}
