import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";
import { explainIndexOf } from "../src/core/index.js";
import type { GenerateInput } from "../src/core/index.js";
import type { Json } from "../src/core/ir.js";
import { must } from "../src/core/must.js";
import { att, out, ref, res } from "./drawn.js";
import { logicalPart, multiStackAssembly, stagedAssembly } from "./helpers.js";
import type { TestResource, TestStack } from "./helpers.js";
import { generate } from "./output-contract.js";
import { relations } from "./relations.js";

const groupIds = (ids: readonly string[]): Json => ids.map((id) => att(id, "GroupId"));

const GROUPS = 4;
const CONSTRUCTS = GROUPS + 2;
/**
 * Constructs 0 to `GROUPS - 1` each hold a security group and a network interface, the rest a
 * function. `uses[user]` lists the groups that a construct's interface or function uses.
 */
interface StageSpec {
  readonly here: readonly boolean[];
  readonly uses: readonly (readonly number[])[];
}
const stageArb: fc.Arbitrary<StageSpec> = fc.record({
  here: fc.array(
    // Shrinks towards a construct that is there.
    fc.boolean().map((absent) => !absent),
    { minLength: GROUPS, maxLength: GROUPS },
  ),
  uses: fc.array(fc.subarray([...Array(GROUPS).keys()], { maxLength: 2 }), {
    minLength: CONSTRUCTS,
    maxLength: CONSTRUCTS,
  }),
});
const everywhere = Array.from({ length: GROUPS }, () => true);

/** Each group that `stage` has → the other constructs that use it there. */
const usersIn = ({ here, uses }: StageSpec) =>
  new Map(
    [...Array(GROUPS).keys()]
      .filter((group) => here[group])
      .map((group) => [
        group,
        [...uses.keys()].filter(
          (user) => user !== group && here[user] !== false && must(uses[user]).includes(group),
        ),
      ]),
  );

const stackOf = ({ here, uses }: StageSpec, names: readonly string[]): TestStack => ({
  resources: Object.fromEntries(
    uses.flatMap((used, i): [string, TestResource][] => {
      if (here[i] === false) return [];
      const groups = groupIds(used.filter((group) => here[group]).map((group) => `G${group}`));
      const name = must(names[i]);
      if (i >= GROUPS)
        return [
          [
            `F${i}`,
            res("AWS::Lambda::Function", `${name}/Resource`, {
              VpcConfig: { SecurityGroupIds: groups },
            }),
          ],
        ];
      return [
        [`G${i}`, res("AWS::EC2::SecurityGroup", `${name}/Resource`)],
        [`E${i}`, res("AWS::EC2::NetworkInterface", `${name}/Eni`, { GroupSet: groups })],
      ];
    }),
  ),
});

/** Each group → the construct whose element it ends up in, its own when it stays a box. */
function owners(input: GenerateInput, names: readonly string[]): Map<number, number> {
  const found = new Map<number, number>();
  for (const { logicalId, fate } of explainIndexOf(input).resources) {
    if (!logicalId.startsWith("G") || fate.drawn !== "element") continue;
    const group = Number(logicalId.slice(1));
    const owner = names.indexOf(fate.element.slice("App/".length));
    expect(found.get(group) ?? owner).toBe(owner);
    found.set(group, owner);
  }
  return found;
}

describe("names and order", () => {
  it("INV-19 and INV-50: security groups fold alike whatever the constructs are called and whichever Stage comes first, each exactly when every Stage gives it one owner, except that one that leads into a cycle may stay", async () => {
    const names = ["A", "B", "C", "D", "E", "F"];
    const neverSettles: StageSpec = { here: everywhere, uses: [[3], [0, 3], [1], [1, 2], [], []] };
    // Issue #375: one pass in path order tried group 0 before group 1 folded, so group 0 stayed a box.
    const foldsInSteps: StageSpec[] = [
      { here: everywhere, uses: [[], [0], [1], [], [], []] },
      { here: everywhere, uses: [[], [], [0, 1], [], [2], []] },
    ];
    await fc.assert(
      fc.property(
        fc.array(stageArb, { minLength: 1, maxLength: 3 }),
        fc.shuffledSubarray(names, { minLength: CONSTRUCTS }),
        (stages, renamed) => {
          const input = (specs: readonly StageSpec[], ids: readonly string[]) =>
            stagedAssembly(
              Object.fromEntries(
                specs.map((spec, i) => [`Stage${i}`, { App: stackOf(spec, ids) }]),
              ),
            );
          const owner = owners(input(stages, names), names);
          expect(owners(input(stages, renamed), renamed)).toEqual(owner);
          expect(owners(input(stages.toReversed(), names), names)).toEqual(owner);

          const users = stages.map(usersIn);
          const end = (construct: number) => owner.get(construct) ?? construct;
          const leadsToCycle = (group: number, path: readonly number[] = []): boolean =>
            path.includes(group) ||
            users.some((each) =>
              (each.get(group) ?? []).some((user) => leadsToCycle(user, [...path, group])),
            );
          for (const [group, into] of owner) {
            const ends = users.flatMap((each) => {
              const mine = each.get(group);
              return mine === undefined ? [] : [[...new Set(mine.map(end))]];
            });
            const [only] = must(ends[0]);
            const agreed = ends.every((each) => each.length === 1 && each[0] === only);
            if (into !== group) {
              expect(ends).toEqual(ends.map(() => [into]));
              expect(end(into)).toBe(into);
            } else if (!leadsToCycle(group)) expect(agreed).toBe(false);
          }
        },
      ),
      {
        examples: [
          [foldsInSteps, ["C", "B", "A", "D", "E", "F"]],
          [[neverSettles], ["D", "C", "B", "A", "F", "E"]],
          [[neverSettles, { here: everywhere, uses: [[], [], [], [], [0], [1]] }], names],
        ],
      },
    );
  });

  it("INV-22: a value passed through Parameters and Outputs resolves exactly when all that it names is one element, whatever the nested stacks are called", async () => {
    /** The parent's G1 and G2 and each nested stack's G, written where each value may name them. */
    const valuesArb = fc.record({
      p1: fc.subarray(["1", "2", "o1", "o2"]),
      p2: fc.subarray(["1", "2", "o1", "o2"]),
      o1: fc.subarray(["g1", "p1"]),
      o2: fc.subarray(["g2", "p2"]),
    });
    type Values = typeof valuesArb extends fc.Arbitrary<infer T> ? T : never;
    const reach = (
      values: Values,
      key: string,
      path: readonly string[] = [],
    ): string[] | "cycle" => {
      if (path.includes(key)) return "cycle";
      if (!(key in values)) return [key];
      const inner = values[key as keyof Values].map((each) => reach(values, each, [...path, key]));
      return inner.includes("cycle") ? "cycle" : [...new Set(inner.flat())];
    };
    const acyclicArb = valuesArb.filter((values) =>
      Object.keys(values).every((key) => reach(values, key) !== "cycle"),
    );
    const draw = (values: Values, type: string, names: readonly [string, string]) => {
      const written: Readonly<Record<string, Json>> = {
        1: ref("G1"),
        2: ref("G2"),
        g1: ref("G"),
        g2: ref("G"),
        p1: ref("P"),
        p2: ref("P"),
        o1: out(names[0], "O"),
        o2: out(names[1], "O"),
      };
      const write = (key: string): Json => must(written[key]);
      const join = (keys: readonly string[]): Json => ({ "Fn::Join": [",", keys.map(write)] });
      const target = (path: string) => res(type, `${path}/Resource`);
      const nested = (i: 1 | 2) => ({
        resources: {
          G: target("G"),
          User:
            type === "AWS::SNS::Topic"
              ? res("AWS::CloudWatch::Alarm", "User/Resource", {
                  AlarmActions: { "Fn::Split": [",", ref("P")] },
                })
              : res("AWS::Lambda::Function", "User/Resource", {
                  VpcConfig: { SecurityGroupIds: { "Fn::Split": [",", ref("P")] } },
                }),
        },
        parameters: { P: join(values[`p${i}`]) },
        outputs: { O: { Value: join(values[`o${i}`]) } },
      });
      return multiStackAssembly({
        S: {
          resources: { G1: target("G1"), G2: target("G2") },
          nested: { [names[0]]: nested(1), [names[1]]: nested(2) },
        },
      });
    };
    await fc.assert(
      fc.property(acyclicArb, (values) => {
        const named = ([1, 2] as const).map((i) => reach(values, `p${i}`) as string[]);
        for (const names of [
          ["M", "N"],
          ["N", "M"],
        ] as const) {
          const [first, second] = [names[0].toLowerCase(), names[1].toLowerCase()];
          const element: Record<string, string> = {
            1: "g1",
            2: "g2",
            g1: `${first}G`,
            g2: `${second}G`,
          };
          const single = named.flatMap((each, i) => {
            const [only, ...others] = each;
            return only === undefined || others.length > 0
              ? []
              : [{ from: `${[first, second][i]}User`, to: must(element[only]), only }];
          });
          const topics = generate(draw(values, "AWS::SNS::Topic", names));
          expect(relations(topics.model).map(({ from, to }) => `${from} ${to}`)).toEqual(
            single.map(({ from, to }) => `${from} ${to}`).sort(),
          );
          // A group that one user names folds into it, one that both name is drawn with an arrow of each.
          const { model } = generate(draw(values, "AWS::EC2::SecurityGroup", names));
          const usersOf = (key: string) => single.filter(({ only }) => only === key).length;
          expect([...model.matchAll(/^ {4}(\w+) = security /gm)].map(([, id]) => id)).toEqual(
            Object.keys(element)
              .filter((key) => usersOf(key) !== 1)
              .map((key) => must(element[key]))
              .sort(),
          );
          expect(relations(model).map(({ from, to }) => `${from} ${to}`)).toEqual(
            single
              .filter(({ only }) => usersOf(only) === 2)
              .map(({ from, to }) => `${from} ${to}`)
              .sort(),
          );
        }
      }),
    );
  });

  it("INV-21: relations of one direction from several properties draw the same whichever Stage holds each property, and as one stack with all of them", async () => {
    // One topic stands for every target, so that each resource has two relations of one direction.
    const RESOURCES: Readonly<
      Record<string, { readonly type: string; readonly properties: Readonly<Record<string, Json>> }>
    > = {
      Alarm: {
        type: "AWS::CloudWatch::Alarm",
        properties: {
          AlarmActions: [ref("Topic")],
          Dimensions: [{ Name: "TopicName", Value: att("Topic", "TopicName") }],
        },
      },
      Queue: {
        type: "AWS::SQS::Queue",
        properties: {
          KmsMasterKeyId: att("Topic"),
          RedrivePolicy: { deadLetterTargetArn: att("Topic") },
        },
      },
      Group: {
        type: "AWS::CodeDeploy::DeploymentGroup",
        properties: {
          ECSServices: [{ ServiceName: ref("Topic") }],
          LoadBalancerInfo: { TargetGroupInfoList: [{ Name: ref("Topic") }] },
        },
      },
    };
    const all = Object.entries(RESOURCES).flatMap(([id, { properties }]) =>
      Object.keys(properties).map((key) => `${id}.${key}`),
    );
    const app = (held: readonly string[]): Record<string, TestStack> => ({
      S: {
        resources: {
          Topic: res("AWS::SNS::Topic", "Topic/Resource"),
          ...Object.fromEntries(
            Object.entries(RESOURCES).map(([id, { type, properties }]) => [
              id,
              res(
                type,
                `${id}/Resource`,
                Object.fromEntries(
                  Object.entries(properties).filter(([key]) => held.includes(`${id}.${key}`)),
                ),
              ),
            ]),
          ),
        },
      },
    });
    const logical = (input: GenerateInput) => {
      const { model, warnings } = generate(input);
      return { model: logicalPart(model), warnings };
    };
    await fc.assert(
      fc.property(fc.array(fc.subarray(all), { minLength: 1, maxLength: 3 }), (stages) => {
        const staged = (held: readonly (readonly string[])[]) =>
          logical(
            stagedAssembly(Object.fromEntries(held.map((each, i) => [`Stage${i}`, app(each)]))),
          );
        const together = logical(
          multiStackAssembly(app(all.filter((key) => stages.some((held) => held.includes(key))))),
        );
        expect(staged(stages)).toEqual(together);
        expect(staged(stages.toReversed())).toEqual(together);
      }),
    );
  });
});
