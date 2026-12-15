import { describe, expect, it } from "vite-plus/test";
import { splitRow } from "../src/core/rows.js";

const ids = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, index) => `${prefix}${index}`);

describe("splitRow", () => {
  it("moves the latter half by id of a top row of 5 or more boxes to the bottom", () => {
    const alarms = ids("alarm", 10);
    expect(
      splitRow({ nodes: [...alarms, "topic"], edges: alarms.map((id) => [id, "topic"]) }),
    ).toEqual({ rank: "sink", ids: ["alarm5", "alarm6", "alarm7", "alarm8", "alarm9"] });
  });

  it("keeps the larger half in place when the row is odd", () => {
    const alarms = ["e", "a", "d", "b", "c"];
    expect(
      splitRow({ nodes: [...alarms, "topic"], edges: alarms.map((id) => [id, "topic"]) }),
    ).toEqual({ rank: "sink", ids: ["d", "e"] });
  });

  it("moves the latter half of a bottom row of 5 or more boxes to the top", () => {
    const buckets = ids("bucket", 6);
    expect(splitRow({ nodes: ["fn", ...buckets], edges: buckets.map((id) => ["fn", id]) })).toEqual(
      { rank: "source", ids: ["bucket3", "bucket4", "bucket5"] },
    );
  });

  it("leaves rows of 4 boxes, and a middle row of any size, alone", () => {
    const four = ids("a", 4);
    expect(splitRow({ nodes: [...four, "t"], edges: four.map((id) => [id, "t"]) })).toBe(undefined);
    const middle = ids("m", 8);
    expect(
      splitRow({
        nodes: ["top", ...middle, "bottom"],
        edges: middle.flatMap((id) => [
          ["top", id],
          [id, "bottom"],
        ]),
      }),
    ).toBe(undefined);
  });

  it("takes the larger of the top and the bottom row, and the top one on a tie", () => {
    const hub = (top: number, bottom: number) =>
      splitRow({
        nodes: [...ids("in", top), "hub", ...ids("out", bottom)],
        edges: [
          ...ids("in", top).map((id) => [id, "hub"] as const),
          ...ids("out", bottom).map((id) => ["hub", id] as const),
        ],
      });
    expect(hub(5, 6)).toEqual({ rank: "source", ids: ["out3", "out4", "out5"] });
    expect(hub(6, 5)).toEqual({ rank: "sink", ids: ["in3", "in4", "in5"] });
    expect(hub(5, 5)).toEqual({ rank: "sink", ids: ["in3", "in4"] });
    expect(hub(4, 5)).toEqual({ rank: "source", ids: ["out3", "out4"] });
  });

  it("counts only boxes with an arrow, and arrows between two different boxes of the view", () => {
    const sources = ids("s", 5);
    const edges = sources.map((id) => [id, "t"] as const);
    expect(splitRow({ nodes: [...sources, "t", ...ids("lone", 9)], edges })).toEqual({
      rank: "sink",
      ids: ["s3", "s4"],
    });
    expect(
      splitRow({
        nodes: [...sources.slice(1), "t", "x"],
        edges: [...edges, ["x", "x"], ["x", "x"], ["s1", "t"], ["s1", "y"]],
      }),
    ).toBe(undefined);
  });

  it("puts the boxes of a cycle in one row, below the boxes with arrows into the cycle", () => {
    const sources = ids("s", 5);
    // s* -> a <-> b -> c: the cycle is one row, so c is in the third row and the sources stay first.
    expect(
      splitRow({
        nodes: [...sources, "a", "b", "c"],
        edges: [...sources.map((id) => [id, "a"] as const), ["a", "b"], ["b", "a"], ["b", "c"]],
      }),
    ).toEqual({ rank: "sink", ids: ["s3", "s4"] });
    // x -> b <-> a, and the sinks hang off a and b: a shares the second row with b, though no arrow
    // from outside the cycle goes into a, so all the sinks are the third row.
    expect(
      splitRow({
        nodes: ["x", "a", "b", ...ids("t", 5)],
        edges: [
          ["x", "b"],
          ["a", "b"],
          ["b", "a"],
          ["a", "t0"],
          ["a", "t1"],
          ["a", "t2"],
          ["b", "t3"],
          ["b", "t4"],
        ],
      }),
    ).toEqual({ rank: "source", ids: ["t3", "t4"] });
  });

  it("splits nothing when every box is in one cycle", () => {
    const ring = ids("r", 6);
    expect(
      splitRow({
        nodes: ring,
        edges: ring.map((id, index) => [id, ring[(index + 1) % ring.length] as string]),
      }),
    ).toBe(undefined);
  });

  it("splits nothing without arrows", () => {
    expect(splitRow({ nodes: ids("n", 9), edges: [] })).toBe(undefined);
  });
});
