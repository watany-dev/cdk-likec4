import { join } from "node:path";
import { describe, expect, inject, it } from "vite-plus/test";
import { FIXTURE_NAMES } from "../fixtures/fixtures.js";
import { loadAssembly } from "../src/cli/load.js";
import { explainIndexOf } from "../src/core/index.js";
import type { Json } from "../src/core/ir.js";

/**
 * An oracle for the fixture goldens that does not come from the generator. `golden:update` writes
 * whatever the generator draws, so a reference that draws no arrow passes review unseen. Here every
 * `Ref`, `Fn::GetAtt` and `Fn::Sub` from one drawn element to another in the same template must
 * draw a relation in either direction, or match a reason below.
 */

/** Logical ids that a property value names, read straight from the template. */
function namedIds(value: Json | undefined, out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const each of value) namedIds(each, out);
  else if (value !== null && typeof value === "object")
    for (const [key, inner] of Object.entries(value)) {
      if (key === "Ref" && typeof inner === "string") out.add(inner);
      else if (key === "Fn::GetAtt") {
        const target = Array.isArray(inner) ? inner[0] : inner;
        if (typeof target === "string") out.add(target.split(".")[0]!);
      } else if (key === "Fn::Sub") {
        const [text, vars] = Array.isArray(inner) ? inner : [inner];
        if (typeof text === "string")
          for (const [, id] of text.matchAll(/\$\{([^}.!]+)[^}]*\}/g)) out.add(id!);
        namedIds(vars, out);
      } else namedIds(inner, out);
    }
  return out;
}

/** `docs/spec.md` 5章「VPCへの配置は関係にしない」. */
const isPlacement = (property: string, toType: string) =>
  toType === "AWS::EC2::Subnet" || (property === "VpcId" && toType === "AWS::EC2::VPC");

/**
 * `docs/spec.md` 5章「CodeDeploy の配置先は関係にしない」: the deployment group draws `deploy`
 * to the service it deploys, which already sits on its cluster behind its load balancer.
 */
const DEPLOY_TARGET: ReadonlySet<string> = new Set([
  "AWS::CodeDeploy::DeploymentGroup.ECSServices -> AWS::ECS::Cluster",
  "AWS::CodeDeploy::DeploymentGroup.LoadBalancerInfo -> AWS::ElasticLoadBalancingV2::Listener",
]);

/**
 * References that draw no arrow and that no spec rule explains yet: the REFS table does not list
 * them (INV-20). Each is a decision to make. Drawing one, or writing the rule that it draws
 * nothing, removes its row; a row that no fixture still needs fails the test below.
 */
const OPEN: ReadonlySet<string> = new Set([
  // What a Bedrock agent answers with and what a knowledge base stores its vectors in: which edge
  // kind each would be (`uses`, `read`, `readwrite`) is not decided.
  "AWS::Bedrock::Agent.GuardrailConfiguration -> AWS::Bedrock::Guardrail",
  "AWS::Bedrock::Agent.KnowledgeBases -> AWS::Bedrock::KnowledgeBase",
  "AWS::Bedrock::KnowledgeBase.StorageConfiguration -> AWS::OpenSearchServerless::Collection",
]);

interface Unlinked {
  readonly fixture: string;
  /** `<from type>.<property> -> <to type>`, as `OPEN` lists it. */
  readonly reference: string;
  readonly from: string;
  readonly to: string;
}

function unlinked(fixture: string): Unlinked[] {
  const input = loadAssembly(join(inject("assemblies"), fixture));
  const index = explainIndexOf(input);
  // Elements of kind `internal` draw only their ServiceToken relations (INV-42), so they stay out.
  const elementOf = new Map(
    index.resources.flatMap(({ file, logicalId, fate }) =>
      fate.drawn === "element" ? [[`${file}#${logicalId}`, fate.element] as const] : [],
    ),
  );
  const linked = new Set(
    index.relations.flatMap(({ from, to }) => [`${from}|${to}`, `${to}|${from}`]),
  );
  const found = new Map<string, Unlinked>();
  for (const { file, logicalId, type } of index.resources) {
    const from = elementOf.get(`${file}#${logicalId}`);
    if (from === undefined) continue;
    const resources = (
      input.files[file] as {
        Resources: Record<string, { Type: string; Properties?: Record<string, Json> }>;
      }
    ).Resources;
    for (const [property, value] of Object.entries(resources[logicalId]!.Properties ?? {}))
      for (const id of namedIds(value)) {
        const to = elementOf.get(`${file}#${id}`);
        if (to === undefined || to === from || linked.has(`${from}|${to}`)) continue;
        const toType = resources[id]!.Type;
        if (isPlacement(property, toType)) continue;
        const reference = `${type}.${property} -> ${toType}`;
        if (DEPLOY_TARGET.has(reference)) continue;
        found.set(`${reference}|${from}|${to}`, { fixture, reference, from, to });
      }
  }
  return [...found.values()];
}

describe("template references between elements in the fixture goldens", () => {
  let found: Unlinked[] | undefined;
  const all = () => (found ??= FIXTURE_NAMES.flatMap(unlinked));

  it("draw a relation, are VPC placement, or are an open decision", () => {
    expect(all().filter(({ reference }) => !OPEN.has(reference))).toEqual([]);
  });

  it("leave no open decision that no fixture needs", () => {
    const used = new Set(all().map(({ reference }) => reference));
    expect([...OPEN].filter((reference) => !used.has(reference))).toEqual([]);
  });
});
