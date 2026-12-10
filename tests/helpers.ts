import { parseTemplate, parseTree, stackLayouts } from "../src/core/assembly.js";
import type { StackLayout, Template, TreeNode } from "../src/core/assembly.js";
import type { GenerateInput } from "../src/core/index.js";
import type { Json } from "../src/core/ir.js";

export interface TestResource {
  readonly type: string;
  readonly path?: string;
  readonly properties?: { readonly [key: string]: Json };
}

export interface TestStack {
  readonly resources: Record<string, TestResource>;
  /** The template's `Outputs`, as written. */
  readonly outputs?: { readonly [key: string]: Json };
  /** `constructInfo.fqn` by stack-relative construct path. */
  readonly fqns?: { readonly [path: string]: string };
}

interface MutableNode {
  id: string;
  path: string;
  children: Record<string, MutableNode>;
  constructInfo?: { fqn: string };
}

function stackNode(stack: string, { resources, fqns = {} }: TestStack): MutableNode {
  const root: MutableNode = { id: stack, path: stack, children: {} };
  for (const relative of [
    ...Object.values(resources).flatMap((resource) => resource.path ?? []),
    ...Object.keys(fqns),
  ]) {
    let node = root;
    for (const id of relative.split("/")) {
      const path = `${node.path}/${id}`;
      node = node.children[id] ??= { id, path, children: {} };
    }
  }
  for (const [relative, fqn] of Object.entries(fqns)) {
    let node = root;
    for (const id of relative.split("/")) node = node.children[id] as MutableNode;
    node.constructInfo = { fqn };
  }
  return root;
}

function template(stack: string, { resources, outputs }: TestStack): Json {
  return {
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
    ...(outputs === undefined ? {} : { Outputs: outputs }),
  };
}

/** One top-level stack per entry, each with the template `<stack id>.template.json`. */
export function multiStackAssembly(stacks: Record<string, TestStack>): GenerateInput {
  const ids = Object.keys(stacks);
  return {
    manifest: {
      version: "55.0.0",
      artifacts: {
        ...Object.fromEntries(
          ids.map((stack) => [
            stack,
            {
              type: "aws:cloudformation:stack",
              displayName: stack,
              properties: { templateFile: `${stack}.template.json` },
            },
          ]),
        ),
        Tree: { type: "cdk:tree", properties: { file: "tree.json" } },
      },
    },
    tree: {
      version: "tree-0.1",
      tree: {
        id: "App",
        path: "",
        children: Object.fromEntries(
          Object.entries(stacks).map(([stack, each]) => [stack, stackNode(stack, each)]),
        ),
      } as unknown as Json,
    },
    templates: Object.fromEntries(
      Object.entries(stacks).map(([stack, each]) => [
        `${stack}.template.json`,
        template(stack, each),
      ]),
    ),
  };
}

export function assembly(
  resources: Record<string, TestResource>,
  stack = "S",
  fqns: TestStack["fqns"] = {},
): GenerateInput {
  return multiStackAssembly({ [stack]: { resources, fqns } });
}

/** The layout, parsed tree and parsed template of a single-stack assembly. */
export function onlyStack(input: GenerateInput): {
  readonly layout: StackLayout;
  readonly tree: TreeNode;
  readonly template: Template;
} {
  const [layout, ...others] = stackLayouts(input.manifest);
  if (layout === undefined || others.length > 0) throw new Error("expected exactly one stack");
  return {
    layout,
    tree: parseTree(input.tree),
    template: parseTemplate(input.templates[layout.templateFile], layout.templateFile),
  };
}
