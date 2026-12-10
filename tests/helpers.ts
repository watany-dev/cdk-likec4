import type { GenerateInput } from "../src/core/index.js";
import type { Json } from "../src/core/ir.js";

export interface TestResource {
  readonly type: string;
  /** Stack-relative construct path; omit to drop aws:cdk:path metadata. */
  readonly path?: string;
  readonly properties?: { readonly [key: string]: Json };
}

interface MutableNode {
  id: string;
  path: string;
  children: Record<string, MutableNode>;
}

/** A minimal, consistent single-stack cloud assembly built from stack-relative resource paths. */
export function assembly(resources: Record<string, TestResource>, stack = "S"): GenerateInput {
  const stackNode: MutableNode = { id: stack, path: stack, children: {} };
  for (const resource of Object.values(resources)) {
    if (resource.path === undefined) continue;
    let node = stackNode;
    for (const id of resource.path.split("/")) {
      const path = `${node.path}/${id}`;
      node = node.children[id] ??= { id, path, children: {} };
    }
  }
  return {
    manifest: {
      version: "55.0.0",
      artifacts: {
        [stack]: {
          type: "aws:cloudformation:stack",
          displayName: stack,
          properties: { templateFile: `${stack}.template.json` },
        },
        Tree: { type: "cdk:tree", properties: { file: "tree.json" } },
      },
    },
    tree: {
      version: "tree-0.1",
      tree: { id: "App", path: "", children: { [stack]: stackNode } } as unknown as Json,
    },
    template: {
      Resources: Object.fromEntries(
        Object.entries(resources).map(([logicalId, resource]) => [
          logicalId,
          {
            Type: resource.type,
            ...(resource.properties === undefined ? {} : { Properties: resource.properties }),
            ...(resource.path === undefined
              ? {}
              : { Metadata: { "aws:cdk:path": `${stack}/${resource.path}` } }),
          },
        ]),
      ),
    },
  };
}
