import type { StackLayout, Template, TreeNode } from "./assembly.js";
import { InputError } from "./errors.js";
import type { ConstructPath, Model, Node } from "./ir.js";

const PATH_METADATA_FIX =
  "Synthesize with path metadata enabled: the CDK CLI enables it unless `--no-path-metadata` or " +
  '`"pathMetadata": false` in cdk.json is set; an App created in code needs the context ' +
  '`"aws:cdk:enable-path-metadata": true`.';

const NESTED_STACK_FQN = "aws-cdk-lib.NestedStack";

function descendants(root: TreeNode): TreeNode[] {
  const all: TreeNode[] = [];
  const stack = [...root.children];
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    all.push(node);
    stack.push(...node.children);
  }
  return all;
}

function findNode(root: TreeNode, path: ConstructPath): TreeNode | undefined {
  if (root.path === path) return root;
  const child = root.children.find(
    (node) => path === node.path || path.startsWith(`${node.path}/`),
  );
  return child === undefined ? undefined : findNode(child, path);
}

export function extract(layout: StackLayout, tree: TreeNode, template: Template): Model {
  const stack = findNode(tree, layout.stackPath);
  if (stack === undefined)
    throw new InputError(
      `tree.json has no construct at the stack path ${layout.stackPath}.`,
      "Re-run `cdk synth` so that manifest.json and tree.json come from the same synthesis.",
    );
  const nested = descendants(stack).find((node) => node.fqn === NESTED_STACK_FQN);
  if (nested !== undefined)
    throw new InputError(
      `Stack ${layout.stackPath} contains the nested stack ${nested.path}; nested stacks are not supported yet.`,
      "Define the nested stack's constructs directly in the parent stack, or generate a diagram without them.",
    );
  const treePaths = new Map(
    descendants(stack).flatMap((node) =>
      node.logicalId === undefined ? [] : [[node.logicalId, node.path] as const],
    ),
  );
  const resources = new Map<ConstructPath, Template["resources"][number]>();
  for (const declared of template.resources) {
    const path = declared.path ?? treePaths.get(declared.logicalId);
    if (path === undefined)
      throw new InputError(
        `${layout.templateFile} resource ${declared.logicalId} has no aws:cdk:path metadata, ` +
          "and no construct in tree.json has its logical id.",
        PATH_METADATA_FIX,
      );
    const resource = { ...declared, path };
    if (
      !resource.path.startsWith(`${layout.stackPath}/`) ||
      findNode(stack, resource.path) === undefined
    )
      throw new InputError(
        `${layout.templateFile} resource ${resource.logicalId} has aws:cdk:path ${resource.path}, ` +
          `which is not a construct of stack ${layout.stackPath} in tree.json.`,
        "Re-run `cdk synth` so that the template and tree.json come from the same synthesis.",
      );
    if (resources.has(resource.path))
      throw new InputError(
        `${layout.templateFile} resources ${resources.get(resource.path)?.logicalId} and ` +
          `${resource.logicalId} share aws:cdk:path ${resource.path}.`,
        "Give each resource its own construct; the generator maps resources by construct path.",
      );
    resources.set(resource.path, resource);
  }
  const nodes: Node[] = [];
  const visit = (node: TreeNode, parent?: ConstructPath): void => {
    const resource = resources.get(node.path);
    nodes.push({
      id: node.path,
      ...(parent === undefined ? {} : { parent }),
      level: parent === undefined ? "stack" : resource === undefined ? "construct" : "resource",
      ...(node.fqn === undefined ? {} : { fqn: node.fqn }),
      ...(resource === undefined ? {} : { cfnType: resource.type, logicalId: resource.logicalId }),
    });
    for (const child of node.children) visit(child, node.path);
  };
  visit(stack);
  return {
    schemaVersion: 1,
    stages: ["default"],
    nodes: nodes.sort((a, b) => (a.id < b.id ? -1 : 1)),
    edges: [],
  };
}
