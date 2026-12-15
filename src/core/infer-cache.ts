import type { ResolvedTemplate } from "./cross-stack.js";
import type { InferResult } from "./infer-iam.js";
import type { ConstructPath, Edge } from "./ir.js";

interface Named {
  readonly element: ConstructPath;
  readonly name: string;
  readonly evidence: string;
}

function literals(stack: readonly ResolvedTemplate[], type: string, property: string): Named[] {
  return stack.flatMap(({ template, refs }) =>
    template.resources.flatMap((resource) => {
      const element = refs.get(resource.logicalId);
      const name = resource.properties[property];
      return resource.type === type && element !== undefined && typeof name === "string"
        ? [{ element, name, evidence: `${resource.logicalId}: ${type} ${property} ${name}` }]
        : [];
    }),
  );
}

const holds = (prefix: string, name: string) =>
  name.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`);

function soleNamespaceOwner(rules: readonly Named[], repository: string): Named | undefined {
  const [rule, ...others] = rules.filter(({ name }) => holds(name, repository));
  return others.length === 0 ? rule : undefined;
}

export function inferPullThroughCache(stack: readonly ResolvedTemplate[]): InferResult {
  const rules = literals(stack, "AWS::ECR::PullThroughCacheRule", "EcrRepositoryPrefix");
  const edges = literals(stack, "AWS::ECR::Repository", "RepositoryName").flatMap(
    (repository): Edge[] => {
      const rule = soleNamespaceOwner(rules, repository.name);
      return rule === undefined
        ? []
        : [
            {
              from: rule.element,
              to: repository.element,
              kind: "write",
              via: "cache",
              confidence: "medium",
              evidence: [repository.evidence, rule.evidence].sort(),
            },
          ];
    },
  );
  return { edges, warnings: [] };
}
