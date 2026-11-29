import { InputError } from "./errors.js";

/** The parts of `tree.json` the generator reads. */
export interface TreeNodeJson {
  readonly id: string;
  readonly path: string;
  readonly fqn?: string;
  readonly children: Readonly<Record<string, TreeNodeJson>>;
}

/** The parts of a stack template the generator reads. */
export interface TemplateJson {
  readonly resources: Readonly<Record<string, { readonly type: string; readonly path?: string }>>;
}

export interface ManifestJson {
  /** Construct path of the only stack. */
  readonly stackPath: string;
  readonly templateFile: string;
  readonly treeFile: string;
}

type Json = Readonly<Record<string, unknown>>;

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(file: string, what: string): never {
  throw new InputError("invalid-input", `${file}: ${what}`);
}

function object(value: unknown, file: string, where: string): Json {
  return isObject(value) ? value : fail(file, `${where} must be an object`);
}

function string(value: unknown, file: string, where: string): string {
  return typeof value === "string" ? value : fail(file, `${where} must be a string`);
}

export function parseManifest(json: unknown): ManifestJson {
  const file = "manifest.json";
  const artifacts = Object.entries(
    object(object(json, file, "manifest").artifacts, file, "artifacts"),
  ).map(([id, value]) => [id, object(value, file, `artifacts.${id}`)] as const);
  const ofType = (type: string) => artifacts.filter(([, artifact]) => artifact.type === type);

  const nested = ofType("cdk:cloud-assembly").map(([id]) => id);
  if (nested.length > 0)
    throw new InputError(
      "nested-assembly",
      `nested cloud assemblies (Stages) are not supported yet: ${nested.sort().join(", ")}`,
    );
  const stacks = ofType("aws:cloudformation:stack");
  if (stacks.length > 1)
    throw new InputError(
      "multiple-stacks",
      `only a single stack is supported yet, found: ${stacks
        .map(([id]) => id)
        .sort()
        .join(", ")}`,
    );
  const [stack] = stacks;
  if (stack === undefined) fail(file, "no aws:cloudformation:stack artifact");
  const [tree] = ofType("cdk:tree");
  if (tree === undefined) fail(file, "no cdk:tree artifact; synth without --no-tree-metadata");

  const [stackId, stackArtifact] = stack;
  const where = `artifacts.${stackId}`;
  return {
    stackPath:
      stackArtifact.displayName === undefined
        ? stackId
        : string(stackArtifact.displayName, file, `${where}.displayName`),
    templateFile: string(
      object(stackArtifact.properties, file, `${where}.properties`).templateFile,
      file,
      `${where}.properties.templateFile`,
    ),
    treeFile: string(
      object(tree[1].properties, file, `artifacts.${tree[0]}.properties`).file,
      file,
      `artifacts.${tree[0]}.properties.file`,
    ),
  };
}

function treeNode(json: unknown, file: string, where: string): TreeNodeJson {
  const node = object(json, file, where);
  const fqn =
    node.constructInfo === undefined
      ? undefined
      : object(node.constructInfo, file, `${where}.constructInfo`).fqn;
  const children =
    node.children === undefined ? {} : object(node.children, file, `${where}.children`);
  return {
    id: string(node.id, file, `${where}.id`),
    path: string(node.path, file, `${where}.path`),
    ...(fqn === undefined ? {} : { fqn: string(fqn, file, `${where}.constructInfo.fqn`) }),
    children: Object.fromEntries(
      Object.entries(children).map(([id, child]) => [id, treeNode(child, file, `${where}.${id}`)]),
    ),
  };
}

export function parseTree(json: unknown, file: string): TreeNodeJson {
  return treeNode(object(json, file, "tree file").tree, file, "tree");
}

export function parseTemplate(json: unknown, file: string): TemplateJson {
  const template = object(json, file, "template");
  const resources =
    template.Resources === undefined ? {} : object(template.Resources, file, "Resources");
  return {
    resources: Object.fromEntries(
      Object.entries(resources).map(([logicalId, value]) => {
        const where = `Resources.${logicalId}`;
        const resource = object(value, file, where);
        const metadata =
          resource.Metadata === undefined
            ? {}
            : object(resource.Metadata, file, `${where}.Metadata`);
        const path = metadata["aws:cdk:path"];
        return [
          logicalId,
          {
            type: string(resource.Type, file, `${where}.Type`),
            ...(path === undefined
              ? {}
              : { path: string(path, file, `${where}.Metadata.aws:cdk:path`) }),
          },
        ];
      }),
    ),
  };
}
