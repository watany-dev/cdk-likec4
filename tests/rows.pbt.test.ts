import fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";
import { compare } from "../src/core/compare.js";
import { splitRow } from "../src/core/rows.js";
import type { ViewGraph } from "../src/core/rows.js";

type Arrow = readonly [string, string];

/**
 * The rows of a view, worked out apart from `splitRow`: a closure by Floyd-Warshall, then rows peeled
 * from the top, each taking the boxes whose cycle no box left outside it has an arrow into.
 */
function rowsOf({ nodes, edges }: ViewGraph): string[][] {
  const arrows = edges.filter(
    ([from, to]) => from !== to && nodes.includes(from) && nodes.includes(to),
  );
  const ids = [...new Set(arrows.flat())];
  const reaches = new Set(arrows.map(([from, to]) => `${from}>${to}`));
  for (const via of ids)
    for (const from of ids)
      for (const to of ids)
        if (reaches.has(`${from}>${via}`) && reaches.has(`${via}>${to}`))
          reaches.add(`${from}>${to}`);
  const cycle = (id: string) =>
    ids.filter(
      (other) => other === id || (reaches.has(`${id}>${other}`) && reaches.has(`${other}>${id}`)),
    );
  const rows: string[][] = [];
  let left = ids;
  while (left.length > 0) {
    const row = left.filter((id) =>
      arrows.every(
        ([from, to]) =>
          !(cycle(id).includes(to) && left.includes(from) && !cycle(id).includes(from)),
      ),
    );
    rows.push(row);
    left = left.filter((id) => !row.includes(id));
  }
  return rows;
}

const graphArb: fc.Arbitrary<ViewGraph> = fc
  .uniqueArray(fc.stringMatching(/^[a-z][a-z0-9]{0,2}$/), { minLength: 1, maxLength: 14 })
  .chain((nodes) => {
    const id = fc.constantFrom(...nodes, "ghost");
    // Fans into or out of a few boxes make rows of five or more, which random arrows seldom do.
    const fan = fc
      .tuple(
        fc.constantFrom(...nodes),
        fc.subarray(nodes, { minLength: Math.min(5, nodes.length) }),
        fc.boolean(),
      )
      .map(([hub, others, into]) =>
        others.map((other): Arrow => (into ? [other, hub] : [hub, other])),
      );
    return fc
      .tuple(
        fc.array(fc.tuple(id, id), { maxLength: 12 }),
        fc.array(fan, { minLength: 1, maxLength: 3 }),
      )
      .map(([random, fans]) => ({ nodes, edges: [...random, ...fans.flat()] }));
  });

const shuffled = <T>(items: readonly T[]) =>
  fc.shuffledSubarray([...items], { minLength: items.length, maxLength: items.length });

describe("splitRow", () => {
  it("INV-52: moves the latter half by id of the larger of the top and the bottom row (top on a tie) of 5 or more boxes, else nothing", () => {
    fc.assert(
      fc.property(graphArb, (graph) => {
        const rows = rowsOf(graph);
        const top = (rows[0] ?? []).sort(compare);
        const bottom = (rows.at(-1) ?? []).sort(compare);
        const row = bottom.length > top.length ? bottom : top;
        const expected =
          rows.length < 2 || row.length < 5
            ? undefined
            : {
                rank: row === top ? "sink" : "source",
                ids: row.slice(Math.ceil(row.length / 2)),
              };
        expect(splitRow(graph)).toEqual(expected);
      }),
    );
  });

  it("INV-52: the result does not depend on the order of boxes and arrows, nor on repeated arrows and arrows from a box to itself", () => {
    fc.assert(
      fc.property(
        graphArb.chain((graph) =>
          fc.record({
            graph: fc.constant(graph),
            nodes: shuffled(graph.nodes),
            edges: fc
              .tuple(fc.subarray([...graph.edges]), fc.subarray([...graph.nodes]))
              .chain(([repeated, loops]) =>
                shuffled([...graph.edges, ...repeated, ...loops.map((id): Arrow => [id, id])]),
              ),
          }),
        ),
        ({ graph, nodes, edges }) => {
          expect(splitRow({ nodes, edges })).toEqual(splitRow(graph));
        },
      ),
    );
  });
});
