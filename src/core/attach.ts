import type { StackTemplate } from "./assembly.js";
import type { Element, Folded } from "./fold.js";
import { possibleValues, referencedIds, resolved } from "./cfn-values.js";
import { followPassed, passedInStack, referenceKey, resourceLookup } from "./cross-stack.js";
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

export interface TemplatePaths extends Pick<StackTemplate, "file" | "template" | "parent"> {
  /** Construct path of each resource node of the template, by logical id. */
  readonly paths: ReadonlyMap<string, ConstructPath>;
}

type EvidenceByUser = Map<ConstructPath, Set<string>>;

/**
 * The resources, by `referenceKey`, that a `TRAFFIC_SWAPS` setting or a property a `soleOwner` rule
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
      shared.add(referenceKey(located.file, located.resource.logicalId));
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

/** The element that each accessory that folds away ends up in, both by stack-relative path. */
type Owners = ReadonlyMap<ConstructPath, ConstructPath>;

interface Accessory {
  readonly path: ConstructPath;
  readonly rule: AttachRule;
  /** Whether it stays whatever uses it. */
  readonly stays: boolean;
  /** Paths of the elements that use it, before any accessory folds. */
  readonly users: readonly ConstructPath[];
  readonly evidence: EvidenceByUser;
  /** Owner-typed elements that the accessory names through `outgoing`, with the evidence. */
  readonly targets: EvidenceByUser;
}

/**
 * The accessory elements of a stack by `ATTACH_RULES`, with what uses each. A reference through a
 * nested stack's `Parameters` or `Outputs` counts as the reference it passes on.
 */
function accessoriesOf(
  { folded, templates }: StageStack,
  shared: ReadonlySet<string>,
): readonly Accessory[] {
  // Each logical id as the path of its element, so that a value naming two resources of one element
  // names one.
  const elementPaths = (paths: TemplatePaths["paths"]) =>
    new Map(
      [...paths].flatMap(([id, path]) => {
        const element = folded.absorbedBy.get(path);
        return element === undefined ? [] : [[id, element] as const];
      }),
    );
  const linked = followPassed(
    passedInStack(templates),
    new Map(templates.map(({ file, paths }) => [file, elementPaths(paths)])),
  );
  const sharedPaths = new Set(
    templates.flatMap(({ file, template }) => {
      const paths = must(linked.get(file));
      return template.resources.flatMap(({ logicalId, type, properties }) => [
        ...(shared.has(referenceKey(file, logicalId)) ? [paths.get(logicalId)] : []),
        ...(TRAFFIC_SWAPS[type]?.(properties) ?? [])
          .flatMap(referencedIds)
          .map((id) => paths.get(id)),
      ]);
    }),
  );
  const references: {
    readonly from: ConstructPath;
    readonly key: string;
    readonly to: ConstructPath;
    readonly fromType: string;
    readonly evidence: string;
  }[] = [];
  for (const { file, template } of templates) {
    const paths = must(linked.get(file));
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
  type Placed = (typeof references)[number] & {
    readonly user: Element | undefined;
    readonly target: Element | undefined;
  };
  const into = new Map<Element | undefined, Placed[]>();
  const outOf = new Map<Element | undefined, Placed[]>();
  for (const reference of references) {
    const placed = {
      ...reference,
      user: byPath.get(reference.from),
      target: byPath.get(reference.to),
    };
    push(into, placed.target, placed);
    push(outOf, placed.user, placed);
  }
  const accessories: Accessory[] = [];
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
      stays: rule.soleOwner === true && sharedPaths.has(accessory.path),
      users: [...users].map((user) => user.path),
      evidence,
      targets,
    });
  }

  return accessories;
}

/**
 * The owner of each accessory whose users are all one element of an owner's type, with each user
 * counted where `settled` folds it.
 */
function ownersIn(
  { folded }: StageStack,
  accessories: readonly Accessory[],
  settled: Owners,
): Owners {
  const byPath = new Map(folded.elements.map((element) => [element.path, element]));
  return new Map(
    accessories.flatMap(({ path, rule, stays, users }) => {
      const [owner, ...others] = new Set(users.map((user) => settled.get(user) ?? user));
      if (stays || owner === undefined || others.length > 0 || owner === path) return [];
      return ownsFor(rule, must(byPath.get(owner))) ? [[path, owner] as const] : [];
    }),
  );
}

interface Stage<S> {
  readonly stack: S;
  readonly accessories: readonly Accessory[];
}

/**
 * One round for the stacks of one logical module: the owner that every stack which draws an
 * accessory gives it. An accessory whose owner folds away itself waits for the round that counts
 * that owner where it folds.
 */
function agreedOwners<S extends StageStack>(
  stages: readonly Stage<S>[],
  internalsOf: InternalsOf<S>,
  settled: Owners,
): Owners {
  const given = new Map<ConstructPath, Set<ConstructPath>>();
  const give = (path: ConstructPath, owner: ConstructPath) =>
    given.set(path, (given.get(path) ?? new Set()).add(owner));
  for (const { stack, accessories } of stages) {
    const owners = ownersIn(stack, accessories, settled);
    for (const { path } of stack.folded.elements) give(path, owners.get(path) ?? path);
    // In its own stack no internal element is at an accessory's path: `fold` would have absorbed it.
    if (stages.length > 1)
      for (const { path } of internalsOf(stack, foldInto(stack.folded, settled)).elements)
        give(path, path);
  }
  const agreed = new Map(
    [...given].flatMap(([path, owners]) => {
      const [owner, ...others] = owners;
      return owner === undefined || owner === path || others.length > 0
        ? []
        : [[path, owner] as const];
    }),
  );
  return new Map([...agreed].filter(([, owner]) => !agreed.has(owner)));
}

/**
 * Repeats `round`, from no accessory folding, until its answer does not change. An accessory whose
 * users lead into no cycle has its answer after as many rounds as there are accessories. One that
 * still changes then (`cyclic`) may never settle, so it stays, and the rounds start over.
 */
function settle(
  round: (settled: Owners) => Owners,
  accessories: number,
  cyclic: ReadonlySet<ConstructPath> = new Set(),
): Owners {
  let settled: Owners = new Map();
  for (let rounds = 0; ; rounds++) {
    const next = new Map([...round(settled)].filter(([path]) => !cyclic.has(path)));
    const changed = [...settled.keys(), ...next.keys()].filter(
      (path) => settled.get(path) !== next.get(path),
    );
    if (changed.length === 0) return next;
    if (rounds > accessories) return settle(round, accessories, new Set([...cyclic, ...changed]));
    settled = next;
  }
}

function foldInto(folded: Folded, owners: Owners): Folded {
  return {
    stackPath: folded.stackPath,
    elements: folded.elements
      .filter((element) => !owners.has(element.path))
      .map((owner): Element => {
        const absorbed = folded.elements.filter(
          (element) => owners.get(element.path) === owner.path,
        );
        const types = [owner, ...absorbed].flatMap((element) => element.cfnTypes);
        return { ...owner, cfnTypes: [...new Set(types)].sort() };
      }),
    absorbedBy: new Map(
      [...folded.absorbedBy].map(([id, path]) => [id, owners.get(path) ?? path] as const),
    ),
  };
}

/** Each accessory that stays is drawn: each user that names it → it, and it → each owner it names. */
function usesOf(
  stackPath: ConstructPath,
  accessories: readonly Accessory[],
  owners: Owners,
): Edge[] {
  const full = (path: ConstructPath) => constructPath(`${stackPath}/${path}`);
  return accessories
    .filter(({ path, rule }) => rule.drawUsers === true && !owners.has(path))
    .flatMap(({ path: accessory, evidence: byUser, targets }) => {
      const grouped = (from: Map<ConstructPath, Set<string>>) => {
        const evidence = new Map<ConstructPath, Set<string>>();
        for (const [end, sources] of from) {
          const at = owners.get(end) ?? end;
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
}

export interface StageStack {
  readonly logicalModule: ConstructPath;
  readonly folded: Folded;
  readonly templates: readonly TemplatePaths[];
}

/** CDK's internals that a stack draws besides its folded elements, which stay at their own path. */
type InternalsOf<S> = (stack: S, folded: Folded) => Internals;

/**
 * Folds each accessory element of each stack into its one owner by `ATTACH_RULES`. The stacks of
 * one logical module, its Stages, decide together: an accessory folds only when every stack that
 * has it gives it the same owner, and otherwise stays in each. Every decision reads the elements as
 * they came in, so the result depends neither on resource order nor on the order of the stacks or
 * the names of constructs. Each stack comes back with the internals of the fold it ends up with.
 */
export function attach<S extends StageStack>(
  stacks: readonly S[],
  shared: ReadonlySet<string>,
  internalsOf: InternalsOf<S>,
): (S & { readonly uses: readonly Edge[]; readonly internals: Internals })[] {
  const each = stacks.map((stack) => ({ stack, accessories: accessoriesOf(stack, shared) }));
  const modules = new Map<ConstructPath, Stage<S>[]>();
  for (const stage of each) push(modules, stage.stack.logicalModule, stage);
  const ownersOf = new Map(
    [...modules].map(([logicalModule, stages]) => [
      logicalModule,
      settle(
        (settled) => agreedOwners(stages, internalsOf, settled),
        stages.reduce((sum, { accessories }) => sum + accessories.length, 0),
      ),
    ]),
  );
  return each.map(({ stack, accessories }) => {
    const owners = must(ownersOf.get(stack.logicalModule));
    const folded = foldInto(stack.folded, owners);
    return {
      ...stack,
      folded,
      uses: usesOf(folded.stackPath, accessories, owners),
      internals: internalsOf(stack, folded),
    };
  });
}
