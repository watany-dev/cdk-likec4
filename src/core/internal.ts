import type { CfnResource, Template, TreeNode } from "./assembly.js";
import { referencedIds } from "./infer-iam.js";
import type { ConstructPath } from "./ir.js";
import { isInternalConstruct } from "./registry.js";

function nodes(node: TreeNode): TreeNode[] {
  return [node, ...node.children.flatMap(nodes)];
}

/**
 * Drops the resources below a direct child of the stack that `isInternalConstruct` names, and the
 * resources (IAM policies) whose `Roles` name only dropped roles. A resource without path metadata is found
 * by its logical id in tree.json, as `extract` does.
 */
export function hideInternal(
  stackPath: ConstructPath,
  tree: TreeNode,
  template: Template,
): Template {
  const prefix = `${stackPath}/`;
  const isHiddenPath = (path: string) =>
    path.startsWith(prefix) &&
    isInternalConstruct(path.slice(prefix.length).split("/")[0] as string);
  const treeIds = new Set(
    nodes(tree)
      .filter((node) => isHiddenPath(node.path))
      .map((node) => node.logicalId),
  );
  const hidden = new Set(
    template.resources
      .filter((resource) =>
        resource.path === undefined ? treeIds.has(resource.logicalId) : isHiddenPath(resource.path),
      )
      .map((resource) => resource.logicalId),
  );
  const attachedOnlyToHidden = (resource: CfnResource) => {
    const roles = referencedIds(resource.properties.Roles);
    return roles.length > 0 && roles.every((role) => hidden.has(role));
  };
  return {
    ...template,
    resources: template.resources.filter(
      (resource) => !hidden.has(resource.logicalId) && !attachedOnlyToHidden(resource),
    ),
  };
}
