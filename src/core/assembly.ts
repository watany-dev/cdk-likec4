import { InputError } from "./errors.js";
import { constructPath, isJsonObject } from "./ir.js";
import { refAliases } from "./kms-alias.js";
import type { ConstructPath, Json, JsonObject } from "./ir.js";

export const SUPPORTED_MANIFEST_MAJORS: readonly number[] = [55];

const RESYNTH = "Re-run `cdk synth` and pass the resulting cdk.out directory.";

/** Every JSON file the generator reads, by path relative to the assembly directory with `/` separators. */
export type AssemblyFiles = Readonly<Record<string, Json>>;

export interface StackLayout {
  readonly artifactId: string;
  readonly stackPath: ConstructPath;
  /** Construct path of the innermost Stage around the stack, absent outside Stages. */
  readonly stagePath?: ConstructPath;
  readonly templateFile: string;
  /** `properties.stackName` of the artifact, which CDK writes when it differs from the artifact id. */
  readonly stackName?: string;
}

export interface StackTemplate {
  readonly file: string;
  readonly template: Template;
  /** For a nested stack: the parent template, and the logical id and `Parameters` of its AWS::CloudFormation::Stack there. */
  readonly parent?: {
    readonly file: string;
    readonly logicalId: string;
    readonly parameters: JsonObject;
  };
}

export interface StackInput {
  readonly layout: StackLayout;
  /** The stack's template first, then each nested stack's template after its parent. */
  readonly templates: readonly StackTemplate[];
}

export interface Assembly {
  /** The root manifest first, then nested assemblies (Stages) depth first. */
  readonly manifests: readonly Json[];
  readonly tree: Json;
  /** Sorted by stack path. */
  readonly stacks: readonly StackInput[];
}

export interface TreeNode {
  readonly id: string;
  readonly path: ConstructPath;
  readonly fqn?: string;
  /** `attributes["aws:cdk:cloudformation:logicalId"]` of an L1 construct. */
  readonly logicalId?: string;
  readonly children: readonly TreeNode[];
}

export interface CfnResource {
  readonly logicalId: string;
  readonly type: string;
  /** `Metadata["aws:cdk:path"]`, absent when path metadata is disabled. */
  readonly path?: ConstructPath;
  readonly properties: JsonObject;
}

export interface Template {
  readonly resources: readonly CfnResource[];
  /**
   * `[Outputs.<key>.Export.Name, Outputs.<key>.Value]` for every literal export name, in template
   * order, then `[<SSM parameter path>, <value>]` for every `crossRegionReferences` writer export.
   */
  readonly exports: readonly (readonly [name: string, value: Json])[];
  /** `[<key>, Outputs.<key>.Value]` for every output, in template order. */
  readonly outputs: readonly (readonly [key: string, value: Json])[];
  /**
   * `[logical id, template file]` of each AWS::CloudFormation::Stack whose `aws:asset:path`
   * metadata names its template (a CDK NestedStack), sorted by logical id. The file is relative
   * to this template's directory.
   */
  readonly nestedStacks: readonly (readonly [logicalId: string, file: string])[];
}

export function parseJson(text: string, file: string): Json {
  try {
    return JSON.parse(text) as Json;
  } catch (error) {
    throw new InputError(`${file} is not valid JSON (${(error as Error).message}).`, RESYNTH);
  }
}

function expectObject(value: Json | undefined, what: string): JsonObject {
  if (!isJsonObject(value)) throw new InputError(`${what} must be a JSON object.`, RESYNTH);
  return value;
}

function expectString(value: Json | undefined, what: string): string {
  if (typeof value !== "string" || value === "")
    throw new InputError(`${what} must be a non-empty string.`, RESYNTH);
  return value;
}

function optionalString(value: Json | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function relativeFile(value: Json | undefined, what: string): string {
  const file = expectString(value, what);
  if (/^([\\/]|[A-Za-z]:)/.test(file) || /(^|[\\/])\.\.([\\/]|$)/.test(file))
    throw new InputError(`${what} (${file}) points outside the assembly directory.`, RESYNTH);
  if (/(^|[\\/])\.?([\\/]|$)/.test(file))
    throw new InputError(`${what} (${file}) has an empty or "." path segment.`, RESYNTH);
  return file;
}

function artifacts(manifest: Json, file: string): [string, JsonObject][] {
  const root = expectObject(manifest, file);
  const entries = Object.entries(expectObject(root.artifacts ?? {}, `${file} artifacts`));
  return entries
    .map(([id, artifact]): [string, JsonObject] => [
      id,
      expectObject(artifact, `${file} artifact ${id}`),
    ])
    .sort(([a], [b]) => (a < b ? -1 : 1));
}

function resolveSibling(from: string, file: string): string {
  return from.slice(0, from.lastIndexOf("/") + 1) + file;
}

/**
 * Follows the root manifest into nested assemblies (Stages), each stack's template, and each
 * nested stack's template (`aws:asset:path` of its AWS::CloudFormation::Stack). `get` returns
 * undefined for a file it does not have; the walk then skips what that file would lead to.
 */
function walk(get: (file: string) => Json | undefined): Assembly | undefined {
  const manifests: Json[] = [];
  const layouts: StackLayout[] = [];
  const readManifest = (file: string, stagePath?: ConstructPath): void => {
    const manifest = get(file);
    if (manifest === undefined) return;
    manifests.push(manifest);
    for (const [id, artifact] of artifacts(manifest, file)) {
      const what = `${file} artifact ${id}`;
      if (artifact.type === "aws:cloudformation:stack") {
        const properties = expectObject(artifact.properties, `${what} properties`);
        const stackName = optionalString(properties.stackName);
        layouts.push({
          artifactId: id,
          stackPath: constructPath(optionalString(artifact.displayName) ?? id),
          ...(stagePath === undefined ? {} : { stagePath }),
          templateFile: resolveSibling(
            file,
            relativeFile(properties.templateFile, `${what} properties.templateFile`),
          ),
          ...(stackName === undefined ? {} : { stackName }),
        });
      }
      if (artifact.type === "cdk:cloud-assembly") {
        const properties = expectObject(artifact.properties, `${what} properties`);
        const directory = relativeFile(
          properties.directoryName,
          `${what} properties.directoryName`,
        );
        readManifest(
          resolveSibling(file, `${directory}/manifest.json`),
          constructPath(optionalString(properties.displayName) ?? id),
        );
      }
    }
  };
  readManifest("manifest.json");
  const root = manifests[0];
  if (root === undefined) return undefined;
  const tree = artifacts(root, "manifest.json").find(
    ([, artifact]) => artifact.type === "cdk:tree",
  );
  if (tree === undefined)
    throw new InputError(
      "manifest.json has no cdk:tree artifact (tree.json).",
      "Do not disable tree metadata (App `treeMetadata: false`) and re-run `cdk synth`.",
    );
  const treeFile = relativeFile(
    expectObject(tree[1].properties, `manifest.json artifact ${tree[0]} properties`).file,
    `manifest.json artifact ${tree[0]} properties.file`,
  );
  const treeJson = get(treeFile);
  const seen = new Set<string>();
  const stacks = layouts
    .sort((a, b) => (a.stackPath < b.stackPath ? -1 : 1))
    .map((layout): StackInput => {
      const templates: StackTemplate[] = [];
      const readTemplate = (file: string, parent?: StackTemplate["parent"]): void => {
        if (seen.has(file))
          throw new InputError(`${file} is used as the template of more than one stack.`, RESYNTH);
        seen.add(file);
        const json = get(file);
        if (json === undefined) return;
        const template = parseTemplate(json, file);
        templates.push({ file, template, ...(parent === undefined ? {} : { parent }) });
        for (const [logicalId, nested] of template.nestedStacks) {
          const { properties } = template.resources.find(
            (resource) => resource.logicalId === logicalId,
          ) as CfnResource;
          const parameters = isJsonObject(properties.Parameters) ? properties.Parameters : {};
          readTemplate(resolveSibling(file, nested), { file, logicalId, parameters });
        }
      };
      readTemplate(layout.templateFile);
      return { layout, templates };
    });
  return treeJson === undefined ? undefined : { manifests, tree: treeJson, stacks };
}

/** Files that `walk` reaches from what `files` already holds, but `files` lacks. Sorted. */
export function missingFiles(files: AssemblyFiles): string[] {
  const missing = new Set<string>();
  walk((file) => {
    if (Object.hasOwn(files, file)) return files[file];
    missing.add(file);
    return undefined;
  });
  return [...missing].sort();
}

export function readAssembly(files: AssemblyFiles): Assembly {
  const assembly = walk((file) => {
    if (Object.hasOwn(files, file)) return files[file];
    throw new InputError(`The assembly has no ${file}.`, RESYNTH);
  }) as Assembly;
  if (assembly.stacks.length === 0)
    throw new InputError(
      "manifest.json has no aws:cloudformation:stack artifact.",
      "Synthesize an app that defines at least one Stack and pass its cdk.out directory.",
    );
  return assembly;
}

export function manifestWarnings(manifest: Json): string[] {
  const version = expectString(
    expectObject(manifest, "manifest.json").version,
    "manifest.json version",
  );
  const major = Number(/^(\d+)\./.exec(version)?.[1]);
  return SUPPORTED_MANIFEST_MAJORS.includes(major)
    ? []
    : [
        `manifest.json schema version ${version} is not one this generator was checked against ` +
          `(${SUPPORTED_MANIFEST_MAJORS.map((m) => `${m}.x`).join(", ")}); output may be incomplete.`,
      ];
}

function treeNode(value: Json | undefined, where: string): TreeNode {
  const node = expectObject(value, `tree.json node ${where}`);
  if (typeof node.path !== "string")
    throw new InputError(`tree.json node ${where} has no path.`, RESYNTH);
  const path = constructPath(node.path);
  const info = isJsonObject(node.constructInfo) ? node.constructInfo : {};
  const fqn = optionalString(info.fqn);
  const attributes = isJsonObject(node.attributes) ? node.attributes : {};
  const logicalId = optionalString(attributes["aws:cdk:cloudformation:logicalId"]);
  const children = Object.entries(
    expectObject(node.children ?? {}, `tree.json children of ${path}`),
  )
    .map(([id, child]) => treeNode(child, `${path}/${id}`))
    .sort((a, b) => (a.path < b.path ? -1 : 1));
  return {
    id: expectString(node.id, `tree.json node ${where} id`),
    path,
    ...(fqn === undefined ? {} : { fqn }),
    ...(logicalId === undefined ? {} : { logicalId }),
    children,
  };
}

export function parseTree(tree: Json): TreeNode {
  return treeNode(expectObject(tree, "tree.json").tree, "root");
}

export function parseTemplate(json: Json | undefined, file: string): Template {
  const template = expectObject(json, file);
  const resources = expectObject(template.Resources, `${file} Resources`);
  const outputs = Object.entries(isJsonObject(template.Outputs) ? template.Outputs : {}).filter(
    (entry): entry is [string, JsonObject] => isJsonObject(entry[1]),
  );
  const nestedStacks: [string, string][] = [];
  const parsed = refAliases(
    Object.entries(resources)
      .map(([logicalId, value]): CfnResource => {
        const what = `${file} resource ${logicalId}`;
        const resource = expectObject(value, what);
        const type = expectString(resource.Type, `${what} Type`);
        const metadata = isJsonObject(resource.Metadata) ? resource.Metadata : {};
        const path = optionalString(metadata["aws:cdk:path"]);
        if (
          type === "AWS::CloudFormation::Stack" &&
          metadata["aws:asset:property"] === "TemplateURL" &&
          metadata["aws:asset:path"] !== undefined
        )
          nestedStacks.push([
            logicalId,
            relativeFile(metadata["aws:asset:path"], `${what} Metadata aws:asset:path`),
          ]);
        return {
          logicalId,
          type,
          ...(path === undefined ? {} : { path: constructPath(path) }),
          properties: isJsonObject(resource.Properties) ? resource.Properties : {},
        };
      })
      .sort((a, b) => (a.logicalId < b.logicalId ? -1 : 1)),
  );
  return {
    resources: parsed,
    exports: [
      ...outputs.flatMap(([, output]): [string, Json][] => {
        const name = isJsonObject(output.Export) ? output.Export.Name : undefined;
        return typeof name === "string" ? [[name, output.Value ?? null]] : [];
      }),
      ...parsed
        .filter((resource) => resource.type === "Custom::CrossRegionExportWriter")
        .flatMap(({ properties }) => {
          const writer = isJsonObject(properties.WriterProps) ? properties.WriterProps : {};
          return Object.entries(isJsonObject(writer.exports) ? writer.exports : {});
        }),
    ],
    outputs: outputs.map(([key, output]) => [key, output.Value ?? null]),
    nestedStacks: nestedStacks.sort(([a], [b]) => (a < b ? -1 : 1)),
  };
}
