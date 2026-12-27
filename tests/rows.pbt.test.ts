import * as fc from "fast-check";
import { LikeC4 } from "likec4";
import { describe, expect, it } from "vite-plus/test";
import { compare } from "../src/core/compare.js";
import { constructPath } from "../src/core/ir.js";
import type { Edge } from "../src/core/ir.js";
import type { ElementKind } from "../src/core/registry.js";
import { splitRow } from "../src/core/rows.js";
import type { ViewGraph } from "../src/core/rows.js";
import { emitText } from "./helpers.js";
import { drawnViews } from "./likec4-rows.js";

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

// "9Ops" makes the module id _9Ops, which a rank rule still resolves.
const STACKS = ["9Ops", "Api", "Data"];
const KINDS: readonly ElementKind[] = ["function", "bucket", "topic", "alarm", "key", "internal"];

/** A relation end: an element, a container or a stack, by its construct path. */
interface End {
  readonly path: string;
  readonly kind?: ElementKind;
}

const placeArb = {
  stack: fc.constantFrom(...STACKS),
  container: fc.constantFrom(undefined, "Box", "Crate"),
  kind: fc.constantFrom(...KINDS),
};

/**
 * Up to three stacks of elements, some in containers, with relations between elements, containers
 * and, as the target of an element of no split kind, stacks. A fan is 5 to 8 elements of one kind
 * in one place, each with a relation into or out of one end, as alarms into a topic.
 */
const modelArb = fc
  .tuple(
    fc.array(fc.record(placeArb), { maxLength: 10 }),
    fc.array(fc.record({ ...placeArb, size: fc.integer({ min: 5, max: 8 }), into: fc.boolean() }), {
      minLength: 1,
      maxLength: 2,
    }),
  )
  .chain(([singles, fans]) => {
    const elements = [
      ...singles.map((place) => ({ ...place, fan: undefined })),
      ...fans.flatMap((place, fan) =>
        Array.from({ length: place.size }, () => ({ ...place, fan })),
      ),
    ].map(({ stack, container, kind, fan }, index) => ({
      stack,
      kind,
      fan,
      path: container === undefined ? `E${index}` : `${container}/E${index}`,
    }));
    const stacks = [...new Set(elements.map(({ stack }) => stack))].sort(compare);
    const containers = new Map(
      stacks.map((stack) => [
        stack,
        [
          ...new Set(
            elements
              .filter((element) => element.stack === stack && element.path.includes("/"))
              .map(({ path }) => path.split("/")[0] as string),
          ),
        ],
      ]),
    );
    const ends: readonly End[] = [
      ...elements.map(({ stack, path, kind }) => ({ path: `${stack}/${path}`, kind })),
      ...[...containers].flatMap(([stack, names]) =>
        names.map((name) => ({ path: `${stack}/${name}` })),
      ),
      ...stacks.map((stack) => ({ path: stack })),
    ];
    const inside = (a: string, b: string) => a === b || a.startsWith(`${b}/`);
    const valid = ([source, target]: readonly [End, End]) =>
      !inside(source.path, target.path) &&
      !inside(target.path, source.path) &&
      source.path.includes("/") &&
      (target.path.includes("/") ||
        (source.kind !== undefined && !["alarm", "key", "internal"].includes(source.kind)));
    const end = fc.constantFrom(...ends);
    return fc
      .tuple(fc.array(fc.tuple(end, end), { maxLength: 8 }), fc.tuple(...fans.map(() => end)))
      .map(([random, hubs]) => ({
        stacks: stacks.map((stack) => ({
          stackPath: constructPath(stack),
          elements: elements
            .filter((element) => element.stack === stack)
            .map(({ path, kind }) => ({
              path: constructPath(path),
              primaryType: "T",
              kind,
              icon: undefined,
              cfnTypes: [],
            })),
          absorbedBy: new Map(),
          containers: (containers.get(stack) as string[]).map((name) => constructPath(name)),
        })),
        edges: [
          ...random,
          ...elements.flatMap(({ fan }, index): (readonly [End, End])[] => {
            if (fan === undefined) return [];
            const [member, hub] = [ends[index], hubs[fan]] as [End, End];
            return [(fans[fan] as { into: boolean }).into ? [member, hub] : [hub, member]];
          }),
        ]
          .filter(valid)
          .map(([source, target]): Edge => ({
            from: constructPath(source.path),
            to: constructPath(target.path),
            kind: "write",
            via: "ref",
            confidence: "high",
            evidence: ["R: T"],
          })),
      }));
  });

const LIKEC4_RUNS_DIVISOR = 10;

const shuffled = <T>(items: readonly T[]) =>
  fc.shuffledSubarray([...items], { minLength: items.length, maxLength: items.length });

describe("splitRow", () => {
  it("INV-52: moves the latter half by id of the larger of the top and the bottom row (top on a tie) of 5 or more boxes, else nothing", async () => {
    await fc.assert(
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

  it("INV-52: the result does not depend on the order of boxes and arrows, nor on repeated arrows and arrows from a box to itself", async () => {
    await fc.assert(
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

  it("INV-52: the rank rule of every element view that emit writes is the one that splitRow makes of the boxes and arrows LikeC4 draws there", async () => {
    const numRuns = Math.ceil((fc.readConfigureGlobal().numRuns ?? 100) / LIKEC4_RUNS_DIVISOR);
    await fc.assert(
      fc.property(modelArb, async ({ stacks, edges }) => {
        const likec4 = await LikeC4.fromSource(emitText(stacks, edges));
        try {
          expect(likec4.getErrors()).toEqual([]);
          for (const view of await drawnViews(likec4))
            expect([view.id, view.ranks]).toEqual([view.id, view.expected]);
        } finally {
          await likec4.dispose();
        }
      }),
      { numRuns },
    );
  }, 120000);
});
