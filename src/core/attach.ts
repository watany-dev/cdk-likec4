import type { StackTemplate, Template } from "./assembly.js";
import type { Element, Folded } from "./fold.js";
import { outputKey, referencedIds } from "./infer-iam.js";
import { isJsonObject } from "./ir.js";
import { constructPath } from "./ir.js";
import type { ConstructPath, Edge, Json } from "./ir.js";
import { attachRuleOf, isAuxiliary, matches } from "./registry.js";
import type { AttachRule } from "./registry.js";

interface Reference {
  readonly from: string;
  readonly key: string;
  readonly to: string;
}

const LEAF_INTRINSICS = new Set(["Ref", "Fn::GetAtt", "Fn::Sub"]);

/** A target that runs an ECS task (EventBridge rule, Scheduler schedule) and the task it runs. */
const RUNS_TASK = "EcsParameters";
const TASK = "TaskDefinitionArn";

/**
 * Each logical id that `value` names, with the nearest property name above it. Other intrinsics
 * (`Fn::Join`, `Fn::If`, ...) keep the name of the property that holds them. Inside `EcsParameters`
 * the other settings belong to the task, so their references come from its one task definition.
 */
function keyedIds(value: Json | undefined, key: string, found: Reference[], from: string): void {
  if (Array.isArray(value)) for (const item of value) keyedIds(item, key, found, from);
  else if (isJsonObject(value))
    for (const [name, inner] of Object.entries(value)) {
      if (LEAF_INTRINSICS.has(name))
        for (const to of referencedIds({ [name]: inner })) found.push({ from, key, to });
      else if (name === RUNS_TASK && isJsonObject(inner)) {
        const [task, ...more] = referencedIds(inner[TASK]);
        const runner = task !== undefined && more.length === 0 ? task : from;
        for (const [setting, part] of Object.entries(inner))
          keyedIds(part, setting, found, setting === TASK ? from : runner);
      } else keyedIds(inner, name.startsWith("Fn::") ? key : name, found, from);
    }
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list === undefined) map.set(key, [value]);
  else list.push(value);
}

const ownsFor = (rule: AttachRule, element: Element) =>
  rule.owners.some((pattern) => matches(pattern, element.primaryType));

export interface TemplatePaths {
  readonly file?: string;
  readonly template: Template;
  /** Construct path of each resource node of the template, by logical id. */
  readonly paths: ReadonlyMap<string, ConstructPath>;
  readonly parent?: StackTemplate["parent"];
}

/** The one path that `value` names through `paths`, if it names exactly one. */
function onlyPath(value: Json, paths: ReadonlyMap<string, ConstructPath>) {
  const named = new Set(referencedIds(value).flatMap((id) => paths.get(id) ?? []));
  return named.size === 1 ? [...named][0] : undefined;
}

/**
 * Each template's paths, plus a nested stack's parameters (by name) and a parent's `outputKey` of
 * a nested stack's output, when the value passed names exactly one path. Chains through several
 * nested stacks resolve by repeating until nothing is added.
 */
function linkedPaths(templates: readonly TemplatePaths[]): Map<string, ConstructPath>[] {
  const linked = templates.map(({ paths }) => new Map(paths));
  const index = new Map(templates.map(({ file }, i) => [file, i]));
  for (let added = true; added;) {
    added = false;
    const add = (paths: Map<string, ConstructPath>, key: string, path?: ConstructPath) => {
      if (path === undefined || paths.has(key)) return;
      paths.set(key, path);
      added = true;
    };
    templates.forEach(({ template, parent }, i) => {
      if (parent === undefined) return;
      const theirs = linked[index.get(parent.file) as number] as Map<string, ConstructPath>;
      const mine = linked[i] as Map<string, ConstructPath>;
      for (const [name, value] of Object.entries(parent.parameters))
        add(mine, name, onlyPath(value, theirs));
      for (const [name, value] of template.outputs)
        add(theirs, outputKey(parent.logicalId, name), onlyPath(value, mine));
    });
  }
  return linked;
}

type EvidenceByUser = Map<ConstructPath, Set<string>>;

export interface Attached {
  readonly folded: Folded;
  readonly uses: readonly Edge[];
}

/**
 * Folds each accessory element into its one owner by `ATTACH_RULES`. Every decision reads the
 * folded elements as they came in, so the result does not depend on resource order. A reference
 * through a nested stack's `Parameters` or `Outputs` counts as the reference it passes on.
 */
export function attach(folded: Folded, templates: readonly TemplatePaths[]): Attached {
  const elementOf = folded.absorbedBy;
  const references: (Reference & { readonly fromType: string; readonly evidence: string })[] = [];
  const linked = linkedPaths(templates);
  for (const [i, { template }] of templates.entries()) {
    const paths = linked[i] as Map<string, ConstructPath>;
    for (const resource of template.resources) {
      const found: Reference[] = [];
      keyedIds(resource.properties, "", found, resource.logicalId);
      for (const { from, key, to } of found) {
        const [fromPath, toPath] = [paths.get(from), paths.get(to)];
        if (fromPath !== undefined && toPath !== undefined)
          references.push({
            from: fromPath,
            key,
            to: toPath,
            fromType: resource.type,
            evidence: `${resource.logicalId}: ${resource.type}`,
          });
      }
    }
  }

  const byPath = new Map(folded.elements.map((element) => [element.path, element]));
  const elementAt = (path: string) =>
    byPath.get(elementOf.get(path as ConstructPath) as ConstructPath);
  type Placed = (typeof references)[number] & {
    readonly user: Element | undefined;
    readonly target: Element | undefined;
  };
  const into = new Map<Element | undefined, Placed[]>();
  const outOf = new Map<Element | undefined, Placed[]>();
  for (const reference of references) {
    const placed = {
      ...reference,
      user: elementAt(reference.from),
      target: elementAt(reference.to),
    };
    push(into, placed.target, placed);
    push(outOf, placed.user, placed);
  }
  const accessories: {
    readonly path: ConstructPath;
    readonly rule: AttachRule;
    /** Whether every user is of an owner type, before any of them folds. */
    readonly owned: boolean;
    readonly users: readonly ConstructPath[];
    readonly evidence: EvidenceByUser;
  }[] = [];
  for (const accessory of folded.elements) {
    const rule = attachRuleOf(accessory.primaryType);
    if (rule === undefined) continue;
    const { foldsOnlyWith } = rule;
    if (
      foldsOnlyWith !== undefined &&
      !accessory.cfnTypes.every((type) => isAuxiliary(type) || foldsOnlyWith.includes(type))
    )
      continue;
    const users = new Set<Element | undefined>();
    const evidence: EvidenceByUser = new Map();
    for (const { key, fromType, user, evidence: source } of into.get(accessory) ?? [])
      if (
        rule.incoming?.includes(key) &&
        (rule.incomingFrom?.some((pattern) => matches(pattern, fromType)) ?? true)
      ) {
        users.add(user);
        if (user !== undefined)
          evidence.set(user.path, (evidence.get(user.path) ?? new Set()).add(source));
      }
    for (const { key, target } of outOf.get(accessory) ?? [])
      if (rule.outgoing?.includes(key) && target !== undefined && ownsFor(rule, target))
        users.add(target);
    users.delete(undefined);
    users.delete(accessory);
    accessories.push({
      path: accessory.path,
      rule,
      owned: [...users].every((user) => ownsFor(rule, user as Element)),
      users: [...users].map((user) => (user as Element).path),
      evidence,
    });
  }

  // Users count at the element they fold into, so decisions repeat until none changes. An
  // accessory whose owner folds away itself waits for the next round and then follows it there;
  // on a cycle it stays.
  let ownerOf = new Map<ConstructPath, ConstructPath>();
  for (let changed = true; changed;) {
    const settled = ownerOf;
    const chosen = new Map<ConstructPath, ConstructPath>();
    for (const { path, owned, users } of accessories) {
      const [owner, ...others] = new Set(users.map((user) => settled.get(user) ?? user));
      if (owned && others.length === 0 && owner !== undefined && owner !== path)
        chosen.set(path, owner);
    }
    ownerOf = new Map([...chosen].filter(([, owner]) => !chosen.has(owner)));
    changed = JSON.stringify([...ownerOf]) !== JSON.stringify([...settled]);
  }

  const absorbedBy = new Map<ConstructPath, ConstructPath>();
  for (const [id, path] of elementOf) absorbedBy.set(id, ownerOf.get(path) ?? path);
  const elements = folded.elements
    .filter((element) => !ownerOf.has(element.path))
    .map((owner): Element => {
      const absorbed = folded.elements.filter(
        (element) => ownerOf.get(element.path) === owner.path,
      );
      const types = [owner, ...absorbed].flatMap((element) => element.cfnTypes);
      return { ...owner, cfnTypes: [...new Set(types)].sort() };
    });
  const full = (path: ConstructPath) => constructPath(`${folded.stackPath}/${path}`);
  const uses = accessories
    .filter(({ path, rule }) => rule.drawUsers === true && !ownerOf.has(path))
    .flatMap(({ path: accessory, evidence: byUser }) => {
      const evidence = new Map<ConstructPath, Set<string>>();
      for (const [user, sources] of byUser) {
        const from = ownerOf.get(user) ?? user;
        if (from !== accessory)
          evidence.set(from, new Set([...(evidence.get(from) ?? []), ...sources]));
      }
      return [...evidence].map(([from, sources]): Edge => ({
        from: full(from),
        to: full(accessory),
        kind: "uses",
        via: "ref",
        confidence: "high",
        evidence: [...sources].sort(),
      }));
    });
  return { folded: { stackPath: folded.stackPath, elements, absorbedBy }, uses };
}
