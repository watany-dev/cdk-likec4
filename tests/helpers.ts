import { emit } from "../src/core/emit.js";
import { createHash } from "node:crypto";
import { sep } from "node:path";
import { parseTree, readAssembly } from "../src/core/assembly.js";
import type { StackLayout, StackTemplate, Template, TreeNode } from "../src/core/assembly.js";
import { attach } from "../src/core/attach.js";
import { must } from "../src/core/must.js";
import { extract, resourcePaths } from "../src/core/extract.js";
import { fold } from "../src/core/fold.js";
import type { Folded } from "../src/core/fold.js";
import type { GenerateInput } from "../src/core/index.js";
import { constructPath } from "../src/core/ir.js";
import type { ConstructPath, Edge, Json, Model } from "../src/core/ir.js";
import { appIam, inferIam, stackIam } from "../src/core/infer-iam.js";
import type { IamResult, PolicyTemplate } from "../src/core/infer-iam.js";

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
  /** ProductStacks by stack-relative construct path. Their resource paths are relative to them. */
  readonly productStacks?: Record<string, TestStack>;
  /** AWS::ServiceCatalog::CloudFormationProduct resources by logical id. */
  readonly products?: Record<string, TestProduct>;
  /** `properties.stackName` of the stack's artifact. */
  readonly stackName?: string;
  /** The artifact's `environment`, such as `aws://unknown-account/us-east-1`. */
  readonly environment?: string;
}

export interface TestProduct {
  /** Stack-relative construct path of the product resource. */
  readonly path: string;
  readonly versions: readonly TestVersion[];
}

/**
 * One provisioning artifact: it loads the template of the ProductStack at a stack-relative path,
 * an asset file holding `asset` (resource paths relative to the stack), or a URL.
 */
export type TestVersion = { readonly name?: string } & (
  | { readonly productStack: string }
  | { readonly asset: TestStack }
  | { readonly url: string }
);

export interface TestNestedStack extends TestStack {
  /** `Parameters` of the parent's AWS::CloudFormation::Stack. */
  readonly parameters?: { readonly [key: string]: Json };
  /** `constructInfo.fqn` of the nested stack's construct, `aws-cdk-lib.NestedStack` by default. */
  readonly fqn?: string;
}

interface MutableNode {
  id: string;
  path: string;
  constructInfo?: { fqn: string };
  attributes?: {
    "aws:cdk:cloudformation:logicalId"?: string;
    "aws:cdk:cloudformation:type"?: string;
  };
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

/** Asset files of a stack's products by hash, each a sibling of the stack's template. */
type Assets = Record<string, string>;

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

function templateJson(
  root: MutableNode,
  { resources, outputs }: TestStack,
  more: readonly (readonly [string, Json])[] = [],
): Json {
  return {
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
      ...more,
    ]),
    ...(outputs === undefined ? {} : { Outputs: outputs }),
  };
}

/**
 * Adds the stack's templates to `files` and its constructs below `root`. Returns `assets` with
 * the asset files of its products added.
 */
function addStack(
  files: Record<string, Json>,
  root: MutableNode,
  file: string,
  stack: TestStack,
  assets: Assets = {},
): Assets {
  const { resources, nested = {}, fqns = {}, productStacks = {}, products = {} } = stack;
  for (const resource of Object.values(resources))
    if (resource.path !== undefined) nodeAt(root, resource.path);
  for (const [path, fqn] of Object.entries(fqns)) nodeAt(root, path).constructInfo = { fqn };
  const directory = file.slice(0, file.lastIndexOf("/") + 1);
  const stem = file.slice(directory.length).replace(/\.json$/, "");
  const nestedResources = Object.entries(nested).map(([path, inner]) => {
    const node = nodeAt(root, path);
    node.constructInfo = { fqn: inner.fqn ?? "aws-cdk-lib.NestedStack" };
    const nestedFile = `${directory}${stem}.${path.replaceAll("/", "")}.nested.json`;
    addStack(files, node, nestedFile, inner, assets);
    const cut = path.lastIndexOf("/");
    const id = path.slice(cut + 1);
    const resourcePath = `${path.slice(0, cut + 1)}${id}.NestedStack/${id}.NestedStackResource`;
    nodeAt(root, resourcePath).attributes = {
      "aws:cdk:cloudformation:type": "AWS::CloudFormation::Stack",
    };
    return [
      nestedStackId(path),
      {
        Type: "AWS::CloudFormation::Stack",
        ...(inner.parameters === undefined ? {} : { Properties: { Parameters: inner.parameters } }),
        Metadata: {
          "aws:cdk:path": `${root.path}/${resourcePath}`,
          "aws:asset:path": nestedFile.slice(directory.length),
          "aws:asset:property": "TemplateURL",
        },
      },
    ] as const;
  });
  const productStackFile = (path: string) =>
    `${stem}.${path.replaceAll("/", "")}.product.template.json`;
  for (const [path, productStack] of Object.entries(productStacks)) {
    const node = nodeAt(root, path);
    node.constructInfo = { fqn: "aws-cdk-lib.aws_servicecatalog.ProductStack" };
    addStack(files, node, `${directory}${productStackFile(path)}`, productStack, assets);
    // CDK writes every L1 construct's logical id to tree.json. Here only ProductStacks get them,
    // because matching a product template needs them and other tests assume their absence.
    for (const [logicalId, resource] of Object.entries(productStack.resources))
      if (resource.path !== undefined)
        nodeAt(node, resource.path).attributes = { "aws:cdk:cloudformation:logicalId": logicalId };
  }
  const productResources = Object.entries(products).map(([logicalId, { path, versions }]) => {
    nodeAt(root, path);
    const artifacts = versions.map((version): Json => {
      let url: Json;
      if ("url" in version) url = version.url;
      else {
        let name: string;
        if ("productStack" in version) name = productStackFile(version.productStack);
        else {
          const template = templateJson(root, version.asset);
          name = `asset.${sha256(JSON.stringify(template))}.json`;
          files[`${directory}${name}`] = template;
        }
        const hash = sha256(name);
        assets[hash] = name;
        url = {
          "Fn::Sub": `https://s3.\${AWS::Region}.\${AWS::URLSuffix}/cdk-assets/${hash}.json`,
        };
      }
      return {
        Info: { LoadTemplateFromURL: url },
        ...(version.name === undefined ? {} : { Name: version.name }),
      };
    });
    return [
      logicalId,
      {
        Type: "AWS::ServiceCatalog::CloudFormationProduct",
        Properties: { Name: logicalId, Owner: "o", ProvisioningArtifactParameters: artifacts },
        Metadata: { "aws:cdk:path": `${root.path}/${path}` },
      },
    ] as const;
  });
  files[file] = templateJson(root, stack, [...nestedResources, ...productResources]);
  return assets;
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
        Object.entries(stacks).flatMap(([stack, each]): [string, Json][] => {
          const root = nodeAt(parent, stack);
          const assets = addStack(files, root, `${dir}${stack}.template.json`, each);
          const artifact = {
            type: "aws:cloudformation:stack",
            displayName: root.path,
            ...(each.environment === undefined ? {} : { environment: each.environment }),
            properties: {
              templateFile: `${stack}.template.json`,
              ...(each.stackName === undefined ? {} : { stackName: each.stackName }),
            },
          };
          if (Object.keys(assets).length === 0) return [[stack, artifact]];
          files[`${dir}${stack}.assets.json`] = {
            version: "55.0.0",
            files: Object.fromEntries(
              Object.entries(assets).map(([hash, path]) => [
                hash,
                { source: { path, packaging: "file" }, destinations: {} },
              ]),
            ),
          };
          return [
            [stack, { ...artifact, dependencies: [`${stack}.assets`] }],
            [
              `${stack}.assets`,
              { type: "cdk:asset-manifest", properties: { file: `${stack}.assets.json` } },
            ],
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

export function attachOnly(input: GenerateInput): {
  readonly template: Template;
  readonly before: Omit<Folded, "absorbedBy"> & { readonly absorbedBy: Map<string, ConstructPath> };
  readonly after: Omit<Folded, "absorbedBy"> & { readonly absorbedBy: Map<string, ConstructPath> };
  readonly uses: readonly Edge[];
} {
  const { layout, tree, templates, template } = onlyStack(input);
  const model = extract(layout, tree, templates);
  const before = fold(model);
  const file = templates[0]?.file as string;
  const [attached] = attach(
    [
      {
        logicalModule: before.stackPath,
        folded: before,
        templates: [{ file, template, paths: resourcePaths(model, file) }],
      },
    ],
    new Set(),
    () => ({ elements: [], edges: [], members: new Map() }),
  );
  const { folded: after, uses } = must(attached);
  const relative = (path: string) => constructPath(path.slice(before.stackPath.length + 1));
  return {
    template,
    uses: uses
      .map((edge) => ({ ...edge, from: relative(edge.from), to: relative(edge.to) }))
      .sort((a, b) => (JSON.stringify([a.from, a.to]) < JSON.stringify([b.from, b.to]) ? -1 : 1)),
    before: { ...before, absorbedBy: byLogicalId(model, before, file) },
    after: { ...after, absorbedBy: byLogicalId(model, after, file) },
  };
}

/** The text that `emit` writes, for tests that read no warnings. */
export function emitText(...args: Parameters<typeof emit>): string {
  return emit(...args).text;
}

/** The output without the deployment model: its node kinds, its `deployment` block and its deployment views. */
export function logicalPart(model: string): string {
  return model
    .replace(/^ {2}deploymentNode \w+\n/gm, "")
    .replace(/^deployment \{\n[\s\S]*?^\}\n\n/m, "")
    .replace(/\n\n {2}deployment view \w+ \{\n(?: {4}[^\n]*\n)* {2}\}/g, "");
}

/**
 * `model.c4` without CDK's internals: the `internal` elements, the relations with one at an end,
 * the `relationship` kinds that only those relations used, the `internals` view, and the lines
 * that keep them out of the other views, and their `instanceOf` lines. For INV-18, which compares the rest byte for byte.
 */
export function withoutInternals(model: string): string {
  const lines = model.split("\n");
  const internal = new Set<string>();
  let module = "";
  let container = "";
  for (const line of lines) {
    module = /^ {2}(\w+) = module /.exec(line)?.[1] ?? module;
    container = /^ {4}(\w+) = module /.exec(line)?.[1] ?? container;
    const [, indent, id] = /^( {4}| {6})(\w+) = internal /.exec(line) ?? [];
    if (id !== undefined)
      internal.add(indent === "    " ? `${module}.${id}` : `${module}.${container}.${id}`);
  }
  const kept: string[] = [];
  let through: string | undefined;
  for (const line of lines) {
    if (through !== undefined) {
      if (line === through) through = undefined;
      continue;
    }
    module = /^ {2}(\w+) = module /.exec(line)?.[1] ?? module;
    const relation = /^( {2}| {4})(\S+) -\[\w+\]-> (\S+) \{$/.exec(line);
    const qualified = (ref: string) => (relation?.[1] === "    " ? `${module}.${ref}` : ref);
    if (line === "  element internal {" || /^ {2}view internals\b/.test(line)) through = "  }";
    else if (/^( {4}| {6})\w+ = internal /.test(line))
      through = `${/^ +/.exec(line)?.[0] as string}}`;
    else if (relation?.slice(2).some((ref) => internal.has(qualified(ref))) === true)
      through = `${relation[1]}}`;
    else if (internal.has(/^ +(?:\w+ = )?instanceOf (\S+)$/.exec(line)?.[1] ?? "")) continue;
    else if (!/^ +exclude .* kind is internal$/.test(line))
      kept.push(line.replace(/^( +include \S+) where kind is not internal$/, "$1"));
  }
  const used = new Set(kept.flatMap((line) => /-\[(\w+)\]->/.exec(line)?.[1] ?? []));
  const rest: string[] = [];
  for (const line of kept) {
    if (through !== undefined) {
      if (line === through) through = undefined;
      continue;
    }
    const kind = /^ {2}relationship (\w+) \{$/.exec(line)?.[1];
    if (kind !== undefined && !used.has(kind)) through = "  }";
    else rest.push(line);
  }
  return rest
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/\n\n( {0,2}\}| {4}\})/g, "\n$1");
}

/** POSIX sh word splitting for plain, '…', "…" and backslash-escaped words: enough to run a printed command. */
export function shellWords(command: string): string[] {
  const words: string[] = [];
  let word: string | undefined;
  for (let i = 0; i < command.length; i++) {
    const c = command[i] as string;
    if (c === "'" || c === '"') {
      const end = command.indexOf(c, i + 1);
      word = (word ?? "") + command.slice(i + 1, end);
      i = end;
    } else if (c === "\\") word = (word ?? "") + command[++i];
    else if (/\s/.test(c)) {
      if (word !== undefined) words.push(word);
      word = undefined;
    } else word = (word ?? "") + c;
  }
  if (word !== undefined) words.push(word);
  return words;
}

/** The command in check's `Fix: Run \`…\` and commit the result.` line, split as sh splits it. */
export function fixCommand(stderr: string): string[] {
  const command = /\nFix: Run `(.*)` and commit the result\.$/s.exec(stderr)?.[1];
  if (command === undefined) throw new Error(`no Fix: Run line in ${JSON.stringify(stderr)}`);
  return shellWords(command);
}

/** A path as the CLI prints it, with `/` on every OS. */
export const slashed = (path: string) => path.replaceAll(sep, "/");

/** `inferIam` on the only template of an assembly, whose resource paths are its logical ids. */
export function inferAlone(
  template: Template,
  refs: ReadonlyMap<string, ConstructPath>,
  overrides: Partial<Pick<PolicyTemplate, "library">> = {},
): IamResult {
  const alone = {
    template,
    nested: false,
    refs,
    resources: new Map(template.resources.map(({ logicalId: id }) => [id, constructPath(id)])),
  };
  return inferIam({
    ...alone,
    hidden: new Set(),
    pipelinePolicies: new Map(),
    library: { roles: new Set(), passed: new Set(), policies: new Set() },
    named: () => undefined,
    stack: stackIam([alone]),
    app: appIam([alone]),
    ...overrides,
  });
}
