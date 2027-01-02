import { compare } from "./compare.js";
import { dotted, mask, quote, resolvable } from "./emit-shared.js";
import type { End, Module, Relation } from "./emit-shared.js";
import { TIERS } from "./infer-placement.js";
import type { Tier, VpcPlace } from "./infer-placement.js";
import type { ConstructPath } from "./ir.js";
import { must } from "./must.js";
import type { ElementKind } from "./registry.js";
import { splitRow } from "./rows.js";
import type { ViewGraph } from "./rows.js";

/** Kinds that leave the default views for a view of their own; a relation goes to the first that claims it. */
export const SPLIT_VIEWS: readonly {
  readonly kind: ElementKind;
  readonly view: string;
  readonly title: string;
  readonly kindAt: readonly ("target" | "source")[];
  /**
   * The module boxes of the view: `kept` where LikeC4 draws them, `hidden`, or `framed`, a frame
   * titled by each module around what the view takes from it.
   */
  readonly modules: "kept" | "hidden" | "framed";
  /** Also draw the relations into each element of another kind that has a relation into the kind. */
  readonly feeders: boolean;
  /**
   * How a module's view leaves the kind out: `excluded` after its `include *`, or `filtered` by a
   * `where` on it. LikeC4 places the elements of a view by the relations it included, even ones it
   * excludes later, so `excluded` moves the others; alarms and keys keep it to draw as they did.
   */
  readonly leaves: "excluded" | "filtered";
}[] = [
  // First, so that no other view draws a relation of CDK's internals, such as one into a feeder.
  {
    kind: "internal",
    view: "internals",
    title: "Internals",
    kindAt: ["source", "target"],
    modules: "framed",
    feeders: false,
    leaves: "filtered",
  },
  {
    kind: "alarm",
    view: "alarms",
    title: "Alarms",
    kindAt: ["source", "target"],
    modules: "kept",
    feeders: true,
    leaves: "excluded",
  },
  {
    kind: "key",
    view: "encryption",
    title: "Encryption",
    kindAt: ["target", "source"],
    modules: "hidden",
    feeders: false,
    leaves: "excluded",
  },
];

/** Kinds that leave the default views for a view of their own. */
const SPLIT_KINDS: ReadonlySet<ElementKind> = new Set(SPLIT_VIEWS.map(({ kind }) => kind));

/** A frame in a module's default view: the elements under one construct and frames for constructs below it. */
interface Group {
  readonly title: string;
  readonly ids: readonly string[];
  readonly groups: readonly Group[];
}

/** What a frame of a module's view holds: an element or a container, by its id and its construct's path. */
interface Member {
  readonly id: string;
  readonly parents: readonly string[];
}

/** A member of a VPC's frame, and the tier of the VPC it is in, if one. */
type InVpc = Member & Pick<VpcPlace, "tier">;

const TIER_TITLES: Readonly<Record<Tier, string>> = {
  public: "Public subnets",
  private: "Private subnets",
  isolated: "Isolated subnets",
};

/** A group whose own elements are none and whose only frame holds them all gives way to that frame. */
function merged(group: Group): Group {
  const only = group.groups[0];
  return group.ids.length === 0 && group.groups.length === 1 && only !== undefined
    ? { ...only, title: `${group.title}/${only.title}` }
    : group;
}

/**
 * Frames by construct path below the stack: a construct with two or more of the elements gets a frame,
 * an element alone under its construct joins the frame around it.
 */
function grouped(title: string, members: readonly Member[], depth: number): Group {
  const ids: string[] = [];
  const children = new Map<string, (typeof members)[number][]>();
  for (const member of members) {
    const key = member.parents[depth];
    if (key === undefined) ids.push(member.id);
    else children.set(key, [...(children.get(key) ?? []), member]);
  }
  const groups: Group[] = [];
  for (const [key, under] of [...children].sort(([a], [b]) => compare(a, b))) {
    if (under.length < 2) ids.push(...under.map(({ id }) => id));
    else groups.push(merged(grouped(key, under, depth + 1)));
  }
  return { title, ids: ids.sort(compare), groups };
}

/**
 * The stack's frame, with the frames of VPCs after those of constructs. A frame around every element
 * of the stack would repeat it, so with no VPC's frame beside it, it gives way.
 */
function stackFrame(title: string, members: readonly Member[], vpcs: readonly Group[]): Group {
  const root = grouped(title, members, 0);
  const only =
    root.ids.length === 0 && root.groups.length === 1 && vpcs.length === 0
      ? root.groups[0]
      : undefined;
  return only === undefined
    ? { ...root, groups: [...root.groups, ...vpcs] }
    : {
        ...only,
        title,
        groups: only.groups.map((inner) => ({ ...inner, title: `${only.title}/${inner.title}` })),
      };
}

/** A VPC's frame: what spans the VPC directly, then a frame for each tier of its subnets. */
function vpcFrame(title: string, members: readonly InVpc[]): Group {
  const { ids, groups } = grouped(
    title,
    members.filter(({ tier }) => tier === undefined),
    0,
  );
  const tiers = TIERS.flatMap((tier) => {
    const inTier = members.filter((member) => member.tier === tier);
    return inTier.length === 0 ? [] : [grouped(TIER_TITLES[tier], inTier, 0)];
  });
  return { title, ids, groups: [...tiers, ...groups] };
}

function groupLines(moduleId: string, group: Group): string[] {
  const includes = group.ids.map((id) => `    ${moduleId}.${id}`).join(",\n");
  return [
    `group ${quote(group.title)} {`,
    ...(includes === "" ? [] : ["  include", ...includes.split("\n")]),
    ...group.groups.flatMap((inner) => groupLines(moduleId, inner).map((line) => `  ${line}`)),
    "}",
  ];
}

/** View names that `emit` writes beside one view per module when there are several stacks. */
export const SEVERAL_STACK_VIEWS: readonly string[] = [
  "index",
  ...SPLIT_VIEWS.map(({ view }) => view),
];

/** `<module>.<id>`, or the module for the stack: the id of the end in LikeC4's model. */
const fullId = (end: End) => (end.id === undefined ? end.module : `${end.module}.${end.id}`);

/**
 * The leaves among the elements that LikeC4 draws in a view, those with no drawn element inside,
 * and the arrows of the view by the full ids of their ends; `splitRow` reads only the arrows
 * between two leaves.
 */
function leafGraph(
  drawn: readonly string[],
  arrows: readonly (readonly [string, string])[],
): ViewGraph {
  const nodes = [...new Set(drawn)].filter(
    (id) => !drawn.some((other) => other.startsWith(`${id}.`)),
  );
  return { nodes, edges: arrows };
}

/** A `rank` rule that moves half of a wide top or bottom row to the other end, if one. */
function rankLines(graph: ViewGraph): string[] {
  const split = splitRow(graph);
  if (split === undefined) return [];
  const ids = split.ids.filter(resolvable);
  return ids.length === 0
    ? []
    : [
        `rank ${split.rank} {`,
        ...ids.map((id, index) => `  ${id}${index < ids.length - 1 ? "," : ""}`),
        "}",
      ];
}

/** A split view as `viewLines` writes it, and what it takes out of the other views. */
type Split = (typeof SPLIT_VIEWS)[number] & {
  /** `include` lines for the relations into its feeders. */
  readonly feeding: readonly string[];
  readonly hidesModules: boolean;
  readonly graph: ViewGraph;
  /** The modules with an element of the kind. */
  readonly owners: readonly Module[];
  /** The `exclude` lines that keep its relations out of later views. */
  readonly claimed: readonly string[];
};

/** What the view of the kind it splits out of `module`'s view names there. */
const ofModule = (split: Pick<Split, "kind">, module: Module) =>
  module.scopes.map((scope) => `${scope}.* where kind is ${split.kind}`);

/** The views of kinds that leave the default views, a relation in the first that claims it. */
function splitViews(
  modules: readonly Module[],
  relations: readonly Relation[],
  several: boolean,
): Split[] {
  return SPLIT_VIEWS.map((split, index) => {
    const unclaimed = relations.filter(
      (relation) =>
        !SPLIT_VIEWS.slice(0, index).some(({ kind, kindAt }) =>
          kindAt.some((end) => relation[end].kind === kind),
        ),
    );
    const owners = modules.filter((module) =>
      module.elements.some((element) => element.kind === split.kind),
    );
    // LikeC4 cannot follow two hops, so each relation into a feeder is named by its feeder and source module.
    const feeders = new Set(
      relations
        .filter(
          ({ source, target }) =>
            target.kind === split.kind &&
            source.kind !== undefined &&
            !SPLIT_KINDS.has(source.kind),
        )
        .map(({ source }) => source),
    );
    const feeding = split.feeders
      ? [
          ...new Set(
            unclaimed
              .filter(({ target }) => feeders.has(target))
              .map(({ source, target }) => ({
                to: dotted(target, `the ${split.view} view`),
                from: source.scope,
              }))
              .sort((a, b) => compare(a.to, b.to) || compare(a.from, b.from))
              .map(({ from, to }) => `include ${from}.* -> ${to}`),
          ),
        ]
      : [];
    // LikeC4 adds the module boxes of a relation between modules that two includes match, and of a
    // module with two elements in a view that takes elements from another module.
    const hidesModules = several && split.modules !== "kept";
    // The view draws the relations at the kind's ends and those into its feeders, as they are, but
    // not those of stacks and containers when it hides modules.
    const arrows = [
      ...unclaimed.filter((relation) =>
        split.kindAt.some((end) => relation[end].kind === split.kind),
      ),
      ...(split.feeders ? unclaimed.filter(({ target }) => feeders.has(target)) : []),
    ]
      .filter(
        ({ source, target }) =>
          !hidesModules || (source.kind !== undefined && target.kind !== undefined),
      )
      .map(({ source, target }) => [fullId(source), fullId(target)] as const);
    const elements = owners.flatMap((module) =>
      module.elements
        .filter(({ kind }) => kind === split.kind)
        .map(({ id }) => `${module.id}.${id}`),
    );
    return {
      ...split,
      feeding,
      hidesModules,
      graph: leafGraph([...elements, ...arrows.flat()], arrows),
      owners,
      claimed:
        owners.length === 0
          ? []
          : split.kindAt.map((end) => `exclude * -> * where ${end}.kind is ${split.kind}`),
    };
  });
}

/** A view of the logical model: what follows `view`, its rules, and what it draws for `rank`. */
interface View {
  readonly head: string;
  readonly graph: ViewGraph;
  readonly body: readonly string[];
}

/**
 * The view `name` of one module: frames by construct path and VPC, then the module's elements
 * without those of the split kinds. `drawable` are the relations it may draw, and `crossModule`
 * the rules that keep split elements from coming back as module boxes.
 */
function moduleView(
  name: string,
  module: Module,
  splits: readonly Split[],
  drawable: readonly Relation[],
  crossModule: readonly string[],
): View {
  const member = ({ id, path }: { id: string; path: string }): Member => ({
    id,
    parents: path.split("/").slice(0, -1),
  });
  const shown = module.elements.filter(
    (element) => element.container === undefined && !SPLIT_KINDS.has(element.kind),
  );
  const outside = [
    ...shown.filter(({ place }) => place === undefined).map(member),
    ...module.containers.map(member),
  ];
  const byVpc = new Map<ConstructPath, InVpc[]>();
  for (const element of shown)
    if (element.place !== undefined)
      byVpc.set(element.place.vpc, [
        ...(byVpc.get(element.place.vpc) ?? []),
        { ...member(element), tier: element.place.tier },
      ]);
  // Like the frames of constructs, a VPC's frame is titled by construct path, not by `title`.
  const local = new Map(module.elements.map(({ cdkPath, path }) => [cdkPath, path]));
  const vpcs = [...byVpc]
    .map(([vpc, members]) => vpcFrame(local.get(mask(vpc)) ?? mask(vpc), members))
    .sort((a, b) => compare(a.title, b.title));
  // The stack becomes a frame too, since LikeC4 draws no frame inside the box of an element.
  const stack = stackFrame(module.title, outside, vpcs);
  // A view whose frames would name an element that LikeC4 cannot resolve keeps the module's box.
  const framed =
    stack.groups.length > 0 && shown.every(({ id }) => resolvable(`${module.id}.${id}`));
  const frames = framed ? groupLines(module.id, stack) : [];
  const left = splits.filter((split) => split.owners.includes(module));
  const filtered = left
    .filter((split) => split.leaves === "filtered")
    .map(({ kind }) => `kind is not ${kind}`);
  // LikeC4 draws an end in another module as that module, which it brings in for a relation of an
  // element of this module, and for one of the stack only when the `where` keeps no child of it.
  // An element that the `where` leaves out is drawn as what it is in.
  const bare =
    module.containers.length === 0 &&
    module.elements.every(({ kind }) =>
      SPLIT_VIEWS.some((split) => split.kind === kind && split.leaves === "filtered"),
    );
  const touching = drawable.filter(({ source, target }) =>
    [source.module, target.module].includes(module.id),
  );
  const box = (end: End) =>
    end.module !== module.id
      ? end.module
      : SPLIT_VIEWS.some(({ kind }) => kind === end.kind)
        ? end.scope
        : fullId(end);
  return {
    head: `${name} of ${module.id}`,
    graph: leafGraph(
      [
        module.id,
        ...module.containers.map(({ id }) => `${module.id}.${id}`),
        ...module.elements
          .filter(({ kind }) => !SPLIT_KINDS.has(kind))
          .map(({ id }) => `${module.id}.${id}`),
        ...touching
          .filter(
            ({ source, target }) =>
              bare || (source.module === module.id ? source : target).id !== undefined,
          )
          .flatMap(({ source, target }) => [source.module, target.module]),
      ],
      touching.map(({ source, target }) => [box(source), box(target)]),
    ),
    body: [
      ...frames,
      ...["*", ...module.scopes.slice(1).map((scope) => `${scope}.*`)].map((what) =>
        filtered.length === 0
          ? `include ${what}`
          : `include ${what} where ${filtered.join(" and ")}`,
      ),
      ...(frames.length === 0 ? [] : [`exclude ${module.id}`]),
      ...left
        .filter((split) => split.leaves === "excluded")
        .flatMap((split) => ofModule(split, module).map((what) => `exclude ${what}`)),
      ...crossModule,
    ],
  };
}

/** The view of a split kind, with an `include` per module that has an element of it. */
function splitView(split: Split, earlier: readonly Split[], several: boolean): View {
  return {
    head: several ? split.view : `${split.view} of ${must(split.owners[0]).id}`,
    graph: split.graph,
    body: [
      `title '${split.title}'`,
      ...split.owners.flatMap((module) => {
        const includes = [
          ...ofModule(split, module).map((what) => `include ${what}`),
          ...split.kindAt.flatMap((end) =>
            module.scopes.map((scope) =>
              end === "source"
                ? `include ${scope}.* -> * where source.kind is ${split.kind}`
                : `include * -> ${scope}.* where target.kind is ${split.kind}`,
            ),
          ),
        ];
        return split.modules === "framed"
          ? [`group ${quote(module.title)} {`, ...includes.map((line) => `  ${line}`), "}"]
          : includes;
      }),
      ...split.feeding,
      ...earlier.flatMap(({ claimed }) => claimed),
      ...(split.hidesModules ? ["exclude * where kind is module"] : []),
    ],
  };
}

/**
 * The views of the logical model. One stack: its module. Several: the modules and the relations
 * between them, then each module. Then a view per split kind that some module has.
 */
export function viewLines(
  modules: readonly Module[],
  relations: readonly Relation[],
  several: boolean,
): string[] {
  const splits = splitViews(modules, relations, several);
  // With several stacks, relations from another module would bring split elements back as module boxes.
  const crossModule = several ? splits.flatMap((split) => split.claimed) : [];
  // The relations that the index and module views draw: with several stacks, `crossModule` leaves
  // out those of every split kind; a module's view leaves out those of an element it excludes.
  const drawable = relations.filter(
    ({ source, target }) =>
      !SPLIT_VIEWS.some(
        ({ kind, leaves }) =>
          (several || leaves === "excluded") && [source.kind, target.kind].includes(kind),
      ),
  );
  const views = [
    ...(several
      ? [
          {
            head: "index",
            graph: leafGraph(
              modules.map(({ id }) => id),
              drawable.map(({ source, target }) => [source.module, target.module]),
            ),
            body: ["include *", ...crossModule],
          },
          ...modules.map((module) => moduleView(module.id, module, splits, drawable, crossModule)),
        ]
      : modules.map((module) => moduleView("index", module, splits, drawable, crossModule))),
    ...splits.flatMap((split, index) =>
      split.owners.length === 0 ? [] : [splitView(split, splits.slice(0, index), several)],
    ),
  ];
  return views.flatMap(({ head, body, graph }, index) => [
    ...(index > 0 ? [""] : []),
    `  view ${head} {`,
    ...[...body, ...rankLines(graph), "autoLayout TopBottom 90 50"].map((line) => `    ${line}`),
    "  }",
  ]);
}
