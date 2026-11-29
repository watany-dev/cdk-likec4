import type { TemplateJson, TreeNodeJson } from "./assembly.js";
import { InputError } from "./errors.js";
import type { CfnType, ConstructPath, LogicalId, Model, Node } from "./ir.js";

export interface ExtractInput {
  readonly tree: TreeNodeJson;
  readonly stackPath: string;
  readonly template: TemplateJson;
}

/** Code-unit order: independent of locale and of input key order. */
export function byId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function find(node: TreeNodeJson, path: string): TreeNodeJson | undefined {
  if (node.path === path) return node;
  for (const child of Object.values(node.children)) {
    const found = find(child, path);
    if (found) return found;
  }
  return undefined;
}

/** Joins template resources to the construct tree by `Metadata['aws:cdk:path']`. */
export function extract({ tree, stackPath, template }: ExtractInput): Model {
  const resources = new Map<string, { logicalId: LogicalId; cfnType: CfnType }>();
  for (const [logicalId, { type, path }] of Object.entries(template.resources).sort(([a], [b]) =>
    byId(a, b),
  )) {
    if (path === undefined)
      throw new InputError(
        "missing-path-metadata",
        `resource ${logicalId} has no Metadata "aws:cdk:path". Enable path metadata: ` +
          `remove --path-metadata false / "aws:cdk:enable-path-metadata": false and synth again.`,
      );
    resources.set(path, { logicalId: logicalId as LogicalId, cfnType: type as CfnType });
  }

  const stack = find(tree, stackPath);
  if (stack === undefined)
    throw new InputError("invalid-input", `stack ${stackPath} is not in the construct tree`);

  const nodes: Node[] = [
    { level: "stack", id: stack.path as ConstructPath, ...(stack.fqn ? { fqn: stack.fqn } : {}) },
  ];
  const visit = (parent: TreeNodeJson) => {
    for (const child of Object.values(parent.children)) {
      const base = {
        id: child.path as ConstructPath,
        parent: parent.path as ConstructPath,
        ...(child.fqn ? { fqn: child.fqn } : {}),
      };
      const resource = resources.get(child.path);
      nodes.push(
        resource ? { level: "resource", ...base, ...resource } : { level: "construct", ...base },
      );
      resources.delete(child.path);
      visit(child);
    }
  };
  visit(stack);

  const [orphan] = [...resources.values()];
  if (orphan)
    throw new InputError(
      "unknown-resource-path",
      `resource ${orphan.logicalId} has an aws:cdk:path outside stack ${stackPath} in the construct tree`,
    );
  return {
    schemaVersion: 1,
    stages: ["default"],
    nodes: nodes.sort((a, b) => byId(a.id, b.id)),
    edges: [],
  };
}
