import type { CfnResource, Template, TreeNode } from "./assembly.js";
import { referencedIds } from "./cfn-values.js";
import type { ScopedTemplate } from "./extract.js";
import { POLICY_TYPES, PRINCIPAL_PROPERTY, roleReferences } from "./infer-iam.js";
import type { LibraryIam } from "./infer-iam.js";
import { NESTED_STACK_FQN, PRODUCT_STACK_FQN, STACK_FQN } from "./extract.js";
import { constructPath } from "./ir.js";
import type { ConstructPath } from "./ir.js";
import { must } from "./must.js";
import {
  BUCKET_DEPLOYMENT_FQNS,
  CDK_PIPELINES_FQN,
  CDK_PIPELINES_ROLES,
  isInternalConstruct,
} from "./registry.js";

const HIDDEN_WHEN_ONLY_HIDDEN_REFER_THROUGH: ReadonlyMap<string, RegExp> = new Map([
  ["AWS::IAM::Role", PRINCIPAL_PROPERTY],
  ["AWS::Lambda::LayerVersion", /^Layers$/],
  ["AWS::EC2::SecurityGroup", /(?:)/],
]);
const AWS_CLI_LAYER_FQN = "aws-cdk-lib.lambda_layer_awscli.AwsCliLayer";

function nodes(node: TreeNode): TreeNode[] {
  return [node, ...node.children.flatMap(nodes)];
}

/** A template's own construct and the construct path of each of its resources, from `scopeTemplates`. */
export type TemplateScope = Pick<ScopedTemplate, "root" | "paths">;

/** Why `hideInternal` hid a resource. */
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
  readonly reasons: ReadonlyMap<string, HideReason>;
}

export interface HideOptions {
  /** The template's nested stack is itself an internal construct: hide all but its nested stacks. */
  readonly all?: boolean;
  /** This template's nested stacks whose templates `all` hides: their Parameters feed only handlers. */
  readonly hiddenStacks?: ReadonlySet<string>;
}

export function hideInternal(
  { root: stack, paths }: TemplateScope,
  template: Template,
  { all = false, hiddenStacks = new Set() }: HideOptions = {},
): Hidden {
  const internal = stack.children
    .filter((child) => isInternalConstruct(child.id, child.fqn))
    .map((child) => `${child.path}/`);
  const stackNodes = nodes(stack);
  const nested = new Set(template.nestedStacks.map(([logicalId]) => logicalId));
  const deploymentLayers = stackNodes
    .filter((node) => node.fqn !== undefined && BUCKET_DEPLOYMENT_FQNS.includes(node.fqn))
    .flatMap((node) => node.children.filter((child) => child.fqn === AWS_CLI_LAYER_FQN))
    .map((layer) => `${layer.path}/`);
  const hidden = new Map<string, HideReason>();
  const hideByFirstReason = (resource: CfnResource, reason: HideReason) => {
    if (!hidden.has(resource.logicalId)) hidden.set(resource.logicalId, reason);
  };
  for (const resource of template.resources) {
    const path = paths.get(resource.logicalId);
    if (all) {
      if (!nested.has(resource.logicalId))
        hideByFirstReason(resource, { rule: "internal-stack", stack: stack.path });
      continue;
    }
    const construct = internal.find((prefix) => path?.startsWith(prefix) === true);
    if (construct !== undefined)
      hideByFirstReason(resource, {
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
    const path = paths.get(used.logicalId) ?? "";
    const unusedPartOfDeployment = deploymentLayers.some((prefix) => path.startsWith(prefix));
    if (
      (users.length > 0 || unusedPartOfDeployment) &&
      users.every(({ logicalId }) => hidden.has(logicalId) || hiddenStacks.has(logicalId))
    )
      hideByFirstReason(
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
      hideByFirstReason(resource, {
        rule: "attached-only-to-hidden",
        roles: [...new Set(roles)].sort(),
      });
  }
  return {
    template: {
      ...template,
      resources: template.resources.filter((resource) => !hidden.has(resource.logicalId)),
    },
    reasons: hidden,
  };
}

const ROLE_FQN = "aws-cdk-lib.aws_iam.Role";

export function pipelineByDefaultPolicy(
  { root: stack, paths }: TemplateScope,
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
  return new Map(
    template.resources.map(({ logicalId }) => [logicalId, pipelineOf.get(paths.get(logicalId))]),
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
 * The IAM roles and policies of a template that a library construct creates or writes to, by
 * construct path and fqn: user code puts its own constructs into an app, a stage, a stack, or a
 * plain `Construct`. A user's role that a library construct's resource names in a role property
 * is passed to that construct, which adds its statements to the role's `DefaultPolicy`.
 */
export function libraryIam({ root: stack, paths }: TemplateScope, template: Template): LibraryIam {
  const parentOf = new Map<ConstructPath, TreeNode>();
  for (const node of nodes(stack))
    for (const child of node.children) parentOf.set(child.path, node);
  const isLibrary = (node: TreeNode | undefined) =>
    node?.fqn !== undefined && !APP_SCOPE_FQNS.includes(node.fqn);
  const libraryRole = (node: TreeNode | undefined) =>
    node?.fqn === ROLE_FQN && isLibrary(parentOf.get(node.path));
  const roles = new Set<ConstructPath>();
  const passed = new Set<ConstructPath>();
  for (const resource of template.resources) {
    const path = must(paths.get(resource.logicalId));
    const construct = parentOf.get(path);
    if (libraryRole(construct)) roles.add(path);
    else if (isLibrary(construct))
      for (const role of roleReferences(resource).flatMap((id) => paths.get(id) ?? [])) {
        const owner = parentOf.get(role);
        if (owner?.fqn === ROLE_FQN && !libraryRole(owner)) passed.add(role);
      }
  }
  const passedRoles = new Set([...passed].map((path) => parentOf.get(path)));
  const policies = new Set<string>();
  for (const { logicalId } of template.resources) {
    const construct = parentOf.get(must(paths.get(logicalId)));
    if (construct?.fqn === undefined || !POLICY_FQNS.includes(construct.fqn)) continue;
    const owner = parentOf.get(construct.path);
    if (owner?.fqn === ROLE_FQN ? libraryRole(owner) || passedRoles.has(owner) : isLibrary(owner))
      policies.add(logicalId);
  }
  return { roles, passed, policies };
}
