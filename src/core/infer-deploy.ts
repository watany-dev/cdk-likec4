import type { CfnResource, StackProduct, Template } from "./assembly.js";
import { dig } from "./infer-ends.js";
import { referencedIds } from "./infer-iam.js";
import { isJsonObject } from "./ir.js";
import type { ConstructPath, Edge, Json, JsonObject } from "./ir.js";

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

function targetsOf(
  pipeline: CfnResource,
  category: string,
  provider: string,
  configuration: JsonObject,
  template: Template,
  absorbedBy: ReadonlyMap<string, ConstructPath>,
  stackOfTemplate: ReadonlyMap<string, ConstructPath>,
): Target[] {
  const elements = (value: Json | undefined) => [
    ...new Set(
      referencedIds(value)
        .map((id) => absorbedBy.get(id))
        .filter((element) => element !== undefined),
    ),
  ];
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
    return elements(configuration[key]).map((to) => ({ to, kind, evidence: [named] }));
  const ids = new Set(referencedIds(configuration[key]));
  return template.resources
    .filter((resource) => ids.has(resource.logicalId) && resource.type === through.type)
    .flatMap((resource) =>
      elements(dig(resource.properties, through.path.split("."))).map((to) => ({
        to,
        kind,
        evidence: [named, `${resource.logicalId}: ${resource.type} ${through.path}`],
      })),
    );
}

/**
 * Relations from each CodePipeline to what its actions deploy and run, as `ACTION_TARGETS` and
 * CloudFormation's `TemplatePath` name them: one per pipeline and target, with the evidence of
 * every action that names it.
 */
export function inferPipelineActions(
  template: Template,
  absorbedBy: ReadonlyMap<string, ConstructPath>,
  stackOfTemplate: ReadonlyMap<string, ConstructPath>,
): Edge[] {
  const edges = new Map<string, Edge>();
  for (const resource of template.resources) {
    if (resource.type !== "AWS::CodePipeline::Pipeline") continue;
    const from = absorbedBy.get(resource.logicalId) as ConstructPath;
    for (const action of dig(resource.properties, ["Stages", "Actions"]).filter(isJsonObject)) {
      if (!isJsonObject(action.ActionTypeId) || !isJsonObject(action.Configuration)) continue;
      const { Category, Provider } = action.ActionTypeId;
      if (typeof Category !== "string" || typeof Provider !== "string") continue;
      const targets = targetsOf(
        resource,
        Category,
        Provider,
        action.Configuration,
        template,
        absorbedBy,
        stackOfTemplate,
      );
      for (const { to, kind, evidence } of targets) {
        const key = JSON.stringify([from, to]);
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
  }
  return [...edges.values()];
}

/**
 * A relation from each Service Catalog product to each ProductStack whose current template one of
 * its versions loads: Service Catalog deploys that template when the product is provisioned.
 */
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
