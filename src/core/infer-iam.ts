/** Inference, P0 subset: relations from `AWS::IAM::Policy` statements (spec §6). */
import type { Template } from "./assembly.js";
import { isJsonObject } from "./ir.js";
import type { ConstructPath, Edge, EdgeKind, Json } from "./ir.js";
import { matches } from "./registry.js";

type ActionClass = "read" | "write" | "publish" | "invoke";

/**
 * Lower-cased action names (the part after `service:`), first match wins. `*` alone means every
 * action, so it counts as read and write. Actions that match no rule are kept as evidence but do
 * not decide the kind; a relation backed only by such actions gets the kind `uses`.
 */
export const ACTION_RULES: readonly (readonly [
  pattern: string,
  classes: readonly ActionClass[],
])[] = [
  ["publish", ["publish"]],
  ["putevents", ["publish"]],
  ["invokefunction", ["invoke"]],
  ["startexecution", ["invoke"]],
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
  ["*", ["read", "write"]],
];

/** Top-level properties through which a resource assumes a role, e.g. Lambda `Role`, ECS `TaskRoleArn`. */
const PRINCIPAL_PROPERTY = /Role(Arn)?$/;

export function classify(action: string): readonly ActionClass[] {
  const name = action.slice(action.indexOf(":") + 1).toLowerCase();
  return (
    ACTION_RULES.find(([pattern]) =>
      pattern === "*" ? name === "*" : matches(pattern, name),
    )?.[1] ?? []
  );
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

/** Logical ids named by `Ref`, `Fn::GetAtt` and `${...}` in `Fn::Sub`, anywhere inside a value. */
export function referencedIds(value: Json | undefined): string[] {
  if (Array.isArray(value)) return value.flatMap(referencedIds);
  if (!isJsonObject(value)) return [];
  return Object.entries(value).flatMap(([key, inner]): string[] => {
    if (key === "Ref" && typeof inner === "string") return [inner];
    if (key === "Fn::GetAtt") {
      if (typeof inner === "string") return [inner.split(".")[0] as string];
      if (Array.isArray(inner) && typeof inner[0] === "string") return [inner[0]];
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

export interface InferResult {
  readonly edges: readonly Edge[];
  readonly warnings: readonly string[];
}

export function inferIam(
  template: Template,
  absorbedBy: ReadonlyMap<string, ConstructPath>,
): InferResult {
  const ids = new Set(template.resources.map((resource) => resource.logicalId));
  const resolve = (value: Json | undefined) =>
    [...new Set(referencedIds(value))].filter((id) => ids.has(id));
  const warnings: string[] = [];
  /** from → to → policy logical id → actions. */
  const found = new Map<ConstructPath, Map<ConstructPath, Map<string, Set<string>>>>();

  const principalsOf = (role: string): ConstructPath[] => {
    const users = template.resources
      .filter((resource) =>
        Object.entries(resource.properties).some(
          ([key, value]) => PRINCIPAL_PROPERTY.test(key) && resolve(value).includes(role),
        ),
      )
      .map((resource) => absorbedBy.get(resource.logicalId))
      .filter((element) => element !== undefined);
    const own = absorbedBy.get(role);
    return users.length > 0 ? users : own === undefined ? [] : [own];
  };

  for (const policy of template.resources.filter(
    (resource) => resource.type === "AWS::IAM::Policy",
  )) {
    const roles = resolve(policy.properties.Roles);
    const principals = [...new Set(roles.flatMap(principalsOf))];
    if (principals.length === 0) {
      warnings.push(
        `IAM policy ${policy.logicalId}: no element in this stack uses its roles; no relation inferred.`,
      );
      continue;
    }
    const document = policy.properties.PolicyDocument;
    const statements = list(isJsonObject(document) ? document.Statement : undefined);
    for (const statement of statements.filter(isJsonObject)) {
      if (statement.Effect !== "Allow") continue;
      if (statement.NotAction !== undefined || statement.NotResource !== undefined) {
        warnings.push(
          `IAM policy ${policy.logicalId}: NotAction/NotResource statements are not inferred.`,
        );
        continue;
      }
      const actions = list(statement.Action).filter((action) => typeof action === "string");
      if (actions.length === 0) continue;
      for (const resource of list(statement.Resource)) {
        if (resource === "*") {
          warnings.push(
            `IAM policy ${policy.logicalId}: Resource "*" for ${actions.join(", ")}; no relation inferred.`,
          );
          continue;
        }
        const targets = resolve(resource);
        if (targets.length === 0) {
          warnings.push(
            `IAM policy ${policy.logicalId}: resource ${JSON.stringify(resource)} is not in this stack; no relation inferred.`,
          );
          continue;
        }
        for (const to of targets
          .map((id) => absorbedBy.get(id))
          .filter((element) => element !== undefined)) {
          for (const from of principals.filter((principal) => principal !== to)) {
            const byTarget = found.get(from) ?? new Map<ConstructPath, Map<string, Set<string>>>();
            const byPolicy = byTarget.get(to) ?? new Map<string, Set<string>>();
            const set = byPolicy.get(policy.logicalId) ?? new Set<string>();
            for (const action of actions) set.add(action);
            byPolicy.set(policy.logicalId, set);
            byTarget.set(to, byPolicy);
            found.set(from, byTarget);
          }
        }
      }
    }
  }

  const edges = [...found].flatMap(([from, byTarget]) =>
    [...byTarget].map(([to, byPolicy]): Edge => {
      const policies = [...byPolicy].sort(([a], [b]) => (a < b ? -1 : 1));
      return {
        from,
        to,
        kind: kindFor(policies.flatMap(([, actions]) => [...actions])),
        via: "iam",
        confidence: "high",
        evidence: policies.map(([id, actions]) => `${id}: ${[...actions].sort().join(", ")}`),
      };
    }),
  );
  edges.sort((a, b) => (a.from < b.from || (a.from === b.from && a.to < b.to) ? -1 : 1));
  return { edges, warnings };
}
