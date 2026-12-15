import type { LikeC4 } from "likec4";
import { compare } from "../src/core/compare.js";
import { splitRow } from "../src/core/rows.js";

/** An element view as LikeC4 computes it: its `rank` rules, its autoLayout, and what it draws. */
export interface DrawnView {
  readonly id: string;
  readonly ranks: readonly { readonly type: string; readonly nodes: readonly string[] }[];
  readonly autoLayout: unknown;
  /** The boxes with no box inside, and the arrows between two of them. */
  readonly leaves: readonly string[];
  readonly arrows: readonly (readonly [string, string])[];
  /** The rank rule that `splitRow` makes of the leaves and arrows, as LikeC4 holds one. */
  readonly expected: readonly { readonly type: string; readonly nodes: readonly string[] }[];
}

/** The element views of a LikeC4 workspace, each with the rank rule that its drawing calls for. */
export async function drawnViews(likec4: LikeC4): Promise<DrawnView[]> {
  const model = await likec4.computedModel();
  return [...model.views()].flatMap((view) => {
    const computed = view.$view;
    if (computed._type !== "element") return [];
    const leaves = computed.nodes
      .filter((node) => node.children.length === 0 && node.kind !== "@group")
      .map((node) => String(node.id));
    const arrows = computed.edges
      .map((edge) => [String(edge.source), String(edge.target)] as const)
      .filter((arrow) => arrow.every((end) => leaves.includes(end)));
    const split = splitRow({ nodes: leaves, edges: arrows });
    // LikeC4 cannot resolve an id with a segment that starts with _ and a digit after a dot.
    const movable = split?.ids.filter((id) => !/\._[0-9]/.test(id)) ?? [];
    return [
      {
        id: String(computed.id),
        // LikeC4 lists the nodes of a rank in its own order.
        ranks: (computed.ranks ?? []).map(({ type, nodes }) => ({
          type,
          nodes: nodes.map(String).sort(compare),
        })),
        autoLayout: computed.autoLayout,
        leaves,
        arrows,
        expected:
          split === undefined || movable.length === 0 ? [] : [{ type: split.rank, nodes: movable }],
      },
    ];
  });
}
