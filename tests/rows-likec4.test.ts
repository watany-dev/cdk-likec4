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

function stack(
  path: string,
  elements: Record<string, ElementKind>,
  containers: readonly string[] = [],
): Folded & { containers: readonly ReturnType<typeof constructPath>[] } {
  return {
    stackPath: constructPath(path),
    containers: containers.map((container) => constructPath(container)),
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

  const callers = ["Api", "Batch", "Cron", "Etl", "Web"];
  const fives = ["F0", "F1", "F2", "F3", "F4"];
  const functions = Object.fromEntries(fives.map((f) => [f, "function" as const]));
  it.each([
    {
      rule: "a stack with only CDK internals draws the stacks with a relation to it",
      stacks: [
        ...callers.map((c) => stack(c, { Fn: "function" })),
        stack("Data", { H: "internal" }),
      ],
      edges: callers.map((c) => edge(`${c}/Fn`, "Data")),
      view: "data",
      rank: ["rank sink {", "  etl,", "  web", "}"],
    },
    {
      rule: "a stack with only alarms draws no stack with a relation to it",
      stacks: [...callers.map((c) => stack(c, { Fn: "function" })), stack("Data", { A: "alarm" })],
      edges: callers.map((c) => edge(`${c}/Fn`, "Data")),
      view: "data",
      rank: [],
    },
    {
      rule: "a stack with CDK internals and an alarm draws no stack with a relation to it",
      stacks: [
        ...callers.map((c) => stack(c, { Fn: "function" })),
        stack("Data", { H: "internal", A: "alarm" }),
      ],
      edges: callers.map((c) => edge(`${c}/Fn`, "Data")),
      view: "data",
      rank: [],
    },
    {
      rule: "a relation of an element of the module to another stack brings that stack in",
      stacks: [
        stack("Hub", { Fn: "function" }),
        ...callers.map((c) => stack(c, { Fn: "function" })),
      ],
      edges: callers.map((c) => edge("Hub/Fn", c)),
      view: "hub",
      rank: ["rank source {", "  etl,", "  web", "}"],
    },
    {
      rule: "a module's view draws no relation between two other stacks",
      stacks: [
        stack("Hub", { Fn: "function" }),
        ...callers.map((c) => stack(c, { Fn: "function" })),
      ],
      edges: [
        ...callers.map((c) => edge("Hub/Fn", `${c}/Fn`)),
        edge("Api/Fn", "Batch/Fn"),
        edge("Batch/Fn", "Cron/Fn"),
      ],
      view: "hub",
      rank: ["rank source {", "  etl,", "  web", "}"],
    },
    {
      rule: "an arrow into a container with an element in the view draws into no box of a row",
      stacks: [stack("App", { ...functions, "Box/Fn": "function" }, ["Box"])],
      edges: fives.map((f) => edge(`App/${f}`, "App/Box")),
      view: "index",
      rank: [],
    },
    {
      rule: "a relation into CDK internals draws as an arrow into what holds them",
      stacks: [stack("App", { ...functions, "Box/H": "internal" }, ["Box"])],
      edges: fives.map((f) => edge(`App/${f}`, "App/Box/H")),
      view: "index",
      rank: ["rank sink {", "  app.f3,", "  app.f4", "}"],
    },
    {
      rule: "an alarm takes its relations out of the module's view",
      stacks: [stack("App", { ...functions, "Box/A": "alarm" }, ["Box"])],
      edges: fives.map((f) => edge("App/Box/A", `App/${f}`)),
      view: "index",
      rank: [],
    },
    {
      rule: "the alarms view draws the relations into what feeds an alarm, and no other",
      stacks: [
        stack("App", {
          ...functions,
          Filter: "rule",
          A: "alarm",
          ...Object.fromEntries(fives.map((f) => [`X${f}`, "function"])),
          Y: "bucket",
        }),
      ],
      edges: [
        ...fives.map((f) => edge(`App/${f}`, "App/Filter")),
        edge("App/Filter", "App/A"),
        ...fives.map((f) => edge(`App/X${f}`, "App/Y")),
      ],
      view: "alarms",
      rank: ["rank sink {", "  app.f3,", "  app.f4", "}"],
    },
    {
      rule: "a split view draws a container that holds an element of the kind as a frame",
      stacks: [
        stack(
          "App",
          { "Box/K": "key", ...Object.fromEntries(fives.map((f) => [`K${f}`, "key"])) },
          ["Box"],
        ),
      ],
      edges: fives.map((f) => edge(`App/K${f}`, "App/Box")),
      view: "encryption",
      rank: [],
    },
    {
      rule: "a split view of one stack draws the relations of containers",
      stacks: [
        stack(
          "App",
          { Key: "key", ...Object.fromEntries(fives.map((f) => [`${f}/Fn`, "function"])) },
          fives,
        ),
      ],
      edges: fives.map((f) => edge(`App/${f}`, "App/Key")),
      view: "encryption",
      rank: ["rank sink {", "  app.f3,", "  app.f4", "}"],
    },
    {
      rule: "a split view of several stacks hides containers and their relations",
      stacks: [
        stack("App", Object.fromEntries(fives.map((f) => [`${f}/Fn`, "function"])), fives),
        stack("Keys", { Key: "key" }),
      ],
      edges: fives.map((f) => edge(`App/${f}`, "Keys/Key")),
      view: "encryption",
      rank: [],
    },
  ])(
    "follows LikeC4: $rule",
    async ({ stacks, edges, view, rank }) => {
      const text = emitText(stacks, edges);
      const lines = text.split("\n");
      const start = lines.findIndex((line) => new RegExp(`^ {2}view ${view}\\b`).test(line));
      const body = lines.slice(start + 1, lines.indexOf("    autoLayout TopBottom 90 50", start));
      const at = body.findIndex((line) => line.startsWith("    rank "));
      expect(at === -1 ? [] : body.slice(at)).toEqual(rank.map((line) => `    ${line}`));
      const { errors, views } = await drawn(text);
      expect(errors).toEqual([]);
      for (const each of views) expect([each.id, each.ranks]).toEqual([each.id, each.expected]);
    },
    60000,
  );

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
