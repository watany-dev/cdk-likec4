import { join } from "node:path";
import { LikeC4 } from "likec4";
import { describe, expect, it } from "vite-plus/test";
import { FIXTURE_NAMES } from "../fixtures/fixtures.js";
import type { Folded } from "../src/core/fold.js";
import { constructPath } from "../src/core/ir.js";
import type { Edge } from "../src/core/ir.js";
import type { ElementKind } from "../src/core/registry.js";
import { emitText } from "./helpers.js";
import { drawnViews } from "./likec4-rows.js";

const TIGHT = { direction: "TB", rankSep: 90, nodeSep: 50 };

function stack(path: string, elements: Record<string, ElementKind>): Folded {
  return {
    stackPath: constructPath(path),
    elements: Object.entries(elements).map(([element, kind]) => ({
      path: constructPath(element),
      primaryType: "T",
      kind,
      icon: undefined,
      cfnTypes: [],
    })),
    absorbedBy: new Map(),
  };
}

const edge = (from: string, to: string): Edge => ({
  from: constructPath(from),
  to: constructPath(to),
  kind: "write",
  via: "ref",
  confidence: "high",
  evidence: ["R: T"],
});

async function drawn(text: string) {
  const likec4 = await LikeC4.fromSource(text);
  try {
    return { errors: likec4.getErrors(), views: await drawnViews(likec4) };
  } finally {
    await likec4.dispose();
  }
}

describe("rank rules agree with what LikeC4 draws", () => {
  it("in every element view of the fixture goldens, with tighter spacing", async () => {
    const ranked: string[] = [];
    for (const name of FIXTURE_NAMES) {
      const likec4 = await LikeC4.fromWorkspace(join("fixtures", name, "expected"));
      try {
        for (const view of await drawnViews(likec4)) {
          expect([name, view.id, view.ranks]).toEqual([name, view.id, view.expected]);
          expect(view.autoLayout).toEqual(TIGHT);
          if (view.ranks.length > 0) ranked.push(`${name}/${view.id}`);
        }
      } finally {
        await likec4.dispose();
      }
    }
    expect(ranked).toEqual([
      "custom-resources/internals",
      "ec2-autoscaling/index",
      "stage-variants/index",
    ]);
  }, 120000);

  it("moves 3 of 6 alarms into one topic below it in the alarms view", async () => {
    const alarms = ["A0", "A1", "A2", "A3", "A4", "A5"];
    const text = emitText(
      [stack("App", { Topic: "topic", ...Object.fromEntries(alarms.map((a) => [a, "alarm"])) })],
      alarms.map((alarm) => edge(`App/${alarm}`, "App/Topic")),
    );
    expect(text).toContain(
      [
        "  view alarms of app {",
        "    title 'Alarms'",
        "    include app.* where kind is alarm",
        "    include app.* -> * where source.kind is alarm",
        "    include * -> app.* where target.kind is alarm",
        "    rank sink {",
        "      app.a3,",
        "      app.a4,",
        "      app.a5",
        "    }",
        "    autoLayout TopBottom 90 50",
        "  }",
      ].join("\n"),
    );
    const { errors, views } = await drawn(text);
    expect(errors).toEqual([]);
    const view = views.find(({ id }) => id === "alarms");
    expect(view?.ranks).toEqual([{ type: "sink", nodes: ["app.a3", "app.a4", "app.a5"] }]);
    expect(view?.ranks).toEqual(view?.expected);
    expect(view?.leaves).toEqual(expect.arrayContaining(["app.a3", "app.a4", "app.a5"]));
  }, 60000);

  it("moves 3 of 6 buckets that one function writes to above it in the module's view", async () => {
    const buckets = ["B0", "B1", "B2", "B3", "B4", "B5"];
    const text = emitText(
      [stack("App", { Fn: "function", ...Object.fromEntries(buckets.map((b) => [b, "bucket"])) })],
      buckets.map((bucket) => edge("App/Fn", `App/${bucket}`)),
    );
    const { errors, views } = await drawn(text);
    expect(errors).toEqual([]);
    expect(views.map(({ id, ranks }) => [id, ranks])).toEqual([
      ["index", [{ type: "source", nodes: ["app.b3", "app.b4", "app.b5"] }]],
    ]);
    expect(views[0]?.ranks).toEqual(views[0]?.expected);
  }, 60000);

  it("moves the boxes of 5 stacks that relate to a sixth in the index view", async () => {
    const callers = ["Api", "Batch", "Cron", "Etl", "Web"];
    const text = emitText(
      [
        ...callers.map((caller) => stack(caller, { Fn: "function" })),
        stack("Data", { Table: "database" }),
      ],
      callers.map((caller) => edge(`${caller}/Fn`, "Data/Table")),
    );
    const { errors, views } = await drawn(text);
    expect(errors).toEqual([]);
    const index = views.find(({ id }) => id === "index");
    expect(index?.ranks).toEqual([{ type: "sink", nodes: ["etl", "web"] }]);
    expect(index?.ranks).toEqual(index?.expected);
  }, 60000);

  it("leaves out ids that LikeC4 cannot resolve in a rank rule", async () => {
    const buckets = ["1", "2", "3", "4", "5", "6"];
    const text = emitText(
      [stack("App", { Fn: "function", ...Object.fromEntries(buckets.map((b) => [b, "bucket"])) })],
      buckets.map((bucket) => edge("App/Fn", `App/${bucket}`)),
    );
    expect(text).not.toContain("rank ");
    const { errors, views } = await drawn(text);
    expect(errors).toEqual([]);
    expect(views.map(({ ranks }) => ranks)).toEqual([[]]);
  }, 60000);
});
