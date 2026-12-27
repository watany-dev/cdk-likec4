import type { StackTemplate, Template } from "./assembly.js";
import type { Element, Folded } from "./fold.js";
import { outputKey, possibleValues, referencedIds, resolved } from "./cfn-values.js";
import { outsideOutputs, resourceLookup } from "./cross-stack.js";
import type { Located, StagedTemplate } from "./cross-stack.js";
import type { Internals } from "./internals.js";
import { isJsonObject } from "./ir.js";
import { constructPath } from "./ir.js";
import type { ConstructPath, Edge, Json } from "./ir.js";
import { must } from "./must.js";
import { attachRuleOf, isAuxiliary, matches, TRAFFIC_SWAPS } from "./registry.js";
import type { AttachRule } from "./registry.js";

const LEAF_INTRINSICS = new Set(["Ref", "Fn::GetAtt", "Fn::Sub", "Fn::ImportValue"]);

/** A target that runs an ECS task (EventBridge rule, Scheduler schedule) and the task it runs. */
const RUNS_TASK = "EcsParameters";
const TASK = "TaskDefinitionArn";

interface KeyedReference {
  /** The nearest property name above the reference. */
  readonly key: string;
  /** The intrinsic that names the resource. */
  readonly value: Json;
  /** The one task definition that uses the resource, for a setting of the task that a target runs. */
  readonly task?: string | undefined;
}

/**
 * Each reference in `value`. Other intrinsics (`Fn::Join`, `Fn::If`, ...) keep the name of the
 * property that holds them. Inside `EcsParameters` the other settings belong to the task, so their
 * references come from its one task definition.
 */
function keyedReferences(value: Json | undefined, key = "", task?: string): KeyedReference[] {
  if (Array.isArray(value)) return value.flatMap((item) => keyedReferences(item, key, task));
  if (!isJsonObject(value)) return [];
  return Object.entries(value).flatMap(([name, inner]): KeyedReference[] => {
    if (LEAF_INTRINSICS.has(name)) return [{ key, value: { [name]: inner }, task }];
    if (name === RUNS_TASK)
      return possibleValues(inner)
        .filter(isJsonObject)
        .flatMap((settings) => {
          const [only, ...more] = referencedIds(settings[TASK]);
          const runs = more.length === 0 ? only : undefined;
          return Object.entries(settings).flatMap(([setting, part]) =>
            keyedReferences(part, setting, setting === TASK ? undefined : runs),
          );
        });
    return keyedReferences(inner, name.startsWith("Fn::") ? key : name, task);
  });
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
  const named = new Set(resolved(value, paths));
  return named.size === 1 ? [...named][0] : undefined;
}

/**
 * Each template's paths, plus a nested stack's parameters (by name) and a parent's `outputKey` of
 * a nested stack's output, when the value passed names exactly one path. Chains through several
 * nested stacks resolve by repeating until nothing is added. An output of a stack that the assembly
 * has no template of is the path of that stack.
 */
function linkedPaths(templates: readonly TemplatePaths[]): Map<string, ConstructPath>[] {
  const linked = templates.map(({ template, paths }) => {
    const mine = new Map(paths);
    for (const [key, stack] of outsideOutputs(template)) {
      const path = paths.get(stack);
      if (path !== undefined) mine.set(key, path);
    }
    return mine;
  });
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
      const theirs = must(linked[must(index.get(parent.file))]);
      const mine = must(linked[i]);
      for (const [name, value] of Object.entries(parent.parameters))
        add(mine, name, onlyPath(value, theirs));
      for (const [name, value] of template.outputs)
        add(theirs, outputKey(parent.logicalId, name), onlyPath(value, mine));
    });
  }
  return linked;
}

type EvidenceByUser = Map<ConstructPath, Set<string>>;

const resourceKey = (file: string | undefined, logicalId: string) =>
  JSON.stringify([file ?? "", logicalId]);

/**
 * The resources, by `resourceKey`, that a `TRAFFIC_SWAPS` setting or a property a `soleOwner` rule
 * counts names through an import, mostly from another stack. `attach` sees one stack and follows no
 * import, so it would miss that owner and fold the resource into the one it sees.
 */
export function sharedAcrossStacks(
  templates: readonly (StagedTemplate & Pick<StackTemplate, "parent">)[],
): Set<string> {
  const locate = resourceLookup(templates);
  const shared = new Set<string>();
  for (const { file, template } of templates) {
    const imports = (value: Json) => locate(file, value).filter(({ imported }) => imported);
    const share = (located: Located) =>
      shared.add(resourceKey(located.file, located.resource.logicalId));
    for (const { type, properties } of template.resources) {
      for (const value of TRAFFIC_SWAPS[type]?.(properties) ?? []) imports(value).forEach(share);
      for (const { key, value } of keyedReferences(properties))
        for (const located of imports(value)) {
          const rule = attachRuleOf(located.resource.type);
          if (
            rule?.soleOwner === true &&
            rule.incoming?.includes(key) === true &&
            (rule.incomingFrom?.some((pattern) => matches(pattern, type)) ?? true)
          )
            share(located);
        }
    }
  }
  return shared;
}

export interface Attached {
  readonly folded: Folded;
  readonly uses: readonly Edge[];
  readonly foldedInto: ReadonlyMap<ConstructPath, ConstructPath>;
}

/**
 * Folds each accessory element into its one owner by `ATTACH_RULES`. Every decision reads the
 * folded elements as they came in, so the result does not depend on resource order. A reference
 * through a nested stack's `Parameters` or `Outputs` counts as the reference it passes on.
 */
export function attach(
  folded: Folded,
  templates: readonly TemplatePaths[],
  shared: ReadonlySet<string> = new Set(),
  kept: ReadonlySet<ConstructPath> = new Set(),
): Attached {
  const elementOf = folded.absorbedBy;
  const linked = linkedPaths(templates);
  const sharedPaths = new Set(
    templates.flatMap(({ file, template }, i) => {
      const paths = must(linked[i]);
      return template.resources.flatMap(({ logicalId, type, properties }) => [
        ...(shared.has(resourceKey(file, logicalId)) ? [paths.get(logicalId)] : []),
        ...(TRAFFIC_SWAPS[type]?.(properties) ?? [])
          .flatMap(referencedIds)
          .map((id) => paths.get(id)),
      ]);
    }),
  );
  const stays = (accessory: Element) =>
    [...sharedPaths].some((path) => path !== undefined && elementOf.get(path) === accessory.path);
  const references: {
    readonly from: ConstructPath;
    readonly key: string;
    readonly to: ConstructPath;
    readonly fromType: string;
    readonly evidence: string;
  }[] = [];
  for (const [i, { template }] of templates.entries()) {
    const paths = must(linked[i]);
    for (const resource of template.resources) {
      for (const { key, value, task } of keyedReferences(resource.properties)) {
        const from = paths.get(task ?? resource.logicalId);
        if (from === undefined) continue;
        for (const to of resolved(value, paths))
          references.push({
            from,
            key,
            to,
            fromType: resource.type,
            evidence: `${resource.logicalId}: ${resource.type}`,
          });
      }
    }
  }

  const byPath = new Map<ConstructPath | undefined, Element>(
    folded.elements.map((element) => [element.path, element]),
  );
  const elementAt = (path: ConstructPath) => byPath.get(elementOf.get(path));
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
    readonly stays: boolean;
    readonly users: readonly ConstructPath[];
    readonly evidence: EvidenceByUser;
    /** Owner-typed elements that the accessory names through `outgoing`, with the evidence. */
    readonly targets: EvidenceByUser;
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
    const users = new Set<Element>();
    const evidence: EvidenceByUser = new Map();
    for (const { key, fromType, user, evidence: source } of into.get(accessory) ?? [])
      if (
        user !== undefined &&
        rule.incoming?.includes(key) &&
        (rule.incomingFrom?.some((pattern) => matches(pattern, fromType)) ?? true)
      ) {
        users.add(user);
        evidence.set(user.path, (evidence.get(user.path) ?? new Set()).add(source));
      }
    const targets: EvidenceByUser = new Map();
    for (const { key, target, evidence: source } of outOf.get(accessory) ?? [])
      if (rule.outgoing?.includes(key) && target !== undefined && ownsFor(rule, target)) {
        users.add(target);
        targets.set(target.path, (targets.get(target.path) ?? new Set()).add(source));
      }
    users.delete(accessory);
    accessories.push({
      path: accessory.path,
      rule,
      stays: kept.has(accessory.path) || (rule.soleOwner === true && stays(accessory)),
      users: [...users].map((user) => user.path),
      evidence,
      targets,
    });
  }

  // Users count at the element they fold into, so decisions repeat until none changes. An
  // accessory whose owner folds away itself waits for the next round; on a cycle it stays.
  let ownerOf = new Map<ConstructPath, ConstructPath>();
  for (let changed = true; changed;) {
    const settled = ownerOf;
    const chosen = new Map<ConstructPath, ConstructPath>();
    for (const { path, rule, stays, users } of accessories) {
      const [owner, ...others] = new Set(users.map((user) => settled.get(user) ?? user));
      if (!stays && others.length === 0 && owner !== undefined && owner !== path)
        if (ownsFor(rule, must(byPath.get(owner)))) chosen.set(path, owner);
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
  // An accessory that stays is drawn: each user that names it → it, and it → each owner it names.
  const uses = accessories
    .filter(({ path, rule }) => rule.drawUsers === true && !ownerOf.has(path))
    .flatMap(({ path: accessory, evidence: byUser, targets }) => {
      const grouped = (from: Map<ConstructPath, Set<string>>) => {
        const evidence = new Map<ConstructPath, Set<string>>();
        for (const [end, sources] of from) {
          const at = ownerOf.get(end) ?? end;
          if (at !== accessory)
            evidence.set(at, new Set([...(evidence.get(at) ?? []), ...sources]));
        }
        return [...evidence];
      };
      const edge = (from: ConstructPath, to: ConstructPath, sources: Set<string>): Edge => ({
        from: full(from),
        to: full(to),
        kind: "uses",
        via: "ref",
        confidence: "high",
        evidence: [...sources].sort(),
      });
      return [
        ...grouped(byUser).map(([user, sources]) => edge(user, accessory, sources)),
        ...grouped(targets).map(([owner, sources]) => edge(accessory, owner, sources)),
      ];
    });
  return {
    folded: { stackPath: folded.stackPath, elements, absorbedBy },
    uses,
    foldedInto: ownerOf,
  };
}

export interface StageStack {
  readonly logicalModule: ConstructPath;
  readonly folded: Folded;
  readonly templates: readonly TemplatePaths[];
}

/**
 * `attach` for each stack, where the stacks of one logical module agree: an accessory folds only
 * when every stack that has it folds it into the same element, and otherwise stays in each.
 * Keeping one accessory can change where others fold, so this keeps every accessory that disagrees
 * until all agree, then lets each one fold again where the rest still agree without it (an SG that
 * disagrees only because its launch template does). `internalsOf` gives CDK's internals that a stack
 * draws besides its folded elements, which stay at their own path; each stack comes back with those
 * of the fold it ends up with.
 */
export function attachAcrossStages<S extends StageStack>(
  stacks: readonly S[],
  shared: ReadonlySet<string>,
  internalsOf: (stack: S, folded: Folded) => Internals,
): (S & { readonly attached: Attached; readonly internals: Internals })[] {
  const keyOf = (logicalModule: ConstructPath, path: ConstructPath) =>
    JSON.stringify([logicalModule, path]);
  const run = (kept: ReadonlySet<string>) => {
    const attached = stacks.map((stack) => {
      const each = attach(
        stack.folded,
        stack.templates,
        shared,
        new Set(
          stack.folded.elements
            .map(({ path }) => path)
            .filter((path) => kept.has(keyOf(stack.logicalModule, path))),
        ),
      );
      return { ...stack, attached: each, internals: internalsOf(stack, each.folded) };
    });
    const fates = new Map<string, Set<ConstructPath>>();
    const fate = (logicalModule: ConstructPath, path: ConstructPath, into: ConstructPath) => {
      const key = keyOf(logicalModule, path);
      fates.set(key, (fates.get(key) ?? new Set()).add(into));
    };
    for (const { logicalModule, folded, attached: each, internals } of attached) {
      for (const { path } of folded.elements)
        fate(logicalModule, path, each.foldedInto.get(path) ?? path);
      for (const { path } of internals.elements) fate(logicalModule, path, path);
    }
    const disagree = [...fates].flatMap(([key, seen]) => (seen.size > 1 ? [key] : []));
    return { attached, disagree };
  };
  let kept = new Set<string>();
  let result = run(kept);
  while (result.disagree.length > 0) {
    kept = new Set([...kept, ...result.disagree]);
    result = run(kept);
  }
  for (const key of kept) {
    const fewer = new Set([...kept].filter((each) => each !== key));
    const tried = run(fewer);
    if (tried.disagree.length === 0) [kept, result] = [fewer, tried];
  }
  return result.attached;
}
