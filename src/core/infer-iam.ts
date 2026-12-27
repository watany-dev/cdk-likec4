import type { CfnResource, Template } from "./assembly.js";
import { arnReferences } from "./arn-formats.js";
import { dig, possibleValues, referencedIds } from "./cfn-values.js";
import { byKey, compare } from "./compare.js";
import { isJsonObject } from "./ir.js";
import type { ConstructPath, Edge, EdgeKind, InferResult, Json, JsonObject } from "./ir.js";
import { must } from "./must.js";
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

interface PolicySource {
  readonly logicalId: string;
  readonly roles: readonly ConstructPath[];
  readonly attachedToGroupOrUser: boolean;
  /** Whether it names a holder that no template of its stack declares. */
  readonly namesOutsideStack: boolean;
  readonly document: Json | undefined;
  /** Whether it is an inline policy of its one role. */
  readonly inline?: true;
}

export const POLICY_TYPES: readonly string[] = ["AWS::IAM::Policy", "AWS::IAM::ManagedPolicy"];

/** One template, with its references resolved twice. */
export interface IamTemplate {
  readonly template: Template;
  /** Whether it is a nested stack's, whose `Outputs` only its parent reads. */
  readonly nested: boolean;
  /** Reference → full construct path of the element that holds the resource it names. */
  readonly refs: ReadonlyMap<string, ConstructPath>;
  /** Reference → full construct path of the resource it names. */
  readonly resources: ReadonlyMap<string, ConstructPath>;
}

const ROLE = "AWS::IAM::Role";

/** What the policies of one stack depend on in any of its templates, by full construct path. */
export interface StackIam {
  readonly typeOf: ReadonlyMap<ConstructPath, string>;
  /**
   * The elements that act with a role: those of the resources that name it in a `*Role`/`*RoleArn`
   * property, else the role's own element.
   */
  readonly principalsOf: (role: ConstructPath) => readonly ConstructPath[];
  /** The roles, groups and users that name a managed policy in `ManagedPolicyArns`. */
  readonly holdersOf: (policy: ConstructPath) => readonly ConstructPath[];
  /** Resources that a resource other than a policy, or an output of the stack, names. */
  readonly referredToOutsidePolicies: ReadonlySet<ConstructPath>;
}

function groupBy<K, V>(entries: readonly (readonly [K, V])[]): ReadonlyMap<K, readonly V[]> {
  const groups = new Map<K, V[]>();
  for (const [key, value] of entries) {
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [value]);
    else group.push(value);
  }
  return groups;
}

export function stackIam(templates: readonly IamTemplate[]): StackIam {
  const declared = templates.flatMap(({ template, refs, resources }) => {
    const nestedStacks = new Set(template.nestedStacks.map(([logicalId]) => logicalId));
    const named = (value: Json | undefined) =>
      new Set(referencedIds(value).flatMap((id) => resources.get(id) ?? []));
    // A nested stack's `Parameters` only pass references on to the resources that use them.
    return template.resources
      .filter(({ logicalId }) => !nestedStacks.has(logicalId))
      .map((resource) => ({
        resource,
        path: must(resources.get(resource.logicalId)),
        element: refs.get(resource.logicalId),
        named,
      }));
  });
  const elementOf = new Map(declared.map(({ path, element }) => [path, element]));
  const users = groupBy(
    declared.flatMap(({ resource, element, named }) =>
      element === undefined
        ? []
        : [...named(roleValues(resource))].map((role) => [role, element] as const),
    ),
  );
  const holders = groupBy(
    declared.flatMap(({ resource, path, named }) =>
      [...named(resource.properties.ManagedPolicyArns)].map((policy) => [policy, path] as const),
    ),
  );
  return {
    typeOf: new Map(declared.map(({ path, resource }) => [path, resource.type])),
    principalsOf: (role) => {
      const own = elementOf.get(role);
      return users.get(role) ?? (own === undefined ? [] : [own]);
    },
    holdersOf: (policy) => holders.get(policy) ?? [],
    referredToOutsidePolicies: new Set([
      ...declared
        .filter(({ resource }) => !POLICY_TYPES.includes(resource.type))
        .flatMap(({ resource, path, named }) =>
          [...named(resource.properties)].filter((each) => each !== path),
        ),
      ...templates
        .filter(({ nested }) => !nested)
        .flatMap(({ template, resources }) =>
          referencedIds(template.outputs.map(([, value]) => value)).flatMap(
            (id) => resources.get(id) ?? [],
          ),
        ),
    ]),
  };
}

/** What a grant must not draw as an arrow of its own, in any stack of the assembly. */
export interface AppIam {
  /**
   * Artifact stores inside their pipeline's own element: actions that read and write one would draw
   * arrows into the pipeline that runs them, against its `uses` of each action.
   */
  readonly artifactStores: ReadonlySet<ConstructPath>;
  /** Event source mappings, each with the resource it polls and the elements that receive. */
  readonly polls: readonly {
    readonly source: ConstructPath;
    readonly receivers: ReadonlySet<ConstructPath>;
    /** Lower-case IAM action names. */
    readonly actions: ReadonlySet<string>;
  }[];
}

export function appIam(templates: readonly IamTemplate[]): AppIam {
  const fromResources = <T>(
    read: (resource: CfnResource, template: IamTemplate) => readonly T[],
  ): T[] =>
    templates.flatMap((each) =>
      each.template.resources.flatMap((resource) => read(resource, each)),
    );
  return {
    artifactStores: new Set(
      fromResources(({ type, logicalId, properties }, { refs, resources }) =>
        type === "AWS::CodePipeline::Pipeline"
          ? referencedIds([properties.ArtifactStore ?? null, properties.ArtifactStores ?? null])
              .filter((id) => refs.get(id) === refs.get(logicalId))
              .flatMap((id) => resources.get(id) ?? [])
          : [],
      ),
    ),
    polls: fromResources(({ type, properties }, { refs, resources }) => {
      const poller = POLLERS[type];
      if (poller === undefined) return [];
      const receivers = new Set(
        referencedIds(properties[poller.receiver]).flatMap((id) => refs.get(id) ?? []),
      );
      const actions = new Set(poller.actions.map((action) => action.toLowerCase()));
      return referencedIds(properties[poller.source])
        .flatMap((id) => resources.get(id) ?? [])
        .map((source) => ({ source, receivers, actions }));
    }),
  };
}

function policySources(
  { template, resources }: IamTemplate,
  { typeOf, holdersOf }: StackIam,
): PolicySource[] {
  const inStack = (value: Json | undefined) =>
    referencedIds(value)
      .flatMap((id) => resources.get(id) ?? [])
      .filter((path) => typeOf.has(path));
  return template.resources.flatMap((resource): PolicySource[] => {
    const { logicalId, type, properties } = resource;
    if (POLICY_TYPES.includes(type)) {
      const named = [properties.Roles, properties.Groups, properties.Users].flatMap(possibleValues);
      const holders = [
        ...new Set([...inStack(named), ...holdersOf(must(resources.get(logicalId)))]),
      ];
      return [
        {
          logicalId,
          roles: holders.filter((path) => typeOf.get(path) === ROLE),
          attachedToGroupOrUser: holders.some((path) => typeOf.get(path) !== ROLE),
          namesOutsideStack: named.some((value) => inStack(value).length === 0),
          document: properties.PolicyDocument,
        },
      ];
    }
    if (type !== ROLE) return [];
    return possibleValues(properties.Policies)
      .filter(isJsonObject)
      .map((inline) => ({
        logicalId: `${logicalId}/${typeof inline.PolicyName === "string" ? inline.PolicyName : "inline"}`,
        roles: [must(resources.get(logicalId))],
        attachedToGroupOrUser: false,
        namesOutsideStack: false,
        document: inline.PolicyDocument,
        inline: true as const,
      }));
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
  /** Construct paths of roles whose construct a library construct (a jsii class such as `lambda.Function`) creates as its child. */
  readonly roles: ReadonlySet<ConstructPath>;
  /**
   * Construct paths of user roles that a library construct's resource names in a role property (an AgentCore
   * runtime's `RoleArn`): the construct adds its statements to their `DefaultPolicy`.
   */
  readonly passed: ReadonlySet<ConstructPath>;
  /**
   * Logical ids of policies whose construct is the child of such a role (its `DefaultPolicy`) or of a library
   * construct.
   */
  readonly policies: ReadonlySet<string>;
}

/** The values of a resource's role properties (`*Role`, `*RoleArn`, `NESTED_ROLE_PROPERTIES`). */
const roleValues = ({ type, properties }: CfnResource): Json[] => [
  ...Object.entries(properties)
    .filter(([key]) => PRINCIPAL_PROPERTY.test(key))
    .map(([, value]) => value),
  NESTED_ROLE_PROPERTIES[type]?.(properties) ?? null,
];

/** The logical ids that a resource's role properties refer to. */
export const roleReferences = (resource: CfnResource): string[] =>
  referencedIds(roleValues(resource));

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

/** A template with what the policies in it need to know about the rest of the assembly. */
export interface PolicyTemplate extends IamTemplate {
  readonly hidden: ReadonlySet<string>;
  /** The CDK Pipelines construct whose role each `DefaultPolicy` belongs to, by logical id. */
  readonly pipelinePolicies: ReadonlyMap<string, ConstructPath | undefined>;
  readonly library: LibraryIam;
  readonly named: NameLookup;
  readonly stack: StackIam;
  readonly app: AppIam;
}

export function inferIam(input: PolicyTemplate): IamResult {
  const { refs, resources, hidden, pipelinePolicies, library, named } = input;
  const { typeOf, principalsOf, referredToOutsidePolicies } = input.stack;
  const { artifactStores, polls } = input.app;
  // The policies of a stack are quiet on its own resources that no element holds.
  const known = (id: string) => {
    const path = resources.get(id);
    return refs.has(id) || (path !== undefined && typeOf.has(path));
  };
  const warnings: string[] = [];
  const cdkPipelines: (readonly [pipeline: ConstructPath, warning: string])[] = [];
  const unspecificWarnings: string[] = [];
  const bootstrapWarnings: string[] = [];
  const grants = new Map<string, Grant>();

  const triggers = new Map<string, Grant>();
  const add = (grant: Grant, policy: string, actions: readonly string[]) => {
    const set = grant.actionsByPolicy.get(policy) ?? new Set<string>();
    for (const action of actions) set.add(action);
    grant.actionsByPolicy.set(policy, set);
  };

  const heldOnlyOutsideTheDiagram = (policy: PolicySource) =>
    !policy.namesOutsideStack &&
    (policy.roles.length > 0 || policy.attachedToGroupOrUser) &&
    !policy.roles.some((role) => referredToOutsidePolicies.has(role));

  for (const policy of policySources(input, input.stack)) {
    const pipeline = policy.roles.length === 1 ? pipelinePolicies.get(policy.logicalId) : undefined;
    // A library construct writes no inline policy of a role it is passed.
    const fromLibrary =
      policy.roles.length > 0 &&
      (policy.inline === true
        ? policy.roles.every((role) => library.roles.has(role))
        : library.policies.has(policy.logicalId) &&
          policy.roles.every((role) => library.roles.has(role) || library.passed.has(role)));
    const warn = (warning: string, sumUpOn: SumUpOnRoles = "none") => {
      if (pipeline !== undefined) cdkPipelines.push([pipeline, warning]);
      else if (sumUpOn === "bootstrap") bootstrapWarnings.push(warning);
      else if (sumUpOn === "any" || (sumUpOn === "library" && fromLibrary))
        unspecificWarnings.push(warning);
      else warnings.push(warning);
    };
    const principals = [...new Set(policy.roles.flatMap(principalsOf))];
    if (principals.length === 0) {
      if (!heldOnlyOutsideTheDiagram(policy))
        warn(
          `IAM policy ${policy.logicalId}: no element in this stack uses its roles; no relation inferred.`,
        );
      continue;
    }
    for (const statement of dig(policy.document, ["Statement"]).filter(isJsonObject)) {
      if (statement.Effect !== "Allow") continue;
      if (statement.NotAction !== undefined || statement.NotResource !== undefined) {
        warn(`IAM policy ${policy.logicalId}: NotAction/NotResource statements are not inferred.`);
        continue;
      }
      const actions = possibleValues(statement.Action).filter(
        (action) => typeof action === "string",
      );
      if (actions.length === 0) continue;
      for (const resource of possibleValues(statement.Resource)) {
        if (resource === "*") {
          warn(
            `IAM policy ${policy.logicalId}: Resource "*" for ${actions.join(", ")}; no relation inferred. ` +
              NAME_THE_RESOURCE,
            actions.every(hasNoResourceTypes) ? "any" : "none",
          );
          continue;
        }
        const { targets, qualifiers } = arnReferences(resource);
        const inApp = [...new Set(targets)].filter(known);
        const byName = inApp.length === 0 ? named(resource) : undefined;
        if (inApp.length === 0 && byName === undefined) {
          // Nor does an ARN made from the principal's own name, such as its log group's, warn.
          const isOwn = (id: string) => principals.some((principal) => principal === refs.get(id));
          const all = [...targets, ...qualifiers];
          if (all.length > 0 && all.every((id) => hidden.has(id) || isOwn(id))) continue;
          warn(
            `IAM policy ${policy.logicalId}: resource ${JSON.stringify(resource)} is not in this stack; no relation inferred. ` +
              BUILD_THE_ARN,
            isBootstrapAsset(resource) ? "bootstrap" : isWildcardArn(resource) ? "library" : "none",
          );
          continue;
        }
        if (byName !== undefined && !artifactStores.has(byName.resource))
          for (const from of principals.filter((principal) => principal !== byName.element)) {
            const key = JSON.stringify([from, byName.element]);
            const grant = grants.get(key) ?? newGrant(from, byName.element);
            add(grant, policy.logicalId, actions);
            grant.nameEvidence.add(byName.evidence);
            grants.set(key, grant);
          }
        for (const id of inApp) {
          const to = refs.get(id);
          const target = resources.get(id);
          if (to === undefined || (target !== undefined && artifactStores.has(target))) continue;
          for (const from of principals.filter((principal) => principal !== to)) {
            const fed = polls.filter((poll) => poll.source === target && poll.receivers.has(from));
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
