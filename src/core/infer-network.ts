import type { Template } from "./assembly.js";
import { at, inferFromEnds, self } from "./infer-ends.js";
import type { End, Ends } from "./infer-ends.js";
import { referencedIds } from "./cfn-values.js";
import type { InferResult } from "./infer-iam.js";
import type { ConstructPath } from "./ir.js";

const SECURITY_GROUP = "AWS::EC2::SecurityGroup";
/** A nested stack names its output with `Fn::GetAtt`; the output's own key resolves the group. */
const MAY_NAME_GROUP = new Set([SECURITY_GROUP, "AWS::CloudFormation::Stack"]);

const RULES: Readonly<Record<string, readonly Ends[]>> = {
  [SECURITY_GROUP]: [
    (r) => [at(r, "SecurityGroupIngress.SourceSecurityGroupId"), self(r)],
    (r) => [self(r), at(r, "SecurityGroupEgress.DestinationSecurityGroupId")],
  ],
  "AWS::EC2::SecurityGroupIngress": [(r) => [at(r, "SourceSecurityGroupId"), at(r, "GroupId")]],
  "AWS::EC2::SecurityGroupEgress": [(r) => [at(r, "GroupId"), at(r, "DestinationSecurityGroupId")]],
};

export function inferNetwork(
  template: Template,
  groupsAbsorbedBy: ReadonlyMap<string, ConstructPath>,
  hidden: ReadonlySet<string> = new Set(),
): InferResult {
  const types = new Map(template.resources.map((r) => [r.logicalId, r.type]));
  const groupValuesOnly = (end: End): End => ({
    name: end.name,
    values: end.values.filter((value) =>
      referencedIds(value).every((id) => {
        const type = types.get(id);
        return type === undefined || MAY_NAME_GROUP.has(type);
      }),
    ),
  });
  const table = Object.fromEntries(
    Object.entries(RULES).map(([type, rules]) => [
      type,
      rules.map((ends): Ends => (r) => {
        const [from, to] = ends(r);
        return [groupValuesOnly(from), groupValuesOnly(to)];
      }),
    ]),
  );
  return inferFromEnds(
    table,
    {
      kind: "connect",
      via: "security-group",
      confidence: "medium",
      warningSubject: "Security group rule",
    },
    template,
    groupsAbsorbedBy,
    hidden,
  );
}
