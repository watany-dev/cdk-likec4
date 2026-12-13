import type { CfnResource, Template, TreeNode } from "./assembly.js";
import { PRINCIPAL_PROPERTY, referencedIds } from "./infer-iam.js";
import type { LibraryIam } from "./infer-iam.js";
import { NESTED_STACK_FQN, PRODUCT_STACK_FQN, STACK_FQN } from "./extract.js";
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

function resourcePathOf(stack: TreeNode): (resource: CfnResource) => ConstructPath | undefined {
  const treePaths = new Map(nodes(stack).map((node) => [node.logicalId, node.path]));
  return (resource) => resource.path ?? treePaths.get(resource.logicalId);
}

/** Why `hideInternal` hid a resource; `explain` prints it. */
export type HideReason =
  /** Below a child of the stack that `INTERNAL_CONSTRUCT_RULES` names. */
  | { readonly rule: "internal-construct"; readonly construct: ConstructPath }
  /** In the template of a nested stack that is itself an internal construct. */
  | { readonly rule: "internal-stack"; readonly stack: ConstructPath }
  /** A role, layer or security group that only hidden resources (or hidden nested stacks) name. */
  | { readonly rule: "used-only-by-hidden"; readonly users: readonly string[] }
  /** An `AwsCliLayer` of a BucketDeployment whose shared handler loads another deployment's layer. */
  | { readonly rule: "unloaded-deployment-layer" }
  /** An IAM policy that is attached only to hidden roles. */
  | { readonly rule: "attached-only-to-hidden"; readonly roles: readonly string[] };

export interface Hidden {
  readonly template: Template;
  readonly hidden: ReadonlySet<string>;
  /** Why each logical id of `hidden` is hidden. */
  readonly reasons: ReadonlyMap<string, HideReason>;
}

export interface HideOptions {
  /** The template's nested stack is itself an internal construct: hide all but its nested stacks. */
  readonly all?: boolean;
  /** This template's nested stacks whose templates `all` hides: their Parameters feed only handlers. */
  readonly hiddenStacks?: ReadonlySet<string>;
}

/** `stack` is the template's own construct, the stack or the NestedStack, from `scopeTemplates`. */
export function hideInternal(
  stack: TreeNode,
  template: Template,
  { all = false, hiddenStacks = new Set() }: HideOptions = {},
): Hidden {
  const internal = stack.children
    .filter((child) => isInternalConstruct(child.id, child.fqn))
    .map((child) => `${child.path}/`);
  const stackNodes = nodes(stack);
  const pathOf = resourcePathOf(stack);
  const nested = new Set(template.nestedStacks.map(([logicalId]) => logicalId));
  const deploymentLayers = stackNodes
    .filter((node) => node.fqn !== undefined && BUCKET_DEPLOYMENT_FQNS.includes(node.fqn))
    .flatMap((node) => node.children.filter((child) => child.fqn === AWS_CLI_LAYER_FQN))
    .map((layer) => `${layer.path}/`);
  const hidden = new Map<string, HideReason>();
  // The first rule that hides a resource is its reason.
  const hide = (resource: CfnResource, reason: HideReason) => {
    if (!hidden.has(resource.logicalId)) hidden.set(resource.logicalId, reason);
  };
  for (const resource of template.resources) {
    const path = pathOf(resource);
    if (all) {
      if (!nested.has(resource.logicalId))
        hide(resource, { rule: "internal-stack", stack: stack.path });
      continue;
    }
    const construct = internal.find((prefix) => path?.startsWith(prefix) === true);
    if (construct !== undefined)
      hide(resource, {
        rule: "internal-construct",
        construct: constructPath(construct.slice(0, -1)),
      });
  }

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
    const users =
      referrers
        .get(used.logicalId)
        ?.filter(({ key, logicalId }) => property.test(key) || hiddenStacks.has(logicalId)) ?? [];
    // Deployments with the same settings share one handler, which loads only the first one's layer.
    const path = pathOf(used) ?? "";
    const unusedPartOfDeployment = deploymentLayers.some((prefix) => path.startsWith(prefix));
    if (
      (users.length > 0 || unusedPartOfDeployment) &&
      users.every(({ logicalId }) => hidden.has(logicalId) || hiddenStacks.has(logicalId))
    )
      hide(
        used,
        users.length === 0
          ? { rule: "unloaded-deployment-layer" }
          : {
              rule: "used-only-by-hidden",
              users: [...new Set(users.map(({ logicalId }) => logicalId))].sort(),
            },
      );
  }
  const rolesOfPolicy = (resource: CfnResource) => {
    if (!POLICY_TYPES.includes(resource.type)) return [];
    const roles = [
      ...referencedIds(resource.properties.Roles),
      ...(referrers.get(resource.logicalId) ?? [])
        .filter(({ key }) => key === "ManagedPolicyArns")
        .map(({ logicalId }) => logicalId),
    ];
    return roles.length > 0 && roles.every((role) => hidden.has(role)) ? roles : [];
  };
  for (const resource of template.resources) {
    const roles = rolesOfPolicy(resource);
    if (roles.length > 0)
      hide(resource, { rule: "attached-only-to-hidden", roles: [...new Set(roles)].sort() });
  }
  return {
    template: {
      ...template,
      resources: template.resources.filter((resource) => !hidden.has(resource.logicalId)),
    },
    hidden: new Set(hidden.keys()),
    reasons: hidden,
  };
}

const ROLE_FQN = "aws-cdk-lib.aws_iam.Role";

export function pipelineByDefaultPolicy(
  stack: TreeNode,
  template: Template,
): ReadonlyMap<string, ConstructPath | undefined> {
  const pipelineOf = new Map<ConstructPath | undefined, ConstructPath>();
  const rules = Object.values(CDK_PIPELINES_ROLES);
  for (const pipeline of nodes(stack).filter((node) => node.fqn === CDK_PIPELINES_FQN))
    for (const role of nodes(pipeline)) {
      const below = role.path.slice(pipeline.path.length + 1);
      if (role.fqn === ROLE_FQN && rules.some((rule) => rule.test(below)))
        pipelineOf.set(constructPath(`${role.path}/DefaultPolicy/Resource`), pipeline.path);
    }
  const pathOf = resourcePathOf(stack);
  return new Map(
    template.resources.map((resource) => [resource.logicalId, pipelineOf.get(pathOf(resource))]),
  );
}

/** Scopes that a user's code, not a library, fills with constructs. */
const APP_SCOPE_FQNS: readonly string[] = [
  "constructs.Construct",
  "aws-cdk-lib.App",
  "aws-cdk-lib.Stage",
  STACK_FQN,
  NESTED_STACK_FQN,
  PRODUCT_STACK_FQN,
  // The base class of a user's own L2-style construct.
  "aws-cdk-lib.Resource",
];
const POLICY_FQNS: readonly string[] = [
  "aws-cdk-lib.aws_iam.Policy",
  "aws-cdk-lib.aws_iam.ManagedPolicy",
];

/**
 * The IAM roles and policies of a template that a library construct creates, by construct path and
 * fqn: user code puts its own constructs into an app, a stage, a stack, or a plain `Construct`.
 * `stack` is the template's own construct, as for `hideInternal`.
 */
export function libraryIam(stack: TreeNode, template: Template): LibraryIam {
  const parentOf = new Map<ConstructPath, TreeNode>();
  for (const node of nodes(stack))
    for (const child of node.children) parentOf.set(child.path, node);
  const isLibrary = (node: TreeNode | undefined) =>
    node?.fqn !== undefined && !APP_SCOPE_FQNS.includes(node.fqn);
  const libraryRole = (node: TreeNode | undefined) =>
    node?.fqn === ROLE_FQN && isLibrary(parentOf.get(node.path));
  const pathOf = resourcePathOf(stack);
  const roles = new Set<string>();
  const policies = new Set<string>();
  for (const resource of template.resources) {
    const path = pathOf(resource);
    const construct = path === undefined ? undefined : parentOf.get(path);
    if (construct === undefined) continue;
    if (libraryRole(construct)) roles.add(resource.logicalId);
    const owner = parentOf.get(construct.path);
    if (
      construct.fqn !== undefined &&
      POLICY_FQNS.includes(construct.fqn) &&
      (owner?.fqn === ROLE_FQN ? libraryRole(owner) : isLibrary(owner))
    )
      policies.add(resource.logicalId);
  }
  return { roles, policies };
}
