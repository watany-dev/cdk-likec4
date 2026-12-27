import { byKey, compare } from "./compare.js";
import { asError, InputError } from "./errors.js";
import { constructPath, isJsonObject, jsonOf } from "./ir.js";
import { refAliases } from "./kms-alias.js";
import type { ConstructPath, Json, JsonObject } from "./ir.js";
import { must } from "./must.js";

/**
 * Manifest schema majors whose fields the generator reads (artifacts' `type`, `displayName`,
 * `environment`, `dependencies`, `properties`, and asset manifests' `files[].source`) were
 * checked to be the same. 15 is the one aws-cdk-lib 2.0.0 writes: docs/spec.md §5.
 */
export const SUPPORTED_MANIFEST_MAJORS = { oldest: 15, newest: 55 } as const;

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
  /** The account of the artifact's `environment`, absent when CDK wrote `unknown-account`. */
  readonly account?: string;
  /** The region of the artifact's `environment`, absent when CDK wrote `unknown-region`. */
  readonly region?: string;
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
  /** For a Service Catalog product's template: the ProductStack construct whose current template it is. */
  readonly product?: ConstructPath;
}

/** One version (provisioning artifact) of an AWS::ServiceCatalog::CloudFormationProduct. */
export interface ProductVersion {
  readonly logicalId: string;
  /** Its `Name`, or its index in `ProvisioningArtifactParameters` when it has none. */
  readonly version: string | number;
  /** The 64-hex asset hash in `Info.LoadTemplateFromURL`, the part before `.json`. */
  readonly assetHash: string | undefined;
}

export interface StackProduct extends ProductVersion {
  /** The template that declares the product. */
  readonly declaredIn: string;
  /** The template that the version loads, when an asset manifest of the stack names its file. */
  readonly loads?: { readonly file: string; readonly template: Template };
}

export interface StackInput {
  readonly layout: StackLayout;
  /** The stack's template first, then each nested stack's template after its parent. */
  readonly templates: readonly StackTemplate[];
  /** Every version of every Service Catalog product that the templates declare. */
  readonly products: readonly StackProduct[];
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
  /** `attributes["aws:cdk:cloudformation:type"]` of an L1 construct. */
  readonly cfnType?: string;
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
  /** Versions of the AWS::ServiceCatalog::CloudFormationProduct resources, in logical id order. */
  readonly products: readonly ProductVersion[];
}

export function parseJson(text: string, file: string): Json {
  try {
    return jsonOf(text);
  } catch (error) {
    throw new InputError(`${file} is not valid JSON (${asError(error).message}).`, RESYNTH);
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

/** Why `file` names no file in the assembly directory, or undefined when it names one. */
function notInAssembly(file: string): string | undefined {
  if (/^([\\/]|[A-Za-z]:)/.test(file) || /(^|[\\/])\.\.([\\/]|$)/.test(file))
    return "points outside the assembly directory";
  if (/(^|[\\/])\.?([\\/]|$)/.test(file)) return 'has an empty or "." path segment';
  return undefined;
}

function relativeFile(value: Json | undefined, what: string): string {
  const file = expectString(value, what);
  const problem = notInAssembly(file);
  if (problem !== undefined) throw new InputError(`${what} (${file}) ${problem}.`, RESYNTH);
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
    .sort(byKey);
}

/**
 * Account and region of a stack artifact's `environment` (`aws://<account>/<region>`). CDK writes
 * `unknown-account` and `unknown-region` for an environment-agnostic stack; those stay absent.
 */
function stackEnvironment(value: Json | undefined, what: string) {
  if (value === undefined) return {};
  const match = /^aws:\/\/([^/]+)\/([^/]+)$/.exec(expectString(value, what));
  if (match === null)
    throw new InputError(`${what} must have the form aws://<account>/<region>.`, RESYNTH);
  const [account, region] = [must(match[1]), must(match[2])];
  return {
    ...(account === "unknown-account" ? {} : { account }),
    ...(region === "unknown-region" ? {} : { region }),
  };
}

function resolveSibling(from: string, file: string): string {
  return from.slice(0, from.lastIndexOf("/") + 1) + file;
}

interface Located {
  readonly layout: StackLayout;
  /** The manifest that lists the stack, and the asset-manifest artifacts that the stack depends on. */
  readonly manifest: string;
  readonly assetManifests: readonly (readonly [id: string, artifact: JsonObject])[];
}

/**
 * Files by asset hash that the stack's asset manifests name with `packaging: "file"` (the
 * default) and a path inside the assembly directory.
 */
function fileAssets(
  get: (file: string) => Json | undefined,
  { manifest, assetManifests }: Located,
): Map<string | undefined, string> {
  const files = new Map<string | undefined, string>();
  for (const [id, artifact] of assetManifests) {
    const what = `${manifest} artifact ${id}`;
    const file = resolveSibling(
      manifest,
      relativeFile(
        expectObject(artifact.properties, `${what} properties`).file,
        `${what} properties.file`,
      ),
    );
    const json = get(file);
    if (json === undefined) continue;
    const entries = expectObject(json, file).files;
    for (const [hash, entry] of Object.entries(isJsonObject(entries) ? entries : {})) {
      const source = isJsonObject(entry) && isJsonObject(entry.source) ? entry.source : {};
      const path = optionalString(source.path);
      if ((source.packaging ?? "file") === "file" && path !== undefined && !notInAssembly(path))
        files.set(hash, resolveSibling(file, path));
    }
  }
  return files;
}

/**
 * Every product version that `templates` declare, with the template it loads when an asset
 * manifest of the stack names its file. Reads the asset manifests only for a stack with a version
 * that names an asset.
 */
function readProducts(
  get: (file: string) => Json | undefined,
  located: Located,
  templates: readonly StackTemplate[],
): StackProduct[] {
  const versions = templates.flatMap(({ file, template }) =>
    template.products.map((version) => ({ ...version, declaredIn: file })),
  );
  if (versions.every(({ assetHash }) => assetHash === undefined)) return versions;
  const assets = fileAssets(get, located);
  return versions.map((version) => {
    const file = assets.get(version.assetHash);
    if (file === undefined) return version;
    const json = get(file);
    return json === undefined
      ? version
      : { ...version, loads: { file, template: parseTemplate(json, file) } };
  });
}

/**
 * Follows the root manifest into nested assemblies (Stages), each stack's template, each
 * nested stack's template (`aws:asset:path` of its AWS::CloudFormation::Stack), and the template
 * each Service Catalog product version loads from an asset. `get` returns undefined for a file it
 * does not have; the walk then skips what that file would lead to.
 */
function walk(get: (file: string) => Json | undefined): Assembly | undefined {
  const manifests: Json[] = [];
  const layouts: Located[] = [];
  const readManifest = (file: string, stagePath?: ConstructPath): void => {
    const manifest = get(file);
    if (manifest === undefined) return;
    manifests.push(manifest);
    const listed = artifacts(manifest, file);
    for (const [id, artifact] of listed) {
      const what = `${file} artifact ${id}`;
      if (artifact.type === "aws:cloudformation:stack") {
        const properties = expectObject(artifact.properties, `${what} properties`);
        const stackName = optionalString(properties.stackName);
        layouts.push({
          layout: {
            artifactId: id,
            stackPath: constructPath(optionalString(artifact.displayName) ?? id),
            ...(stagePath === undefined ? {} : { stagePath }),
            templateFile: resolveSibling(
              file,
              relativeFile(properties.templateFile, `${what} properties.templateFile`),
            ),
            ...(stackName === undefined ? {} : { stackName }),
            ...stackEnvironment(artifact.environment, `${what} environment`),
          },
          manifest: file,
          assetManifests: listed.filter(
            ([other, each]) =>
              each.type === "cdk:asset-manifest" &&
              Array.isArray(artifact.dependencies) &&
              artifact.dependencies.includes(other),
          ),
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
    .sort((a, b) => compare(a.layout.stackPath, b.layout.stackPath))
    .map((located): StackInput => {
      const { layout } = located;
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
          const { properties } = must(
            template.resources.find((resource) => resource.logicalId === logicalId),
          );
          const parameters = isJsonObject(properties.Parameters) ? properties.Parameters : {};
          readTemplate(resolveSibling(file, nested), { file, logicalId, parameters });
        }
      };
      readTemplate(layout.templateFile);
      return { layout, templates, products: readProducts(get, located, templates) };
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
  const assembly = must(
    walk((file) => {
      if (Object.hasOwn(files, file)) return files[file];
      throw new InputError(`The assembly has no ${file}.`, RESYNTH);
    }),
  );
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
  const { oldest, newest } = SUPPORTED_MANIFEST_MAJORS;
  return major >= oldest && major <= newest
    ? []
    : [
        `manifest.json schema version ${version} is not one this generator was checked against ` +
          `(${oldest}.x to ${newest}.x); output may be incomplete.`,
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
  const cfnType = optionalString(attributes["aws:cdk:cloudformation:type"]);
  const children = Object.entries(
    expectObject(node.children ?? {}, `tree.json children of ${path}`),
  )
    .map(([id, child]) => treeNode(child, `${path}/${id}`))
    .sort((a, b) => compare(a.path, b.path));
  return {
    id: expectString(node.id, `tree.json node ${where} id`),
    path,
    ...(fqn === undefined ? {} : { fqn }),
    ...(logicalId === undefined ? {} : { logicalId }),
    ...(cfnType === undefined ? {} : { cfnType }),
    children,
  };
}

export function parseTree(tree: Json): TreeNode {
  return treeNode(expectObject(tree, "tree.json").tree, "root");
}

export function parseTemplate(json: Json | undefined, file: string): Template {
  const template = expectObject(json, file);
  // `cdk synth` writes no `Resources` for a stack that has none.
  const resources = expectObject(template.Resources ?? {}, `${file} Resources`);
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
      .sort((a, b) => compare(a.logicalId, b.logicalId)),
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
    nestedStacks: nestedStacks.sort(byKey),
    products: parsed
      .filter(({ type }) => type === "AWS::ServiceCatalog::CloudFormationProduct")
      .flatMap(({ logicalId, properties }) => {
        const versions = properties.ProvisioningArtifactParameters;
        return (Array.isArray(versions) ? versions : []).map((each, index): ProductVersion => {
          const version = isJsonObject(each) ? each : {};
          const info = isJsonObject(version.Info) ? version.Info : {};
          const url = info.LoadTemplateFromURL;
          return {
            logicalId,
            version: optionalString(version.Name) ?? index,
            assetHash: optionalString(isJsonObject(url) ? url["Fn::Sub"] : url)?.match(
              /([0-9a-f]{64})\.json/,
            )?.[1],
          };
        });
      }),
  };
}
