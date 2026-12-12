import { parseTree, readAssembly } from "../src/core/assembly.js";
import type { StackLayout, StackTemplate, Template, TreeNode } from "../src/core/assembly.js";
import { attach } from "../src/core/attach.js";
import { extract, resourcePaths } from "../src/core/extract.js";
import { fold } from "../src/core/fold.js";
import type { Folded } from "../src/core/fold.js";
import type { GenerateInput } from "../src/core/index.js";
import type { ConstructPath, Json, Model } from "../src/core/ir.js";

export interface TestResource {
  readonly type: string;
  readonly path?: string;
  readonly properties?: { readonly [key: string]: Json };
}

export interface TestStack {
  readonly resources: Record<string, TestResource>;
  /** The template's `Outputs`, as written. */
  readonly outputs?: { readonly [key: string]: Json };
  /** Nested stacks by stack-relative construct path. Their resource paths are relative to them. */
  readonly nested?: Record<string, TestNestedStack>;
  /** `constructInfo.fqn` by stack-relative construct path. */
  readonly fqns?: { readonly [path: string]: string };
  /** `properties.stackName` of the stack's artifact. */
  readonly stackName?: string;
}

export interface TestNestedStack extends TestStack {
  /** `Parameters` of the parent's AWS::CloudFormation::Stack. */
  readonly parameters?: { readonly [key: string]: Json };
}

interface MutableNode {
  id: string;
  path: string;
  constructInfo?: { fqn: string };
  children: Record<string, MutableNode>;
}

function nodeAt(root: MutableNode, path: string): MutableNode {
  let node = root;
  for (const id of path.split("/")) {
    const at = node.path === "" ? id : `${node.path}/${id}`;
    node = node.children[id] ??= { id, path: at, children: {} };
  }
  return node;
}

/** The logical id of the AWS::CloudFormation::Stack of the nested stack at `path`. */
export function nestedStackId(path: string): string {
  return `${path.replaceAll("/", "")}NestedStackResource`;
}

/** Adds the stack's templates to `files` and its constructs below `root`. */
function addStack(
  files: Record<string, Json>,
  root: MutableNode,
  file: string,
  { resources, outputs, nested = {}, fqns = {} }: TestStack,
): void {
  for (const resource of Object.values(resources))
    if (resource.path !== undefined) nodeAt(root, resource.path);
  for (const [path, fqn] of Object.entries(fqns)) nodeAt(root, path).constructInfo = { fqn };
  const nestedResources = Object.entries(nested).map(([path, stack]) => {
    const node = nodeAt(root, path);
    node.constructInfo = { fqn: "aws-cdk-lib.NestedStack" };
    const nestedFile = `${file.replace(/\.json$/, "")}.${path.replaceAll("/", "")}.nested.json`;
    addStack(files, node, nestedFile, stack);
    const cut = path.lastIndexOf("/");
    const id = path.slice(cut + 1);
    const resourcePath = `${path.slice(0, cut + 1)}${id}.NestedStack/${id}.NestedStackResource`;
    nodeAt(root, resourcePath);
    return [
      nestedStackId(path),
      {
        Type: "AWS::CloudFormation::Stack",
        ...(stack.parameters === undefined ? {} : { Properties: { Parameters: stack.parameters } }),
        Metadata: {
          "aws:cdk:path": `${root.path}/${resourcePath}`,
          "aws:asset:path": nestedFile.slice(nestedFile.lastIndexOf("/") + 1),
          "aws:asset:property": "TemplateURL",
        },
      },
    ] as const;
  });
  files[file] = {
    Resources: Object.fromEntries([
      ...Object.entries(resources).map(([logicalId, resource]) => [
        logicalId,
        {
          Type: resource.type,
          ...(resource.properties === undefined ? {} : { Properties: resource.properties }),
          ...(resource.path === undefined
            ? {}
            : { Metadata: { "aws:cdk:path": `${root.path}/${resource.path}` } }),
        },
      ]),
      ...nestedResources,
    ]),
    ...(outputs === undefined ? {} : { Outputs: outputs }),
  };
}

/**
 * Stacks by Stage; the key `""` holds the stacks directly under the App. A Stage's stacks are in
 * the nested assembly `assembly-<stage>`. Each stack has the template `<stack id>.template.json`.
 */
export function stagedAssembly(stages: Record<string, Record<string, TestStack>>): GenerateInput {
  const files: Record<string, Json> = {};
  const app: MutableNode = { id: "App", path: "", children: {} };
  const manifest = (stage: string, stacks: Record<string, TestStack>): Json => {
    const dir = stage === "" ? "" : `assembly-${stage}/`;
    const parent = stage === "" ? app : nodeAt(app, stage);
    if (stage !== "") parent.constructInfo = { fqn: "aws-cdk-lib.Stage" };
    return {
      version: "55.0.0",
      artifacts: Object.fromEntries(
        Object.entries(stacks).map(([stack, each]) => {
          const root = nodeAt(parent, stack);
          addStack(files, root, `${dir}${stack}.template.json`, each);
          return [
            stack,
            {
              type: "aws:cloudformation:stack",
              displayName: root.path,
              properties: {
                templateFile: `${stack}.template.json`,
                ...(each.stackName === undefined ? {} : { stackName: each.stackName }),
              },
            },
          ];
        }),
      ),
    };
  };
  const root = manifest("", stages[""] ?? {}) as { artifacts: Record<string, Json> };
  for (const [stage, stacks] of Object.entries(stages)) {
    if (stage === "") continue;
    files[`assembly-${stage}/manifest.json`] = manifest(stage, stacks);
    root.artifacts[`assembly-${stage}`] = {
      type: "cdk:cloud-assembly",
      properties: { directoryName: `assembly-${stage}`, displayName: stage },
    };
  }
  root.artifacts.Tree = { type: "cdk:tree", properties: { file: "tree.json" } };
  files["manifest.json"] = root;
  files["tree.json"] = { version: "tree-0.1", tree: app as unknown as Json };
  return { files };
}

/** One top-level stack per entry, each with the template `<stack id>.template.json`. */
export function multiStackAssembly(stacks: Record<string, TestStack>): GenerateInput {
  return stagedAssembly({ "": stacks });
}

export function assembly(
  resources: Record<string, TestResource>,
  stack = "S",
  fqns: TestStack["fqns"] = {},
): GenerateInput {
  return multiStackAssembly({ [stack]: { resources, fqns } });
}

export function onlyStack(input: GenerateInput): {
  readonly layout: StackLayout;
  readonly tree: TreeNode;
  readonly templates: readonly StackTemplate[];
  /** The stack's own template. */
  readonly template: Template;
} {
  const { stacks, tree } = readAssembly(input.files);
  const [stack, ...others] = stacks;
  if (stack === undefined || others.length > 0) throw new Error("expected exactly one stack");
  return {
    layout: stack.layout,
    tree: parseTree(tree),
    templates: stack.templates,
    template: (stack.templates[0] as StackTemplate).template,
  };
}

/** `folded.absorbedBy` keyed by logical id instead of construct path, for one template. */
export function byLogicalId(
  model: Model,
  folded: Folded,
  file = model.nodes.find((node) => node.templateFile !== undefined)?.templateFile,
): Map<string, ConstructPath> {
  return new Map(
    model.nodes.flatMap((node) => {
      const element = folded.absorbedBy.get(node.id);
      return node.templateFile === file && element !== undefined
        ? [[node.logicalId as string, element] as const]
        : [];
    }),
  );
}

/** The single stack's own template and what its logical ids fold into (stack-relative paths). */
export function foldOnly(input: GenerateInput): {
  readonly template: Template;
  readonly folded: Folded;
  readonly absorbedBy: Map<string, ConstructPath>;
} {
  const { layout, tree, templates, template } = onlyStack(input);
  const model = extract(layout, tree, templates);
  const folded = fold(model);
  return { template, folded, absorbedBy: byLogicalId(model, folded, templates[0]?.file) };
}

/** The single stack's fold before and after `attach`, both keyed by logical id. */
export function attachOnly(input: GenerateInput): {
  readonly template: Template;
  readonly before: Omit<Folded, "absorbedBy"> & { readonly absorbedBy: Map<string, ConstructPath> };
  readonly after: Omit<Folded, "absorbedBy"> & { readonly absorbedBy: Map<string, ConstructPath> };
} {
  const { layout, tree, templates, template } = onlyStack(input);
  const model = extract(layout, tree, templates);
  const before = fold(model);
  const file = templates[0]?.file as string;
  const after = attach(before, [{ template, paths: resourcePaths(model, file) }]);
  return {
    template,
    before: { ...before, absorbedBy: byLogicalId(model, before, file) },
    after: { ...after, absorbedBy: byLogicalId(model, after, file) },
  };
}
