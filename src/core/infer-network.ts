import type { Template } from "./assembly.js";
import { at, inferFromEnds, self } from "./infer-ends.js";
import type { End, Ends } from "./infer-ends.js";
import { referencedIds } from "./infer-iam.js";
import type { InferResult } from "./infer-iam.js";
import type { ConstructPath, Edge } from "./ir.js";

const SECURITY_GROUP = "AWS::EC2::SecurityGroup";
/** A nested stack names its output with `Fn::GetAtt`; the output's own key resolves the group. */
const PEERS = new Set([SECURITY_GROUP, "AWS::CloudFormation::Stack"]);
const RELATION = {
  kind: "connect",
  via: "security-group",
  confidence: "medium",
  warningSubject: "Security group rule",
} as const;

/**
 * Security group rules whose peer is another security group. A rule allows traffic from the
 * members of its source group to the members of the group it opens, so the source side is the
 * caller. CIDR and prefix list rules have no SG id on that side and make no relation.
 */
function tables(groups: (end: End) => End): readonly Readonly<Record<string, Ends>>[] {
  return [
    {
      [SECURITY_GROUP]: (r) => [
        groups(at(r, "SecurityGroupIngress.SourceSecurityGroupId")),
        self(r),
      ],
      "AWS::EC2::SecurityGroupIngress": (r) => [
        groups(at(r, "SourceSecurityGroupId")),
        groups(at(r, "GroupId")),
      ],
      "AWS::EC2::SecurityGroupEgress": (r) => [
        groups(at(r, "GroupId")),
        groups(at(r, "DestinationSecurityGroupId")),
      ],
    },
    {
      [SECURITY_GROUP]: (r) => [
        self(r),
        groups(at(r, "SecurityGroupEgress.DestinationSecurityGroupId")),
      ],
    },
  ];
}

export function inferNetwork(
  template: Template,
  absorbedBy: ReadonlyMap<string, ConstructPath>,
): InferResult {
  const types = new Map(template.resources.map((r) => [r.logicalId, r.type]));
  // A value that names another kind of resource (the VPC's `DefaultSecurityGroup`) has no element
  // that stands for the group's members. Parameters, imports, nested stack outputs and literal ids
  // stay, and inference warns about the ones it cannot resolve.
  const groups = (end: End): End => ({
    name: end.name,
    values: end.values.filter((value) =>
      referencedIds(value).every((id) => PEERS.has(types.get(id) ?? SECURITY_GROUP)),
    ),
  });
  const results = tables(groups).map((table) =>
    inferFromEnds(table, RELATION, template, absorbedBy),
  );
  const byPair = new Map<string, Edge>();
  for (const edge of results.flatMap((result) => result.edges)) {
    const key = JSON.stringify([edge.from, edge.to]);
    const evidence = [...(byPair.get(key)?.evidence ?? []), ...edge.evidence];
    byPair.set(key, { ...edge, evidence: [...new Set(evidence)].sort() });
  }
  return {
    edges: [...byPair.values()],
    warnings: results.flatMap((result) => result.warnings),
  };
}
