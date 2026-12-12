// PROTOTYPE: how a security group that several elements use is shown. Not part of the spec yet.
import { keyedIds } from "./attach.js";
import type { Reference, TemplatePaths } from "./attach.js";
import { compare } from "./emit.js";
import type { Element, Folded } from "./fold.js";
import { constructPath } from "./ir.js";
import type { ConstructPath, Edge } from "./ir.js";
import { attachRuleOf } from "./registry.js";

const SECURITY_GROUP = "AWS::EC2::SecurityGroup";

/**
 * - `box`: as on main. A group that no element absorbed stays a box without an icon.
 * - `rewire` (A): the group's box goes away and each `connect` end at it moves to every user.
 * - `member` (B): the group's box stays with a shield icon, and each user `uses` it.
 * - `hybrid`: `rewire` when that gives at most `maxEdges` relations for the group, else `member`.
 */
export type SharedGroupMode =
  | { readonly mode: "box" }
  | { readonly mode: "rewire" }
  | { readonly mode: "member" }
  | { readonly mode: "hybrid"; readonly maxEdges: number };

export function parseSharedGroupMode(text: string | undefined): SharedGroupMode {
  if (text === undefined || text === "" || text === "box") return { mode: "box" };
  if (text === "rewire" || text === "member") return { mode: text };
  const hybrid = /^hybrid:(\d+)$/.exec(text);
  if (hybrid !== null) return { mode: "hybrid", maxEdges: Number(hybrid[1]) };
  throw new Error(`Unknown shared security group mode ${text}`);
}

export interface StackGroups {
  readonly folded: Folded;
  readonly templates: readonly (TemplatePaths & { readonly types: ReadonlyMap<string, string> })[];
}

interface Group {
  readonly element: ConstructPath;
  /** Full element paths of the users, sorted. */
  readonly users: readonly ConstructPath[];
  /** `<logicalId>: <type>` of each using resource. */
  readonly evidence: ReadonlyMap<ConstructPath, readonly string[]>;
}

const full = (folded: Folded, path: string) => constructPath(`${folded.stackPath}/${path}`);

/** Every element that is a security group of its own, with the elements that use it. */
function groupsOf(stacks: readonly StackGroups[]): Group[] {
  const incoming = new Set(attachRuleOf(SECURITY_GROUP)?.incoming ?? []);
  const groups: Group[] = [];
  for (const { folded, templates } of stacks) {
    const own = new Set(
      folded.elements.filter((e) => e.primaryType === SECURITY_GROUP).map((e) => e.path),
    );
    const users = new Map<string, Map<ConstructPath, Set<string>>>();
    for (const { template, paths, types } of templates) {
      const found: Reference[] = [];
      for (const resource of template.resources)
        keyedIds(resource.properties, "", found, resource.logicalId);
      for (const { from, key, to } of found) {
        if (!incoming.has(key) || types.get(to) !== SECURITY_GROUP) continue;
        const [fromPath, toPath] = [paths.get(from), paths.get(to)];
        if (fromPath === undefined || toPath === undefined) continue;
        const group = folded.absorbedBy.get(toPath);
        const user = folded.absorbedBy.get(fromPath);
        if (group === undefined || user === undefined || group === user || !own.has(group))
          continue;
        const byUser = users.get(group) ?? new Map<ConstructPath, Set<string>>();
        users.set(group, byUser);
        const at = full(folded, user);
        byUser.set(at, (byUser.get(at) ?? new Set()).add(`${from}: ${types.get(from)}`));
      }
    }
    for (const [group, byUser] of users)
      groups.push({
        element: full(folded, group),
        users: [...byUser.keys()].sort(compare),
        evidence: new Map([...byUser].map(([user, ids]) => [user, [...ids].sort(compare)])),
      });
  }
  return groups;
}

export interface Shown {
  readonly stacks: readonly Folded[];
  readonly edges: readonly Edge[];
  /** For the report: each group's decision and the relations `rewire` gives it. */
  readonly decisions: readonly string[];
}

export function showSharedGroups(
  mode: SharedGroupMode,
  stacks: readonly StackGroups[],
  edges: readonly Edge[],
): Shown {
  const folded = stacks.map((stack) => stack.folded);
  if (mode.mode === "box") return { stacks: folded, edges, decisions: [] };
  const groups = groupsOf(stacks);
  const network = edges.filter((edge) => edge.via === "security-group");
  const rewired = new Map<ConstructPath, Group>();
  const boxed = new Map<ConstructPath, Group>();
  const decisions: string[] = [];
  for (const group of groups) {
    const peers = new Set(
      network.flatMap((edge) =>
        edge.from === group.element ? [edge.to] : edge.to === group.element ? [edge.from] : [],
      ),
    );
    const count = peers.size * group.users.length;
    const rewire = mode.mode === "rewire" || (mode.mode === "hybrid" && count <= mode.maxEdges);
    (rewire ? rewired : boxed).set(group.element, group);
    decisions.push(
      `${group.element}: ${group.users.length} users, ${peers.size} peers, ${count} rewired relations -> ${rewire ? "rewire" : "member"}`,
    );
  }
  const ends = (path: ConstructPath) => rewired.get(path)?.users ?? [path];
  const expanded = edges.flatMap((edge) =>
    edge.via !== "security-group"
      ? [edge]
      : ends(edge.from).flatMap((from) => ends(edge.to).map((to) => ({ ...edge, from, to }))),
  );
  const membership: Edge[] = [...boxed.values()].flatMap((group) =>
    group.users.map((user) => ({
      from: user,
      to: group.element,
      kind: "uses" as const,
      via: "ref" as const,
      confidence: "high" as const,
      evidence: group.evidence.get(user) ?? [],
    })),
  );
  const shield = (element: Element, stackPath: string): Element =>
    boxed.has(full({ stackPath } as Folded, element.path))
      ? { ...element, kind: "security", icon: "bootstrap:shield-lock" }
      : element;
  return {
    stacks: folded.map((each) => ({
      ...each,
      elements: each.elements
        .filter((element) => !rewired.has(full(each, element.path)))
        .map((element) => shield(element, each.stackPath)),
    })),
    edges: [...expanded, ...membership],
    decisions: decisions.sort(compare),
  };
}
