import type { CfnResource, Template, TreeNode } from "./assembly.js";
import { PRINCIPAL_PROPERTY, referencedIds } from "./infer-iam.js";
import type { ConstructPath } from "./ir.js";
import { isInternalConstruct } from "./registry.js";

const POLICY_TYPES: readonly string[] = ["AWS::IAM::Policy", "AWS::IAM::ManagedPolicy"];

/** Resources that go with the handlers using them, by the property name a user refers through. */
const USED_THROUGH: { readonly [type: string]: RegExp } = {
  "AWS::IAM::Role": PRINCIPAL_PROPERTY,
  "AWS::Lambda::LayerVersion": /^Layers$/,
};

function nodes(node: TreeNode): TreeNode[] {
  return [node, ...node.children.flatMap(nodes)];
}

export interface Hidden {
  readonly template: Template;
  readonly hidden: ReadonlySet<string>;
}

export function hideInternal(stackPath: ConstructPath, tree: TreeNode, template: Template): Hidden {
  const stack = nodes(tree).find((node) => node.path === stackPath);
  // extract reports a stack missing from tree.json.
  if (stack === undefined) return { template, hidden: new Set() };
  const internal = stack.children
    .filter((child) => isInternalConstruct(child.id, child.fqn))
    .map((child) => `${child.path}/`);
  const treePaths = new Map(nodes(stack).map((node) => [node.logicalId, node.path]));
  const hidden = new Set(
    template.resources
      .filter((resource) => {
        const path = resource.path ?? treePaths.get(resource.logicalId);
        return path !== undefined && internal.some((prefix) => path.startsWith(prefix));
      })
      .map((resource) => resource.logicalId),
  );

  // A user's role that only hidden handlers run with goes too, inline policies included, and so
  // does a layer only they load (the AWS CLI layer of `BucketDeployment`).
  for (const used of template.resources) {
    const property = USED_THROUGH[used.type];
    if (property === undefined) continue;
    const users = template.resources.filter((resource) =>
      Object.entries(resource.properties).some(
        ([key, value]) => property.test(key) && referencedIds(value).includes(used.logicalId),
      ),
    );
    if (users.length > 0 && users.every((user) => hidden.has(user.logicalId)))
      hidden.add(used.logicalId);
  }
  const attachedOnlyToHidden = (resource: CfnResource) => {
    if (!POLICY_TYPES.includes(resource.type)) return false;
    const roles = [
      ...referencedIds(resource.properties.Roles),
      ...template.resources
        .filter((role) =>
          referencedIds(role.properties.ManagedPolicyArns).includes(resource.logicalId),
        )
        .map((role) => role.logicalId),
    ];
    return roles.length > 0 && roles.every((role) => hidden.has(role));
  };
  for (const resource of template.resources)
    if (attachedOnlyToHidden(resource)) hidden.add(resource.logicalId);
  return {
    template: {
      ...template,
      resources: template.resources.filter((resource) => !hidden.has(resource.logicalId)),
    },
    hidden,
  };
}
