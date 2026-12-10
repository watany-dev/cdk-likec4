import { InputError } from "./errors.js";
import { constructPath, isJsonObject } from "./ir.js";
import type { ConstructPath, Json, JsonObject } from "./ir.js";

export const SUPPORTED_MANIFEST_MAJORS: readonly number[] = [55];

const RESYNTH = "Re-run `cdk synth` and pass the resulting cdk.out directory.";

export interface StackLayout {
  readonly artifactId: string;
  readonly stackPath: ConstructPath;
  /** Template file, relative to the assembly directory. */
  readonly templateFile: string;
  /** tree.json file, relative to the assembly directory. */
  readonly treeFile: string;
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
  return file;
}

function artifacts(manifest: Json): [string, JsonObject][] {
  const root = expectObject(manifest, "manifest.json");
  const entries = Object.entries(expectObject(root.artifacts ?? {}, "manifest.json artifacts"));
  return entries
    .map(([id, artifact]): [string, JsonObject] => [
      id,
      expectObject(artifact, `manifest.json artifact ${id}`),
    ])
    .sort(([a], [b]) => (a < b ? -1 : 1));
}

/** Finds every stack with its template, and tree.json, sorted by stack path. */
export function stackLayouts(manifest: Json): readonly StackLayout[] {
  const all = artifacts(manifest);
  const stages = all.filter(([, artifact]) => artifact.type === "cdk:cloud-assembly");
  if (stages.length > 0)
    throw new InputError(
      `The assembly contains nested assemblies (Stages: ${stages.map(([id]) => id).join(", ")}).`,
      "Synthesize an app whose stack is defined directly under the App; Stages are not supported yet.",
    );
  const stacks = all.filter(([, artifact]) => artifact.type === "aws:cloudformation:stack");
  if (stacks.length === 0)
    throw new InputError(
      "manifest.json has no aws:cloudformation:stack artifact.",
      "Synthesize an app that defines at least one Stack and pass its cdk.out directory.",
    );
  const tree = all.find(([, artifact]) => artifact.type === "cdk:tree");
  if (tree === undefined)
    throw new InputError(
      "manifest.json has no cdk:tree artifact (tree.json).",
      "Do not disable tree metadata (App `treeMetadata: false`) and re-run `cdk synth`.",
    );
  const treeFile = relativeFile(
    expectObject(tree[1].properties, `manifest.json artifact ${tree[0]} properties`).file,
    `manifest.json artifact ${tree[0]} properties.file`,
  );
  return stacks
    .map(([artifactId, stack]): StackLayout => {
      const what = `manifest.json artifact ${artifactId}`;
      return {
        artifactId,
        stackPath: constructPath(optionalString(stack.displayName) ?? artifactId),
        templateFile: relativeFile(
          expectObject(stack.properties, `${what} properties`).templateFile,
          `${what} properties.templateFile`,
        ),
        treeFile,
      };
    })
    .sort((a, b) => (a.stackPath < b.stackPath ? -1 : 1));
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
  const outputs = isJsonObject(template.Outputs) ? Object.values(template.Outputs) : [];
  const parsed = Object.entries(resources)
    .map(([logicalId, value]): CfnResource => {
      const resource = expectObject(value, `${file} resource ${logicalId}`);
      const metadata = isJsonObject(resource.Metadata) ? resource.Metadata : {};
      const path = optionalString(metadata["aws:cdk:path"]);
      return {
        logicalId,
        type: expectString(resource.Type, `${file} resource ${logicalId} Type`),
        ...(path === undefined ? {} : { path: constructPath(path) }),
        properties: isJsonObject(resource.Properties) ? resource.Properties : {},
      };
    })
    .sort((a, b) => (a.logicalId < b.logicalId ? -1 : 1));
  return {
    resources: parsed,
    exports: [
      ...outputs.filter(isJsonObject).flatMap((output): [string, Json][] => {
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
  };
}
