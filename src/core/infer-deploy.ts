import type { CfnResource, StackProduct } from "./assembly.js";
import { dig, resolved } from "./cfn-values.js";
import { isJsonObject } from "./ir.js";
import type { ConstructPath, Edge, Json, JsonObject } from "./ir.js";
import type { LinkedTemplate } from "./cross-stack.js";
import { must } from "./must.js";

/**
 * The `Configuration` key that names an action's target, by `ActionTypeId` as
 * `<Category>/<Provider>`, and the kind of the pipeline → target relation. With `through`, the key
 * names a resource of that type, and its properties at `path` name the target. CloudFormation
 * deploy actions name a template instead, and are read apart.
 */
const ACTION_TARGETS: Readonly<
  Record<
    string,
    {
      readonly key: string;
      readonly kind: "deploy" | "uses";
      readonly through?: { readonly type: string; readonly path: string };
    }
  >
> = {
  "Build/CodeBuild": { key: "ProjectName", kind: "uses" },
  "Deploy/CodeDeploy": {
    key: "DeploymentGroupName",
    kind: "deploy",
    through: { type: "AWS::CodeDeploy::DeploymentGroup", path: "AutoScalingGroups" },
  },
  "Deploy/CodeDeployToECS": {
    key: "DeploymentGroupName",
    kind: "deploy",
    through: { type: "AWS::CodeDeploy::DeploymentGroup", path: "ECSServices.ServiceName" },
  },
  "Deploy/ECS": { key: "ServiceName", kind: "deploy" },
  "Deploy/S3": { key: "BucketName", kind: "deploy" },
  "Test/CodeBuild": { key: "ProjectName", kind: "uses" },
};

interface Target {
  readonly to: ConstructPath;
  readonly kind: "deploy" | "uses";
  readonly evidence: readonly string[];
}

/** What an action can deploy or deploy through, in any template of the assembly. */
export interface Deployables {
  /** Each resource by its construct path, with what the references of its template resolve to. */
  readonly declaredAt: ReadonlyMap<
    ConstructPath,
    { readonly resource: CfnResource; readonly refs: LinkedTemplate["refs"] }
  >;
  readonly stackOfTemplate: ReadonlyMap<string, ConstructPath>;
}

export function deployables(
  templates: readonly LinkedTemplate[],
  stackOfTemplate: Deployables["stackOfTemplate"],
): Deployables {
  return {
    declaredAt: new Map(
      templates.flatMap(({ template, refs, resources }) =>
        template.resources.flatMap((resource) => {
          const path = resources.get(resource.logicalId);
          return path === undefined ? [] : [[path, { resource, refs }] as const];
        }),
      ),
    ),
    stackOfTemplate,
  };
}

const distinct = (value: Json | undefined, refs: LinkedTemplate["refs"]) => [
  ...new Set(resolved(value, refs)),
];

function targetsOf(
  pipeline: CfnResource,
  category: string,
  provider: string,
  configuration: JsonObject,
  { refs, resources }: LinkedTemplate,
  { declaredAt, stackOfTemplate }: Deployables,
): Target[] {
  if (category === "Deploy" && provider === "CloudFormation") {
    const path = configuration.TemplatePath;
    const file = typeof path === "string" ? path.split("::")[1] : undefined;
    const to = file === undefined ? undefined : stackOfTemplate.get(file);
    return to === undefined
      ? []
      : [
          {
            to,
            kind: "deploy",
            evidence: [`${pipeline.logicalId}: ${pipeline.type} TemplatePath ${file}`],
          },
        ];
  }
  const target = ACTION_TARGETS[`${category}/${provider}`];
  if (target === undefined) return [];
  const { key, kind, through } = target;
  const named = `${pipeline.logicalId}: ${pipeline.type} ${provider} ${key}`;
  if (through === undefined)
    return distinct(configuration[key], refs).map((to) => ({ to, kind, evidence: [named] }));
  return distinct(configuration[key], resources).flatMap((path) => {
    const { resource, refs: theirs } = must(declaredAt.get(path));
    if (resource.type !== through.type) return [];
    return distinct(dig(resource.properties, through.path.split(".")), theirs).map((to) => ({
      to,
      kind,
      evidence: [named, `${resource.logicalId}: ${resource.type} ${through.path}`],
    }));
  });
}

/**
 * Relations from each CodePipeline to what its actions deploy and run, as `ACTION_TARGETS` and
 * CloudFormation's `TemplatePath` name them: one per pipeline, target and kind, with the evidence
 * of every action of that kind that names it. `onePerDirection` keeps the `deploy` one.
 */
export function inferPipelineActions(linked: LinkedTemplate, targets: Deployables): Edge[] {
  const edges = new Map<string, Edge>();
  for (const pipeline of linked.template.resources) {
    if (pipeline.type !== "AWS::CodePipeline::Pipeline") continue;
    const from = must(linked.refs.get(pipeline.logicalId));
    const found = dig(pipeline.properties, ["Stages", "Actions"]).flatMap((action) =>
      dig(action, ["ActionTypeId"])
        .filter(isJsonObject)
        .flatMap(({ Category, Provider }) =>
          typeof Category === "string" && typeof Provider === "string"
            ? dig(action, ["Configuration"])
                .filter(isJsonObject)
                .flatMap((configuration) =>
                  targetsOf(pipeline, Category, Provider, configuration, linked, targets),
                )
            : [],
        ),
    );
    for (const { to, kind, evidence } of found) {
      const key = JSON.stringify([from, to, kind]);
      edges.set(key, {
        from,
        to,
        kind,
        via: "pipeline",
        confidence: "high",
        evidence: [...new Set([...(edges.get(key)?.evidence ?? []), ...evidence])],
      });
    }
  }
  return [...edges.values()];
}

export function inferProductTemplates(
  products: readonly StackProduct[],
  drawn: ReadonlyMap<string, ConstructPath>,
  absorbedBy: (file: string, logicalId: string) => ConstructPath | undefined,
): Edge[] {
  const edges = new Map<string, Edge>();
  for (const { declaredIn, logicalId, loads } of products) {
    if (loads === undefined) continue;
    const to = drawn.get(loads.file);
    const from = absorbedBy(declaredIn, logicalId);
    if (to === undefined || from === undefined) continue;
    const key = JSON.stringify([from, to]);
    const evidence = `${logicalId}: AWS::ServiceCatalog::CloudFormationProduct LoadTemplateFromURL ${loads.file}`;
    edges.set(key, {
      from,
      to,
      kind: "deploy",
      via: "product",
      confidence: "high",
      evidence: [...new Set([...(edges.get(key)?.evidence ?? []), evidence])],
    });
  }
  return [...edges.values()];
}
