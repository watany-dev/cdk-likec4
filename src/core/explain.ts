import { compare } from "./compare.js";
import { InputError } from "./errors.js";
import type { Confidence } from "./config.js";
import type { HideReason } from "./internal.js";
import type { ConstructPath, Edge } from "./ir.js";
import { maskAccountIds } from "./mask.js";
import { must } from "./must.js";
import { nearest } from "./nearest.js";
import { attachRuleOf, PART_RULES } from "./registry.js";
import type { ElementKind, Icon } from "./registry.js";

function attachInvariants(type: string): string {
  if (PART_RULES.some(({ parts }) => parts.includes(type))) return "INV-19, INV-40";
  return attachRuleOf(type)?.soleOwner === true ? "INV-19, INV-44" : "INV-19";
}

export interface ExplainModule {
  /** LikeC4 id, as in model.c4. */
  readonly id: string;
  /** The id without the config's rename. */
  readonly defaultId: string;
  readonly title: string | undefined;
  readonly description: string | undefined;
  /** Logical stack path: a Stage's stacks of the same path are one module. */
  readonly path: ConstructPath;
  /** The stack path in each Stage that has the module; the logical path outside Stages. */
  readonly fullPaths: readonly ConstructPath[];
  readonly of?: ConstructPath;
}

export interface ExplainElement {
  /** `<module>.<element>`, as a view of model.c4 names it. */
  /** The id without the config's rename. */
  readonly defaultId: string;
  readonly id: string;
  readonly title: string | undefined;
  readonly description: string | undefined;
  /** Logical construct path, the `cdkPath` of model.c4. */
  readonly path: ConstructPath;
  /** The construct path in each Stage that has the element; the logical path outside Stages. */
  readonly fullPaths: readonly ConstructPath[];
  readonly module: ConstructPath;
  readonly kind: ElementKind;
  /** The CloudFormation type that decided `kind` and `icon`. */
  readonly primaryType: string;
  readonly icon: Icon | undefined;
  readonly cfnTypes: readonly string[];
}

/** Where a template resource went in model.c4. */
export type Fate =
  | {
      readonly drawn: "element";
      /** Logical construct path of the element. */
      readonly element: ConstructPath;
      /** The element that the fold gave the resource, when `attach` folded that element into this one. */
      readonly attachedFrom?: { readonly path: ConstructPath; readonly type: string };
    }
  | { readonly drawn: "hidden"; readonly reason: HideReason }
  /** In an element of kind `internal`, which only the internals view draws; hidden when `reason` is set. */
  | { readonly drawn: "internal"; readonly element: ConstructPath; readonly reason?: HideReason }
  /** An auxiliary type with no element among the constructs above it. */
  | { readonly drawn: "auxiliary" }
  /** A nested stack's AWS::CloudFormation::Stack: the resources of its template stand for it. */
  | { readonly drawn: "nested-stack"; readonly file: string };

export interface ExplainResource {
  /** Logical stack path of the module. */
  readonly module: ConstructPath;
  readonly file: string;
  readonly logicalId: string;
  readonly type: string;
  /** Full construct path. */
  readonly path: ConstructPath;
  /** The construct path without its Stage, as the logical model names it; `path` outside Stages. */
  readonly logicalPath: ConstructPath;
  readonly fate: Fate;
}

/** What model.c4 holds and where each template resource went, as `generate` decided it. */
export interface ExplainIndex {
  readonly modules: readonly ExplainModule[];
  readonly elements: readonly ExplainElement[];
  /** The relations of model.c4, between logical construct paths. */
  readonly relations: readonly Edge[];
  readonly undrawn: readonly Edge[];
  readonly minConfidence: Confidence;
  readonly resources: readonly ExplainResource[];
}

const ARROW = /-\[[^\]]*\]->|->/g;
const EVIDENCE_ID = /^([A-Za-z0-9]+)[/:]/;
const USAGE_FIX =
  "Pass an id from model.c4 (<module>.<element>, or the element alone when one module has it), a " +
  "construct path or a logical id; for a relation pass its two ends: explain <from> <to>.";

function notFound(what: string, candidates: readonly string[]): InputError {
  const near = candidates.length === 0 ? "" : ` Did you mean: ${candidates.join(", ")}?`;
  return new InputError(`${what}${near}`, USAGE_FIX);
}

type End = { readonly module: ExplainModule } | { readonly element: ExplainElement };

const pathOf = (end: End) => ("module" in end ? end.module.path : end.element.path);
const idOf = (end: End) => ("module" in end ? end.module.id : end.element.id);
const moduleOf = (end: End) =>
  "module" in end ? (end.module.of ?? end.module.path) : end.element.module;

export function explain(index: ExplainIndex, args: readonly string[]): string[] {
  const isRawOrMasked = (name: string, query: string) =>
    name === query || maskAccountIds(name) === query;
  const isOrUnder = (name: string, query: string) =>
    isRawOrMasked(name, query) ||
    name.startsWith(`${query}/`) ||
    maskAccountIds(name).startsWith(`${query}/`);
  const elementByPath = new Map(index.elements.map((element) => [element.path, element]));
  const shortIds = (element: ExplainElement) => element.id.slice(element.id.indexOf(".") + 1);
  const endNames = [
    ...index.modules.map(({ id }) => id),
    ...index.elements.flatMap((element) => [element.id, maskAccountIds(element.path)]),
  ];

  const missing = (query: string, what: string, names: readonly string[]): InputError => {
    const renamed = [...index.modules, ...index.elements]
      .filter(({ defaultId }) => defaultId === query || defaultId.endsWith(`.${query}`))
      .map(({ id }) => id);
    return renamed.length === 0
      ? notFound(`${what} ${JSON.stringify(query)}.`, nearest(query, names))
      : new InputError(
          `${JSON.stringify(query)} is no id in model.c4: the config renames it to ${renamed.join(", ")}.`,
          `Pass the id after rename: ${renamed.join(", ")}.`,
        );
  };

  const sole = <T extends ExplainModule | ExplainElement>(
    what: string,
    named: readonly T[],
    query: string,
  ): T | undefined => {
    if (named.length > 1)
      throw new InputError(
        `${JSON.stringify(query)} names ${named.length} ${what} whose paths differ only in ` +
          `account IDs: ${named.map(({ id }) => id).join(", ")}.`,
        "Pass the id from model.c4, or write the account ID in the path instead of ************.",
      );
    return named[0];
  };

  const findEnd = (query: string): End | undefined => {
    const module =
      index.modules.find(({ id }) => id === query) ??
      sole(
        "modules",
        index.modules.filter(({ path, fullPaths }) =>
          [path, ...fullPaths].some((each) => isRawOrMasked(each, query)),
        ),
        query,
      );
    const short = index.elements.filter((element) => shortIds(element) === query);
    if (module !== undefined && short.some((element) => element.module !== moduleOf({ module })))
      throw new InputError(
        `${JSON.stringify(query)} is a module and an element: ${[module.id, ...short.map(({ id }) => id)].join(", ")}.`,
        "Pass the element with its module, <module>.<element>, or the module's construct path.",
      );
    if (module !== undefined) return { module };
    const byId =
      index.elements.find(({ id }) => id === query) ??
      sole(
        "elements",
        index.elements.filter(({ path, fullPaths }) =>
          [path, ...fullPaths].some((each) => isRawOrMasked(each, query)),
        ),
        query,
      );
    if (byId !== undefined) return { element: byId };
    if (short.length > 1)
      throw new InputError(
        `${JSON.stringify(query)} is an element of ${short.length} modules: ` +
          `${short.map(({ id }) => id).join(", ")}.`,
        "Pass the element with its module, <module>.<element>.",
      );
    if (short[0] !== undefined) return { element: short[0] };
    return undefined;
  };

  const known = [...index.relations, ...index.undrawn];
  const relationOf = (from: End, to: End) =>
    known.find((edge) => edge.from === pathOf(from) && edge.to === pathOf(to));

  const endText = (path: ConstructPath) =>
    elementByPath.get(path)?.id ?? must(index.modules.find((module) => module.path === path)).id;

  const explainRelation = (from: End, to: End): string[] => {
    const edge = relationOf(from, to);
    if (edge === undefined) {
      const reverse = relationOf(to, from);
      const fromHere = known.filter((each) => each.from === pathOf(from));
      throw notFound(
        `No relation from ${idOf(from)} to ${idOf(to)} in model.c4.`,
        [...(reverse === undefined ? [] : [reverse]), ...fromHere]
          .slice(0, 5)
          .map((each) => `${endText(each.from)} ${endText(each.to)}`),
      );
    }
    const modules = new Set([moduleOf(from), moduleOf(to)]);
    const ends = new Set([pathOf(from), pathOf(to)]);
    const drawn = index.relations.includes(edge);
    return [
      `relation ${endText(edge.from)} -[${edge.kind}]-> ${endText(edge.to)}`,
      `  via: ${edge.via}`,
      `  confidence: ${edge.confidence}`,
      "  evidence:",
      ...edge.evidence.flatMap((evidence) => {
        const logicalId = EVIDENCE_ID.exec(evidence)?.[1];
        const named = index.resources.filter(
          (resource) => resource.logicalId === logicalId && modules.has(resource.module),
        );
        const ownedByEnds = named.filter(
          ({ fate }) => fate.drawn === "element" && ends.has(fate.element),
        );
        const declared = ownedByEnds.length > 0 ? ownedByEnds : named;
        return [
          `    - ${evidence}`,
          ...declared.map(
            (resource) => `      ${resource.type} at ${resource.path} in ${resource.file}`,
          ),
        ];
      }),
      ...(drawn
        ? []
        : [
            `  not drawn: confidence ${edge.confidence} is below relations.minConfidence ` +
              index.minConfidence,
          ]),
    ];
  };

  const configured = ({ title, description }: ExplainModule | ExplainElement) => [
    ...(title === undefined ? [] : [`  title: ${title}`]),
    ...(description === undefined ? [] : [`  description: ${description}`]),
  ];

  const explainModule = (module: ExplainModule): string[] => {
    const elements = index.elements
      .filter((element) =>
        module.of === undefined
          ? element.module === module.path
          : element.path.startsWith(`${module.path}/`),
      )
      .sort((a, b) => compare(a.id, b.id));
    return [
      `module ${module.id}`,
      `  cdkPath: ${module.path}`,
      ...configured(module),
      `  elements (${elements.length}):`,
      ...elements.map((element) => `    ${element.id}`),
    ];
  };

  const explainElement = (element: ExplainElement): string[] => {
    const resources = index.resources.filter(
      ({ fate }) =>
        (fate.drawn === "element" || fate.drawn === "internal") && fate.element === element.path,
    );
    const out = index.relations.filter((edge) => edge.from === element.path);
    const into = index.relations.filter((edge) => edge.to === element.path);
    const relationLine = (edge: Edge) =>
      edge.from === element.path
        ? `    -[${edge.kind}]-> ${endText(edge.to)} (${edge.via}, ${edge.confidence})`
        : `    <-[${edge.kind}]- ${endText(edge.from)} (${edge.via}, ${edge.confidence})`;
    return [
      `element ${element.id}`,
      `  cdkPath: ${element.path}`,
      ...configured(element),
      `  kind: ${element.kind}, from ${element.primaryType}`,
      ...(element.icon === undefined ? [] : [`  icon: ${element.icon}`]),
      `  resources (${resources.length}):`,
      ...resources.map((resource) => {
        const from = resource.fate.drawn === "element" ? resource.fate.attachedFrom : undefined;
        return (
          `    ${resource.logicalId} ${resource.type} at ${resource.path} in ${resource.file}` +
          (from === undefined ? "" : `, folded with ${from.path} (${from.type})`)
        );
      }),
      `  relations (${out.length + into.length}):`,
      ...[...out, ...into].map(relationLine),
    ];
  };

  const fateLines = (resource: ExplainResource): string[] => {
    const { fate } = resource;
    switch (fate.drawn) {
      case "element": {
        const element = must(elementByPath.get(fate.element));
        return fate.attachedFrom === undefined
          ? [`  drawn in: ${element.id}, the element of the construct ${element.path} (INV-7)`]
          : [
              `  drawn in: ${element.id}, the element of the construct ${element.path} (INV-7)`,
              `  folded: the fold put it in ${fate.attachedFrom.path} (${fate.attachedFrom.type}),` +
                ` which attaches to the one element that uses it (${attachInvariants(fate.attachedFrom.type)})`,
            ];
      }
      case "auxiliary":
        return ["  not drawn: an auxiliary type, and no construct above it is an element (INV-7)"];
      case "nested-stack":
        return [
          `  not drawn: a nested stack; the resources of its template ${fate.file} stand for it`,
        ];
      case "hidden":
        return [`  hidden: ${hiddenText(fate.reason)}`];
      case "internal": {
        const element = must(elementByPath.get(fate.element));
        return [
          ...(fate.reason === undefined ? [] : [`  hidden: ${hiddenText(fate.reason)}`]),
          `  drawn in: ${element.id}, an internal element that only the internals view draws (INV-42)`,
        ];
      }
    }
  };

  const explainResource = (resource: ExplainResource): string[] => [
    `resource ${resource.logicalId} (${resource.type})`,
    `  cdkPath: ${resource.path}`,
    `  template: ${resource.file}`,
    ...fateLines(resource),
  ];

  const explainOne = (query: string): string[] | undefined => {
    const end = findEnd(query);
    if (end !== undefined)
      return "module" in end ? explainModule(end.module) : explainElement(end.element);
    const byPath = index.resources.filter(
      ({ path, logicalPath }) => isOrUnder(path, query) || isOrUnder(logicalPath, query),
    );
    const byLogicalId = index.resources.filter(({ logicalId }) => isRawOrMasked(logicalId, query));
    const resources = byPath.length > 0 ? byPath : byLogicalId;
    return resources.length === 0
      ? undefined
      : resources.flatMap((resource, i) => [
          ...(i === 0 ? [] : [""]),
          ...explainResource(resource),
        ]);
  };

  const explainPair = (pair: readonly [from: string, to: string]): string[] => {
    const [from, to] = pair.map((query) => {
      const end = findEnd(query);
      if (end === undefined) throw missing(query, "No element or module matches", endNames);
      return end;
    });
    return explainRelation(must(from), must(to));
  };

  const [first, second] = args;
  const query = must(first);
  if (second !== undefined) return explainPair([query, second]).map(maskAccountIds);
  // A construct path may hold `->` itself, so an argument is a relation only when it names nothing
  // whole, and splits at the arrow that leaves an end on both sides.
  const whole = explainOne(query);
  if (whole !== undefined) return whole.map(maskAccountIds);
  const pairs = [...query.matchAll(ARROW)]
    .map(
      (arrow) =>
        [
          query.slice(0, arrow.index).trimEnd(),
          query.slice(arrow.index + arrow[0].length).trimStart(),
        ] as const,
    )
    .filter(([from, to]) => from !== "" && to !== "");
  const pair = pairs.find((ends) => ends.every((end) => findEnd(end) !== undefined)) ?? pairs[0];
  if (pair !== undefined) return explainPair(pair).map(maskAccountIds);
  throw missing(query, "No element, module or resource matches", [
    ...endNames,
    ...index.resources.flatMap(({ logicalId, path }) => [
      maskAccountIds(logicalId),
      maskAccountIds(path),
    ]),
  ]);
}

function hiddenText(reason: HideReason): string {
  switch (reason.rule) {
    case "internal-construct":
      return `below ${reason.construct}, a construct that CDK adds for its own handlers (INV-18)`;
    case "internal-stack":
      return `in the template of the nested stack ${reason.stack}, which is in a construct that CDK adds for its own handlers (INV-18)`;
    case "used-only-by-hidden":
      return `only hidden resources or hidden nested stacks use it: ${reason.users.join(", ")} (INV-18)`;
    case "unloaded-deployment-layer":
      return "a layer of a BucketDeployment whose shared handler loads another deployment's layer (INV-18)";
    case "attached-only-to-hidden":
      return `attached only to hidden roles: ${reason.roles.join(", ")} (INV-18)`;
  }
}
