import type { CfnResource, Template, TreeNode } from "./assembly.js";
import { PRINCIPAL_PROPERTY, referencedIds } from "./infer-iam.js";
import { constructPath } from "./ir.js";
import type { ConstructPath } from "./ir.js";
import {
  BUCKET_DEPLOYMENT_FQNS,
  CDK_PIPELINES_FQN,
  CDK_PIPELINES_ROLES,
  isInternalConstruct,
} from "./registry.js";

const POLICY_TYPES: readonly string[] = ["AWS::IAM::Policy", "AWS::IAM::ManagedPolicy"];

const HIDDEN_WHEN_ONLY_HIDDEN_REFER_THROUGH: ReadonlyMap<string, RegExp> = new Map([
  ["AWS::IAM::Role", PRINCIPAL_PROPERTY],
  ["AWS::Lambda::LayerVersion", /^Layers$/],
  ["AWS::EC2::SecurityGroup", /(?:)/],
]);
const AWS_CLI_LAYER_FQN = "aws-cdk-lib.lambda_layer_awscli.AwsCliLayer";

function nodes(node: TreeNode): TreeNode[] {
  return [node, ...node.children.flatMap(nodes)];
}

/** `aws:cdk:path`, or the path of the tree.json node with the resource's logical id. */
function resourcePathOf(stack: TreeNode): (resource: CfnResource) => ConstructPath | undefined {
  const treePaths = new Map(nodes(stack).map((node) => [node.logicalId, node.path]));
  return (resource) => resource.path ?? treePaths.get(resource.logicalId);
}

export interface Hidden {
  readonly template: Template;
  readonly hidden: ReadonlySet<string>;
}

/** `stack` is the template's own construct, the stack or the NestedStack, from `scopeTemplates`. */
export function hideInternal(stack: TreeNode, template: Template): Hidden {
  const internal = stack.children
    .filter((child) => isInternalConstruct(child.id, child.fqn))
    .map((child) => `${child.path}/`);
  const stackNodes = nodes(stack);
  const pathOf = resourcePathOf(stack);
  const deploymentLayers = stackNodes
    .filter((node) => node.fqn !== undefined && BUCKET_DEPLOYMENT_FQNS.includes(node.fqn))
    .flatMap((node) => node.children.filter((child) => child.fqn === AWS_CLI_LAYER_FQN))
    .map((layer) => `${layer.path}/`);
  const hidden = new Set(
    template.resources
      .filter((resource) => {
        const path = pathOf(resource);
        return path !== undefined && internal.some((prefix) => path.startsWith(prefix));
      })
      .map((resource) => resource.logicalId),
  );

  const referrers = new Map<string, { readonly key: string; readonly logicalId: string }[]>();
  for (const { logicalId, properties } of template.resources)
    for (const [key, value] of Object.entries(properties))
      for (const id of referencedIds(value)) {
        const list = referrers.get(id) ?? [];
        list.push({ key, logicalId });
        referrers.set(id, list);
      }
  for (const used of template.resources) {
    const property = HIDDEN_WHEN_ONLY_HIDDEN_REFER_THROUGH.get(used.type);
    if (property === undefined) continue;
    const users = referrers.get(used.logicalId)?.filter(({ key }) => property.test(key)) ?? [];
    // Deployments with the same settings share one handler, which loads only the first one's layer.
    const path = pathOf(used) ?? "";
    const unusedPartOfDeployment = deploymentLayers.some((prefix) => path.startsWith(prefix));
    if (
      (users.length > 0 || unusedPartOfDeployment) &&
      users.every((user) => hidden.has(user.logicalId))
    )
      hidden.add(used.logicalId);
  }
  const attachedOnlyToHidden = (resource: CfnResource) => {
    if (!POLICY_TYPES.includes(resource.type)) return false;
    const roles = [
      ...referencedIds(resource.properties.Roles),
      ...template.resources
        .filter((role) =>
          referencedIds(role.properties.ManagedPolicyArns).includes(resource.logicalId),
        )
        .map((role) => role.logicalId),
    ];
    return roles.length > 0 && roles.every((role) => hidden.has(role));
  };
  for (const resource of template.resources)
    if (attachedOnlyToHidden(resource)) hidden.add(resource.logicalId);
  return {
    template: {
      ...template,
      resources: template.resources.filter((resource) => !hidden.has(resource.logicalId)),
    },
    hidden,
  };
}

const ROLE_FQN = "aws-cdk-lib.aws_iam.Role";

/**
 * The roles that a `pipelines.CodePipeline` below `stack` creates for itself (`CDK_PIPELINES_ROLES`),
 * by the logical id of their `AWS::IAM::Role` in `template`, each with the path of its CodePipeline.
 */
export function cdkPipelinesRoles(
  stack: TreeNode,
  template: Template,
): ReadonlyMap<string, ConstructPath> {
  const pipelineOf = new Map<ConstructPath | undefined, ConstructPath>();
  for (const pipeline of nodes(stack).filter((node) => node.fqn === CDK_PIPELINES_FQN))
    for (const role of nodes(pipeline)) {
      const below = role.path.slice(pipeline.path.length + 1);
      if (role.fqn === ROLE_FQN && CDK_PIPELINES_ROLES.some((rule) => rule.test(below)))
        pipelineOf.set(constructPath(`${role.path}/Resource`), pipeline.path);
    }
  const pathOf = resourcePathOf(stack);
  return new Map(
    template.resources.flatMap((resource) => {
      const pipeline = pipelineOf.get(pathOf(resource));
      return pipeline === undefined ? [] : [[resource.logicalId, pipeline] as const];
    }),
  );
}
