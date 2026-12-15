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

/**
 * A pull through cache rule caches its upstream into every repository named `<prefix>/...` in the
 * registry. Matched within one stack, and only where exactly one rule's namespace holds the name.
 */
export function inferPullThroughCache(stack: readonly ResolvedTemplate[]): InferResult {
  const rules = literals(stack, "AWS::ECR::PullThroughCacheRule", "EcrRepositoryPrefix").filter(
    ({ name }) => name !== "ROOT",
  );
  const edges = literals(stack, "AWS::ECR::Repository", "RepositoryName").flatMap(
    (repository): Edge[] => {
      const [rule, ...others] = rules.filter(({ name }) =>
        repository.name.startsWith(name.endsWith("/") ? name : `${name}/`),
      );
      return rule === undefined || others.length > 0 || rule.element === repository.element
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
