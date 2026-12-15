import { compare } from "./compare.js";

/** The boxes that LikeC4 draws as leaves in a view, and the arrows between them, by full id. */
export interface ViewGraph {
  readonly nodes: readonly string[];
  readonly edges: readonly (readonly [from: string, to: string])[];
}

/** Boxes that a `rank` rule moves out of their row: to the bottom (`sink`) or the top (`source`). */
export interface RowSplit {
  readonly rank: "sink" | "source";
  readonly ids: readonly string[];
}

/** The fewest boxes in a row that `splitRow` splits in two. */
export const MIN_ROW = 5;

/**
 * Rows by the longest path of arrows into each box, with the boxes of a cycle in one row; a box with
 * no arrow is in none. When the top or the bottom row, below a top row, has MIN_ROW or more boxes,
 * the latter half of the larger one (the top one on a tie) by id moves to the other end.
 */
export function splitRow({ nodes, edges }: ViewGraph): RowSplit | undefined {
  const boxes = new Set(nodes);
  const next = new Map<string, Set<string>>();
  const arrows = edges.filter(([from, to]) => from !== to && boxes.has(from) && boxes.has(to));
  for (const [from, to] of arrows) {
    next.set(from, (next.get(from) ?? new Set()).add(to));
    next.set(to, next.get(to) ?? new Set());
  }
  const reach = new Map<string, ReadonlySet<string>>();
  for (const id of next.keys()) {
    const seen = new Set([id]);
    for (const at of seen) for (const to of next.get(at) as Set<string>) seen.add(to);
    reach.set(id, seen);
  }
  const rows = new Map<string, number>();
  const rowOf = (id: string): number => {
    const known = rows.get(id);
    if (known !== undefined) return known;
    const cycle = [...(reach.get(id) as ReadonlySet<string>)].filter((other) =>
      (reach.get(other) as ReadonlySet<string>).has(id),
    );
    const row = Math.max(
      0,
      ...arrows
        .filter(([from, to]) => cycle.includes(to) && !cycle.includes(from))
        .map(([from]) => rowOf(from) + 1),
    );
    for (const member of cycle) rows.set(member, row);
    return row;
  };
  const ids = [...next.keys()].sort(compare);
  const bottom = Math.max(0, ...ids.map(rowOf));
  if (bottom === 0) return undefined;
  const top = ids.filter((id) => rowOf(id) === 0);
  const low = ids.filter((id) => rowOf(id) === bottom);
  const [rank, row] =
    low.length > top.length ? (["source", low] as const) : (["sink", top] as const);
  return row.length < MIN_ROW ? undefined : { rank, ids: row.slice(Math.ceil(row.length / 2)) };
}
