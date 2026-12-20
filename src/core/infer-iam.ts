import type { CfnResource, Template } from "./assembly.js";
import { referencedIds } from "./cfn-values.js";
import { byKey, compare } from "./compare.js";
import { isJsonObject } from "./ir.js";
import type { ConstructPath, Edge, EdgeKind, InferResult, Json, JsonObject } from "./ir.js";
import type { NameLookup } from "./names.js";
import { matches } from "./registry.js";
import { hasNoResourceTypes, isBootstrapAsset, isWildcardArn } from "./unspecific.js";

type ActionClass = "read" | "write" | "publish" | "invoke";

export const ACTION_RULES: readonly (readonly [
  pattern: string,
  classes: readonly ActionClass[],
])[] = [
  ["publish", ["publish"]],
  ["putevents", ["publish"]],
  ["invokefunction", ["invoke"]],
  ["startexecution", ["invoke"]],
  // Metadata lookups that every grant adds next to its data actions; they read no data.
  ["describe*", []],
  ["getqueueurl", []],
  ["getqueueattributes", []],
  ["getbucketlocation", []],
  ["get*", ["read"]],
  ["list*", ["read"]],
  ["describe*", ["read"]],
  ["query", ["read"]],
  ["scan", ["read"]],
  ["receive*", ["read"]],
  ["put*", ["write"]],
  ["update*", ["write"]],
  ["delete*", ["write"]],
  ["send*", ["write"]],
];

/**
 * Event sources whose poller calls the source with the receiver's role, by CloudFormation type:
 * the properties that name the source and the receiver, and the actions the poller takes. A grant
 * of only these actions from the receiver to its source is evidence of the trigger, not a read.
 */
export const POLLERS: Readonly<
  Record<
    string,
    { readonly source: string; readonly receiver: string; readonly actions: readonly string[] }
  >
> = {
  "AWS::Lambda::EventSourceMapping": {
    source: "EventSourceArn",
    receiver: "FunctionName",
    actions: [
      // SQS
      "sqs:ChangeMessageVisibility",
      "sqs:DeleteMessage",
      "sqs:GetQueueAttributes",
      "sqs:GetQueueUrl",
      "sqs:ReceiveMessage",
      // DynamoDB Streams
      "dynamodb:DescribeStream",
      "dynamodb:GetRecords",
      "dynamodb:GetShardIterator",
      "dynamodb:ListStreams",
      // Kinesis Data Streams, with enhanced fan-out consumers
      "kinesis:DescribeStream",
      "kinesis:DescribeStreamConsumer",
      "kinesis:DescribeStreamSummary",
      "kinesis:GetRecords",
      "kinesis:GetShardIterator",
      "kinesis:ListShards",
      "kinesis:ListStreams",
      "kinesis:SubscribeToShard",
    ],
  },
};

export const NAME_THE_RESOURCE =
  'If the statement is for a resource in this stack, name that resource in Resource instead of "*".';
export const BUILD_THE_ARN =
  "If it is in this stack, build the ARN from the resource (Ref or Fn::GetAtt, such as a construct's ARN attribute), or fix the name so that it matches the resource.";

/** Where a warning goes: listed, summed up on any role or on library roles, or with the bootstrap ones. */
type SumUpOnRoles = "any" | "library" | "none" | "bootstrap";

interface Grant {
  readonly from: ConstructPath;
  readonly to: ConstructPath;
  readonly actionsByPolicy: Map<string, Set<string>>;
  readonly nameEvidence: Set<string>;
  byRef: boolean;
}

export const PRINCIPAL_PROPERTY = /Role(Arn)?$/;

const NESTED_ROLE_PROPERTIES: Readonly<
  Record<string, (properties: JsonObject) => Json | undefined>
> = {
  "AWS::ApiGateway::Method": ({ Integration }) =>
    isJsonObject(Integration) ? Integration.Credentials : undefined,
  "AWS::ApiGatewayV2::Integration": ({ CredentialsArn }) => CredentialsArn,
  "AWS::EC2::FlowLog": ({ DeliverLogsPermissionArn }) => DeliverLogsPermissionArn,
  "AWS::Config::RemediationConfiguration": ({ Parameters }) => {
    const role = isJsonObject(Parameters) ? Parameters.AutomationAssumeRole : undefined;
    const value = isJsonObject(role) ? role.StaticValue : undefined;
    return isJsonObject(value) ? value.Values : undefined;
  },
};

export function classify(action: string): readonly ActionClass[] {
  const name = action.slice(action.indexOf(":") + 1).toLowerCase();
  if (name === "*") return ["read", "write"];
  return ACTION_RULES.find(([pattern]) => matches(pattern, name))?.[1] ?? [];
}

export function kindFor(actions: Iterable<string>): EdgeKind {
  return kindOfClasses(new Set([...actions].flatMap(classify)));
}

const CLASSES_OF_KIND: Readonly<Partial<Record<EdgeKind, readonly ActionClass[]>>> = {
  invoke: ["invoke"],
  publish: ["publish"],
  readwrite: ["read", "write"],
  read: ["read"],
  write: ["write"],
};

/**
 * The kind of one IAM relation whose actions are those of both, the same as `kindFor` of all their
 * actions: Stages that grant the same principal different actions on one target.
 */
export function joinKinds(a: EdgeKind, b: EdgeKind): EdgeKind {
  return kindOfClasses(new Set([a, b].flatMap((kind) => CLASSES_OF_KIND[kind] ?? [])));
}

function kindOfClasses(classes: ReadonlySet<ActionClass>): EdgeKind {
  if (classes.has("invoke")) return "invoke";
  if (classes.has("publish")) return "publish";
  if (classes.has("read") && classes.has("write")) return "readwrite";
  if (classes.has("read")) return "read";
  if (classes.has("write")) return "write";
  return "uses";
}

function list(value: Json | undefined): Json[] {
  return value === undefined ? [] : Array.isArray(value) ? value : [value];
}

interface PolicySource {
  readonly logicalId: string;
  readonly roles: readonly string[];
  /** Roles of another template, named through a nested stack's Parameters or an import. */
  readonly passed: readonly string[];
  readonly groupsAndUsers: readonly string[];
  readonly namesOutsideTemplate: boolean;
  readonly document: Json | undefined;
  /** Whether it is an inline policy of its one role. */
  readonly inline?: true;
}

export const POLICY_TYPES: readonly string[] = ["AWS::IAM::Policy", "AWS::IAM::ManagedPolicy"];

function policySources(
  template: Template,
  resolve: (value: Json | undefined) => string[],
): PolicySource[] {
  const holdersByManagedPolicy = new Map<string, string[]>();
  for (const holder of template.resources)
    for (const policy of resolve(holder.properties.ManagedPolicyArns)) {
      const list = holdersByManagedPolicy.get(policy) ?? [];
      list.push(holder.logicalId);
      holdersByManagedPolicy.set(policy, list);
    }
  const roleIds = new Set(
    template.resources
      .filter(({ type }) => type === "AWS::IAM::Role")
      .map(({ logicalId }) => logicalId),
  );
  const attached = ({ logicalId, properties }: CfnResource) => {
    const holders = [
      ...new Set([
        ...resolve(properties.Roles),
        ...resolve(properties.Groups),
        ...resolve(properties.Users),
        ...(holdersByManagedPolicy.get(logicalId) ?? []),
      ]),
    ];
    const own = new Set(resolve(properties.Roles));
    return {
      roles: holders.filter((id) => roleIds.has(id)),
      passed: [...new Set(referencedIds(properties.Roles))].filter((id) => !own.has(id)),
      groupsAndUsers: holders.filter((id) => !roleIds.has(id)),
      namesOutsideTemplate: [properties.Roles, properties.Groups, properties.Users]
        .flatMap(list)
        .some((value) => resolve(value).length === 0),
    };
  };
  return template.resources.flatMap((resource): PolicySource[] => {
    switch (resource.type) {
      case "AWS::IAM::Policy":
      case "AWS::IAM::ManagedPolicy":
        return [
          {
            logicalId: resource.logicalId,
            ...attached(resource),
            document: resource.properties.PolicyDocument,
          },
        ];
      case "AWS::IAM::Role":
        return list(resource.properties.Policies)
          .filter(isJsonObject)
          .map((inline) => ({
            logicalId: `${resource.logicalId}/${typeof inline.PolicyName === "string" ? inline.PolicyName : "inline"}`,
            roles: [resource.logicalId],
            passed: [],
            groupsAndUsers: [],
            namesOutsideTemplate: false,
            document: inline.PolicyDocument,
            inline: true as const,
          }));
      default:
        return [];
    }
  });
}

export interface IamResult extends InferResult {
  /** Event-source relations, source → receiver, whose evidence is the grants their pollers use. */
  readonly triggers: readonly Edge[];
  readonly cdkPipelines: readonly (readonly [pipeline: ConstructPath, warning: string])[];
  readonly unspecificWarnings: readonly string[];
  /** Warnings on ARNs of the bootstrap stack's asset bucket and repository, from `isBootstrapAsset`. */
  readonly bootstrapWarnings: readonly string[];
}

/** The roles and policies of a template that a library construct creates, from `libraryIam`. */
export interface LibraryIam {
  /** Roles whose construct a library construct (a jsii class such as `lambda.Function`) creates as its child. */
  readonly roles: ReadonlySet<string>;
  /**
   * User roles that a library construct's resource names in a role property (an AgentCore
   * runtime's `RoleArn`): the construct adds its statements to their `DefaultPolicy`.
   */
  readonly passed: ReadonlySet<string>;
  /**
   * Policies whose construct is the child of such a role (its `DefaultPolicy`) or of a library
   * construct.
   */
  readonly policies: ReadonlySet<string>;
}

/** The logical ids that a resource's role properties (`*Role`, `*RoleArn`, `NESTED_ROLE_PROPERTIES`) refer to. */
export function roleReferences({ type, properties }: CfnResource): string[] {
  return [
    ...Object.entries(properties)
      .filter(([key]) => PRINCIPAL_PROPERTY.test(key))
      .flatMap(([, value]) => referencedIds(value)),
    ...referencedIds(NESTED_ROLE_PROPERTIES[type]?.(properties)),
  ];
}

/**
 * The elements that act with each role of the template: those of the resources that name it in a
 * `*Role`/`*RoleArn` property, else the role's own element.
 */
export function principalsOfRoles(
  template: Template,
  absorbedBy: ReadonlyMap<string, ConstructPath>,
): (role: string) => ConstructPath[] {
  const ids = new Set(template.resources.map((resource) => resource.logicalId));
  const usersByRole = new Map<string, string[]>();
  for (const resource of template.resources) {
    const { logicalId } = resource;
    for (const role of new Set(roleReferences(resource).filter((id) => ids.has(id)))) {
      const users = usersByRole.get(role) ?? [];
      users.push(logicalId);
      usersByRole.set(role, users);
    }
  }
  return (role) => {
    const users = (usersByRole.get(role) ?? [])
      .map((user) => absorbedBy.get(user))
      .filter((element) => element !== undefined);
    const own = absorbedBy.get(role);
    return users.length > 0 ? users : own === undefined ? [] : [own];
  };
}

function newGrant(from: ConstructPath, to: ConstructPath): Grant {
  return { from, to, actionsByPolicy: new Map(), nameEvidence: new Set(), byRef: false };
}

// IAM action names ignore case: list each once, as its first spelling in code-point order.
function listed(actions: ReadonlySet<string>): string {
  const byName = new Map<string, string>();
  for (const action of [...actions].sort())
    if (!byName.has(action.toLowerCase())) byName.set(action.toLowerCase(), action);
  return [...byName.values()].join(", ");
}

export function inferIam(
  template: Template,
  absorbedBy: ReadonlyMap<string, ConstructPath>,
  hidden: ReadonlySet<string> = new Set(),
  pipelineByDefaultPolicy: ReadonlyMap<string, ConstructPath | undefined> = new Map(),
  libraryIam: LibraryIam = { roles: new Set(), passed: new Set(), policies: new Set() },
  named: NameLookup = () => undefined,
  actors: ReadonlyMap<string, readonly ConstructPath[]> = new Map(),
): IamResult {
  const ids = new Set(template.resources.map((resource) => resource.logicalId));
  const resolve = (value: Json | undefined) =>
    [...new Set(referencedIds(value))].filter((id) => ids.has(id));
  // A pipeline's artifact store inside the pipeline's own element: actions that read and write it
  // would draw arrows into the pipeline that runs them, against its `uses` of each action.
  const artifactStores = new Set(
    template.resources
      .filter(({ type }) => type === "AWS::CodePipeline::Pipeline")
      .flatMap(({ logicalId, properties }) =>
        [properties.ArtifactStore, properties.ArtifactStores]
          .flatMap(referencedIds)
          .filter((id) => absorbedBy.get(id) === absorbedBy.get(logicalId)),
      ),
  );
  const warnings: string[] = [];
  const cdkPipelines: (readonly [pipeline: ConstructPath, warning: string])[] = [];
  const unspecificWarnings: string[] = [];
  const bootstrapWarnings: string[] = [];
  const grants = new Map<string, Grant>();

  const referredToOutsidePolicies = new Set([
    ...template.resources
      .filter(({ type }) => !POLICY_TYPES.includes(type))
      .flatMap(({ logicalId, properties }) =>
        referencedIds(properties).filter((id) => id !== logicalId),
      ),
    ...template.outputs.flatMap(([, value]) => referencedIds(value)),
  ]);
  const principalsOf = principalsOfRoles(template, absorbedBy);

  const polls = template.resources.flatMap(({ type, properties }) => {
    const poller = POLLERS[type];
    if (poller === undefined) return [];
    const receivers = referencedIds(properties[poller.receiver]).map((id) => absorbedBy.get(id));
    return [
      {
        sources: new Set(referencedIds(properties[poller.source])),
        receivers: new Set(receivers),
        actions: new Set(poller.actions.map((action) => action.toLowerCase())),
      },
    ];
  });
  const triggers = new Map<string, Grant>();
  const add = (grant: Grant, policy: string, actions: readonly string[]) => {
    const set = grant.actionsByPolicy.get(policy) ?? new Set<string>();
    for (const action of actions) set.add(action);
    grant.actionsByPolicy.set(policy, set);
  };

  const heldOnlyOutsideTheDiagram = (policy: PolicySource) =>
    !policy.namesOutsideTemplate &&
    policy.roles.length + policy.groupsAndUsers.length > 0 &&
    !policy.roles.some((role) => referredToOutsidePolicies.has(role));

  for (const policy of policySources(template, resolve)) {
    const pipeline =
      policy.roles.length === 1 ? pipelineByDefaultPolicy.get(policy.logicalId) : undefined;
    // A library construct writes no inline policy of a role it is passed.
    const fromLibrary =
      policy.roles.length > 0 &&
      (policy.inline === true
        ? policy.roles.every((role) => libraryIam.roles.has(role))
        : libraryIam.policies.has(policy.logicalId) &&
          policy.roles.every((role) => libraryIam.roles.has(role) || libraryIam.passed.has(role)));
    const warn = (warning: string, sumUpOn: SumUpOnRoles = "none") => {
      if (pipeline !== undefined) cdkPipelines.push([pipeline, warning]);
      else if (sumUpOn === "bootstrap") bootstrapWarnings.push(warning);
      else if (sumUpOn === "any" || (sumUpOn === "library" && fromLibrary))
        unspecificWarnings.push(warning);
      else warnings.push(warning);
    };
    const principals = [
      ...new Set([
        ...policy.roles.flatMap(principalsOf),
        ...policy.passed.flatMap((id) => actors.get(id) ?? []),
      ]),
    ];
    if (principals.length === 0) {
      if (!heldOnlyOutsideTheDiagram(policy))
        warn(
          `IAM policy ${policy.logicalId}: no element in this stack uses its roles; no relation inferred.`,
        );
      continue;
    }
    const document = policy.document;
    const statements = list(isJsonObject(document) ? document.Statement : undefined);
    for (const statement of statements.filter(isJsonObject)) {
      if (statement.Effect !== "Allow") continue;
      if (statement.NotAction !== undefined || statement.NotResource !== undefined) {
        warn(`IAM policy ${policy.logicalId}: NotAction/NotResource statements are not inferred.`);
        continue;
      }
      const actions = list(statement.Action).filter((action) => typeof action === "string");
      if (actions.length === 0) continue;
      for (const resource of list(statement.Resource)) {
        if (resource === "*") {
          warn(
            `IAM policy ${policy.logicalId}: Resource "*" for ${actions.join(", ")}; no relation inferred. ` +
              NAME_THE_RESOURCE,
            actions.every(hasNoResourceTypes) ? "any" : "none",
          );
          continue;
        }
        // Roles are this stack's own; a target may also be an element another stack exports.
        const targets = [...new Set(referencedIds(resource))].filter(
          (id) => ids.has(id) || absorbedBy.has(id),
        );
        const byName = targets.length === 0 ? named(resource) : undefined;
        if (targets.length === 0 && byName === undefined) {
          const ids = referencedIds(resource);
          if (ids.length > 0 && ids.every((id) => hidden.has(id))) continue;
          warn(
            `IAM policy ${policy.logicalId}: resource ${JSON.stringify(resource)} is not in this stack; no relation inferred. ` +
              BUILD_THE_ARN,
            isBootstrapAsset(resource) ? "bootstrap" : isWildcardArn(resource) ? "library" : "none",
          );
          continue;
        }
        if (
          byName !== undefined &&
          !(byName.template === template && artifactStores.has(byName.logicalId))
        )
          for (const from of principals.filter((principal) => principal !== byName.element)) {
            const key = JSON.stringify([from, byName.element]);
            const grant = grants.get(key) ?? newGrant(from, byName.element);
            add(grant, policy.logicalId, actions);
            grant.nameEvidence.add(byName.evidence);
            grants.set(key, grant);
          }
        for (const id of targets.filter((id) => !artifactStores.has(id))) {
          const to = absorbedBy.get(id);
          if (to === undefined) continue;
          for (const from of principals.filter((principal) => principal !== to)) {
            const fed = polls.filter((poll) => poll.sources.has(id) && poll.receivers.has(from));
            const polled = actions.filter((action) =>
              fed.some((poll) => poll.actions.has(action.toLowerCase())),
            );
            const rest = actions.filter((action) => !polled.includes(action));
            if (polled.length > 0) {
              const key = JSON.stringify([to, from]);
              const trigger = triggers.get(key) ?? newGrant(to, from);
              add(trigger, policy.logicalId, polled);
              triggers.set(key, trigger);
            }
            if (rest.length === 0) continue;
            const key = JSON.stringify([from, to]);
            const grant = grants.get(key) ?? newGrant(from, to);
            add(grant, policy.logicalId, rest);
            grant.byRef = true;
            grants.set(key, grant);
          }
        }
      }
    }
  }

  const edges = [...grants.values()].map(
    ({ from, to, actionsByPolicy, nameEvidence, byRef }): Edge => {
      const policies = [...actionsByPolicy].sort(byKey);
      return {
        from,
        to,
        kind: kindFor(policies.flatMap(([, actions]) => [...actions])),
        via: "iam",
        confidence: byRef ? "high" : "medium",
        evidence: [
          ...policies.map(([id, actions]) => `${id}: ${listed(actions)}`),
          ...[...nameEvidence].sort(),
        ],
      };
    },
  );
  edges.sort((a, b) => compare(a.from, b.from) || compare(a.to, b.to));
  // Each joins the event source relation of its mapping, which sorts the evidence.
  const triggerEdges = [...triggers.values()].map(({ from, to, actionsByPolicy }): Edge => ({
    from,
    to,
    kind: "trigger",
    via: "event-source",
    confidence: "high",
    evidence: [...actionsByPolicy].map(([id, actions]) => `${id}: ${listed(actions)}`),
  }));
  return {
    edges,
    triggers: triggerEdges,
    warnings,
    cdkPipelines,
    unspecificWarnings,
    bootstrapWarnings,
  };
}
