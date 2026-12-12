import type { Template } from "./assembly.js";
import { isJsonObject } from "./ir.js";
import type { ConstructPath, Edge, EdgeKind, Json } from "./ir.js";
import { matches } from "./registry.js";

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

interface Grant {
  readonly from: ConstructPath;
  readonly to: ConstructPath;
  readonly actionsByPolicy: Map<string, Set<string>>;
}

export const PRINCIPAL_PROPERTY = /Role(Arn)?$/;

export function classify(action: string): readonly ActionClass[] {
  const name = action.slice(action.indexOf(":") + 1).toLowerCase();
  if (name === "*") return ["read", "write"];
  return ACTION_RULES.find(([pattern]) => matches(pattern, name))?.[1] ?? [];
}

export function kindFor(actions: Iterable<string>): EdgeKind {
  const classes = new Set([...actions].flatMap(classify));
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

/**
 * Reference to an export by name: `{"Fn::ImportValue": name}`, or a `crossRegionReferences` reader
 * attribute named by its SSM parameter path. The `:` keeps it apart from every logical id.
 */
export function importKey(name: string): string {
  return `Fn::ImportValue:${name}`;
}

/** The SSM parameter path prefix of every `crossRegionReferences` export, and so of every reader attribute. */
const CROSS_REGION_EXPORT_PREFIX = "/cdk/exports/";

/** Reference to `{"Fn::GetAtt": [logicalId, "Outputs.<output>"]}` of a nested stack. */
export function outputKey(logicalId: string, output: string): string {
  return `${logicalId}.Outputs.${output}`;
}

/**
 * The logical id of `Fn::GetAtt`, and the `outputKey` too for an `Outputs.<output>` attribute. A
 * cross-region reader attribute is its SSM parameter path, read as the `importKey` of that path.
 */
function getAttIds(logicalId: string, attribute: Json | undefined): string[] {
  if (typeof attribute !== "string") return [logicalId];
  if (attribute.startsWith(CROSS_REGION_EXPORT_PREFIX)) return [importKey(attribute)];
  return attribute.startsWith("Outputs.") ? [logicalId, `${logicalId}.${attribute}`] : [logicalId];
}

/**
 * Logical ids named by `Ref`, `Fn::GetAtt` and `${...}` in `Fn::Sub`, the `importKey` of each
 * literal `Fn::ImportValue` and each cross-region reader attribute, and the `outputKey` of each
 * `Fn::GetAtt` of a stack output, anywhere inside a value.
 */
export function referencedIds(value: Json | undefined): string[] {
  if (Array.isArray(value)) return value.flatMap(referencedIds);
  if (!isJsonObject(value)) return [];
  return Object.entries(value).flatMap(([key, inner]): string[] => {
    if (key === "Ref" && typeof inner === "string") return [inner];
    if (key === "Fn::ImportValue" && typeof inner === "string") return [importKey(inner)];
    if (key === "Fn::GetAtt") {
      if (typeof inner === "string") {
        const dot = inner.indexOf(".");
        return dot === -1 ? [inner] : getAttIds(inner.slice(0, dot), inner.slice(dot + 1));
      }
      if (Array.isArray(inner) && typeof inner[0] === "string")
        return getAttIds(inner[0], inner[1]);
    }
    if (key === "Fn::Sub") {
      const [text, variables] = Array.isArray(inner) ? inner : [inner];
      const local = new Set(isJsonObject(variables) ? Object.keys(variables) : []);
      const names = typeof text === "string" ? [...text.matchAll(/\$\{([^!}][^}.]*)/g)] : [];
      return [
        ...names.map((match) => match[1] as string).filter((name) => !local.has(name)),
        ...referencedIds(variables),
      ];
    }
    return referencedIds(inner);
  });
}

interface PolicySource {
  readonly logicalId: string;
  readonly roles: readonly string[];
  readonly document: Json | undefined;
}

function policySources(
  template: Template,
  resolve: (value: Json | undefined) => string[],
): PolicySource[] {
  const rolesByManagedPolicy = new Map<string, string[]>();
  for (const role of template.resources.filter(({ type }) => type === "AWS::IAM::Role"))
    for (const policy of resolve(role.properties.ManagedPolicyArns)) {
      const list = rolesByManagedPolicy.get(policy) ?? [];
      list.push(role.logicalId);
      rolesByManagedPolicy.set(policy, list);
    }
  return template.resources.flatMap((resource): PolicySource[] => {
    switch (resource.type) {
      case "AWS::IAM::Policy":
        return [
          {
            logicalId: resource.logicalId,
            roles: resolve(resource.properties.Roles),
            document: resource.properties.PolicyDocument,
          },
        ];
      case "AWS::IAM::ManagedPolicy":
        return [
          {
            logicalId: resource.logicalId,
            roles: [
              ...new Set([
                ...resolve(resource.properties.Roles),
                ...(rolesByManagedPolicy.get(resource.logicalId) ?? []),
              ]),
            ],
            document: resource.properties.PolicyDocument,
          },
        ];
      case "AWS::IAM::Role":
        return list(resource.properties.Policies)
          .filter(isJsonObject)
          .map((inline) => ({
            logicalId: `${resource.logicalId}/${typeof inline.PolicyName === "string" ? inline.PolicyName : "inline"}`,
            roles: [resource.logicalId],
            document: inline.PolicyDocument,
          }));
      default:
        return [];
    }
  });
}

export interface InferResult {
  readonly edges: readonly Edge[];
  readonly warnings: readonly string[];
}

export interface IamResult extends InferResult {
  /** Event-source relations, source → receiver, whose evidence is the grants their pollers use. */
  readonly triggers: readonly Edge[];
  readonly cdkPipelines: readonly (readonly [pipeline: ConstructPath, warning: string])[];
}

export function inferIam(
  template: Template,
  absorbedBy: ReadonlyMap<string, ConstructPath>,
  hidden: ReadonlySet<string> = new Set(),
  pipelineByDefaultPolicy: ReadonlyMap<string, ConstructPath | undefined> = new Map(),
): IamResult {
  const ids = new Set(template.resources.map((resource) => resource.logicalId));
  const resolve = (value: Json | undefined) =>
    [...new Set(referencedIds(value))].filter((id) => ids.has(id));
  const warnings: string[] = [];
  const cdkPipelines: (readonly [pipeline: ConstructPath, warning: string])[] = [];
  const grants = new Map<string, Grant>();

  const usersByRole = new Map<string, string[]>();
  for (const { logicalId, properties } of template.resources) {
    const roles = Object.entries(properties)
      .filter(([key]) => PRINCIPAL_PROPERTY.test(key))
      .flatMap(([, value]) => resolve(value));
    for (const role of new Set(roles)) {
      const users = usersByRole.get(role) ?? [];
      users.push(logicalId);
      usersByRole.set(role, users);
    }
  }
  const principalsOf = (role: string): ConstructPath[] => {
    const users = (usersByRole.get(role) ?? [])
      .map((user) => absorbedBy.get(user))
      .filter((element) => element !== undefined);
    const own = absorbedBy.get(role);
    return users.length > 0 ? users : own === undefined ? [] : [own];
  };

  const polls = template.resources.flatMap(({ logicalId, type, properties }) => {
    const poller = POLLERS[type];
    if (poller === undefined) return [];
    const receivers = referencedIds(properties[poller.receiver])
      .map((id) => absorbedBy.get(id))
      .filter((element) => element !== undefined);
    return [
      {
        evidence: `${logicalId}: ${type}`,
        sources: new Set(referencedIds(properties[poller.source])),
        receivers: new Set(receivers),
        actions: new Set(poller.actions.map((action) => action.toLowerCase())),
      },
    ];
  });
  const triggers = new Map<string, Grant & { readonly mappings: Set<string> }>();
  const add = (grant: Grant, policy: string, actions: readonly string[]) => {
    const set = grant.actionsByPolicy.get(policy) ?? new Set<string>();
    for (const action of actions) set.add(action);
    grant.actionsByPolicy.set(policy, set);
  };

  for (const policy of policySources(template, resolve)) {
    const pipeline =
      policy.roles.length === 1 ? pipelineByDefaultPolicy.get(policy.logicalId) : undefined;
    const warn = (warning: string) =>
      pipeline === undefined ? warnings.push(warning) : cdkPipelines.push([pipeline, warning]);
    const principals = [...new Set(policy.roles.flatMap(principalsOf))];
    if (principals.length === 0) {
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
            `IAM policy ${policy.logicalId}: Resource "*" for ${actions.join(", ")}; no relation inferred.`,
          );
          continue;
        }
        // Roles are this stack's own; a target may also be an element another stack exports.
        const targets = [...new Set(referencedIds(resource))].filter(
          (id) => ids.has(id) || absorbedBy.has(id),
        );
        if (targets.length === 0) {
          const ids = referencedIds(resource);
          if (ids.length > 0 && ids.every((id) => hidden.has(id))) continue;
          warn(
            `IAM policy ${policy.logicalId}: resource ${JSON.stringify(resource)} is not in this stack; no relation inferred.`,
          );
          continue;
        }
        for (const id of targets) {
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
              const trigger = triggers.get(key) ?? {
                from: to,
                to: from,
                actionsByPolicy: new Map(),
                mappings: new Set<string>(),
              };
              for (const poll of fed) trigger.mappings.add(poll.evidence);
              add(trigger, policy.logicalId, polled);
              triggers.set(key, trigger);
            }
            if (rest.length === 0) continue;
            const key = JSON.stringify([from, to]);
            const grant = grants.get(key) ?? { from, to, actionsByPolicy: new Map() };
            add(grant, policy.logicalId, rest);
            grants.set(key, grant);
          }
        }
      }
    }
  }

  const evidenceOf = ({ actionsByPolicy }: Grant) =>
    [...actionsByPolicy]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([id, actions]) => `${id}: ${[...actions].sort().join(", ")}`);
  const byEnds = (a: Edge, b: Edge) =>
    a.from < b.from || (a.from === b.from && a.to < b.to) ? -1 : 1;
  const edges = [...grants.values()].map((grant): Edge => ({
    from: grant.from,
    to: grant.to,
    kind: kindFor([...grant.actionsByPolicy.values()].flatMap((actions) => [...actions])),
    via: "iam",
    confidence: "high",
    evidence: evidenceOf(grant),
  }));
  edges.sort(byEnds);
  const triggerEdges = [...triggers.values()].map((trigger): Edge => ({
    from: trigger.from,
    to: trigger.to,
    kind: "trigger",
    via: "event-source",
    confidence: "high",
    evidence: [...[...trigger.mappings].sort(), ...evidenceOf(trigger)],
  }));
  triggerEdges.sort(byEnds);
  return { edges, triggers: triggerEdges, warnings, cdkPipelines };
}
