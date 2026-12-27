import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";
import { joinKinds, kindFor } from "../src/core/infer-iam.js";
import { generate } from "./output-contract.js";
import type { Json } from "../src/core/ir.js";
import { multiStackAssembly, nestedStackId, stagedAssembly, logicalPart } from "./helpers.js";
import type { TestNestedStack, TestResource, TestStack } from "./helpers.js";

const arn = (id: string): Json => ({ "Fn::GetAtt": [id, "Arn"] });

/** Groups of resources that a Stage has or lacks together. Logical ids are the same in every Stage. */
const UNITS: Readonly<Record<string, Record<string, TestResource>>> = {
  fn: {
    Fn: { type: "AWS::Lambda::Function", path: "Fn/Resource", properties: { Role: arn("FnRole") } },
    FnRole: { type: "AWS::IAM::Role", path: "Fn/Role/Resource" },
  },
  queue: { Q: { type: "AWS::SQS::Queue", path: "Q/Resource" } },
  alarm: { A: { type: "AWS::CloudWatch::Alarm", path: "A/Resource" } },
  writer: {
    W: { type: "AWS::Lambda::Function", path: "W/Resource", properties: { Role: arn("WRole") } },
    WRole: { type: "AWS::IAM::Role", path: "W/Role/Resource" },
    WPolicy: {
      type: "AWS::IAM::Policy",
      path: "W/Role/Policy/Resource",
      properties: {
        Roles: [{ Ref: "WRole" }],
        PolicyDocument: {
          Statement: [{ Effect: "Allow", Action: "dynamodb:PutItem", Resource: arn("WT") }],
        },
      },
    },
    WT: { type: "AWS::DynamoDB::Table", path: "WT/Resource" },
  },
  // The function and table of writer, read by another policy of the same role.
  reader: {
    W: { type: "AWS::Lambda::Function", path: "W/Resource", properties: { Role: arn("WRole") } },
    WRole: { type: "AWS::IAM::Role", path: "W/Role/Resource" },
    WReadPolicy: {
      type: "AWS::IAM::Policy",
      path: "W/Role/ReadPolicy/Resource",
      properties: {
        Roles: [{ Ref: "WRole" }],
        PolicyDocument: {
          Statement: [{ Effect: "Allow", Action: "dynamodb:GetItem", Resource: arn("WT") }],
        },
      },
    },
    WT: { type: "AWS::DynamoDB::Table", path: "WT/Resource" },
  },
};
const UNIT_NAMES = Object.keys(UNITS);

interface Layout {
  readonly link: boolean;
  readonly inner: boolean;
  readonly product: boolean;
}

/** Api's handler and Data's exported table, by the index of the stack in STACKS. */
const LINK: readonly Pick<TestStack, "resources" | "outputs">[] = [
  {
    resources: {
      Handler: {
        type: "AWS::Lambda::Function",
        path: "Handler/Resource",
        properties: { Role: arn("HandlerRole") },
      },
      HandlerRole: { type: "AWS::IAM::Role", path: "Handler/Role/Resource" },
      HandlerPolicy: {
        type: "AWS::IAM::Policy",
        path: "Handler/Role/Policy/Resource",
        properties: {
          Roles: [{ Ref: "HandlerRole" }],
          PolicyDocument: {
            Statement: [
              {
                Effect: "Allow",
                Action: "dynamodb:PutItem",
                Resource: { "Fn::ImportValue": "Data:OrdersArn" },
              },
            ],
          },
        },
      },
    },
  },
  {
    resources: { Orders: { type: "AWS::DynamoDB::Table", path: "Orders/Resource" } },
    outputs: { OrdersArn: { Value: arn("Orders"), Export: { Name: "Data:OrdersArn" } } },
  },
];

const PRODUCT: TestStack["products"] = {
  Product: {
    path: "Product/Resource",
    versions: [{ name: "v1", url: "https://example.com/t.json" }],
  },
};
const STACKS = ["Api", "Data"];

const resourcesOf = (units: readonly string[]): Record<string, TestResource> =>
  Object.assign({}, ...units.map((unit) => UNITS[unit]));

/** Where a resource group lives: the stack's own template or a nested stack, `N/I` inside `N`. */
const PLACES = ["", "N", "M", "N/I"] as const;
type Place = (typeof PLACES)[number];

const parentOf = (place: Place): Place =>
  place === "" ? "" : (place.slice(0, Math.max(place.lastIndexOf("/"), 0)) as Place);
const covers = (outer: Place, inner: Place) =>
  outer === "" || inner === outer || inner.startsWith(`${outer}/`);

describe("Stage and nested stack invariants", () => {
  it("INV-21: Stages merge into one logical model whose elements are the union over the Stages, with the Stage left out of ids and cdkPath", async () => {
    const stagesArb = fc.uniqueArray(fc.constantFrom("Dev", "Prod", "Test"), {
      minLength: 1,
      maxLength: 3,
    });
    const unitsArb = fc.subarray(UNIT_NAMES);
    const layoutArb = fc.record({
      // Data exports a table that Api's handler writes through Fn::ImportValue, under one name in
      // every Stage.
      link: fc.boolean(),
      // Api sits in a Stage nested in this one.
      inner: fc.boolean(),
      // Data has a Service Catalog product whose only version is a URL, which is not drawn.
      product: fc.boolean(),
    });
    await fc.assert(
      fc.property(
        stagesArb.chain((stages) =>
          fc.tuple(
            fc.constant(stages),
            fc.array(fc.tuple(unitsArb, unitsArb, layoutArb), {
              minLength: stages.length,
              maxLength: stages.length,
            }),
          ),
        ),
        ([stages, byStage]) => {
          const stack = (k: number, units: readonly string[], layout: Layout): TestStack => {
            const link = LINK[k] as Pick<TestStack, "resources" | "outputs">;
            return {
              resources: { ...resourcesOf(units), ...(layout.link ? link.resources : {}) },
              ...(layout.link && link.outputs !== undefined ? { outputs: link.outputs } : {}),
              ...(k === 1 && layout.product
                ? { products: PRODUCT as NonNullable<typeof PRODUCT> }
                : {}),
            };
          };
          const staged = stagedAssembly(
            Object.fromEntries(
              stages.flatMap((stage, s) => {
                const [api, data, layout] = byStage[s] as [string[], string[], Layout];
                const stacks = [stack(0, api, layout), stack(1, data, layout)];
                return layout.inner
                  ? [
                      [stage, { Data: stacks[1] as TestStack }],
                      [`${stage}/Inner`, { Api: stacks[0] as TestStack }],
                    ]
                  : [[stage, { Api: stacks[0] as TestStack, Data: stacks[1] as TestStack }]];
              }),
            ),
          );
          const any = (test: (each: [string[], string[], Layout]) => boolean) =>
            byStage.some((each) => test(each as [string[], string[], Layout]));
          const union = multiStackAssembly(
            Object.fromEntries(
              STACKS.map((name, k) => [
                name,
                stack(
                  k,
                  UNIT_NAMES.filter((unit) => any((each) => (each[k] as string[]).includes(unit))),
                  {
                    link: any(([, , { link }]) => link),
                    inner: false,
                    product: any(([, , { product }]) => product),
                  },
                ),
              ]),
            ),
          );
          const result = generate(staged);
          const plain = generate(union);
          expect({ ...result, model: logicalPart(result.model) }).toEqual({
            ...plain,
            model: logicalPart(plain.model),
          });
          const shown = [logicalPart(result.model), ...result.warnings].join("\n");
          for (const stage of stages) expect(shown).not.toMatch(new RegExp(`\\b${stage}/`));
        },
      ),
    );
  });

  it("INV-21: IAM relations of one direction from two Stages join into the kind of all their actions", async () => {
    const actions = fc.subarray([
      "lambda:InvokeFunction",
      "lambda:GetFunction",
      "sns:Publish",
      "sns:GetTopicAttributes",
      "s3:GetObject",
      "s3:PutObject",
      "kms:Decrypt",
    ]);
    await fc.assert(
      fc.property(actions, actions, (a, b) => {
        expect(joinKinds(kindFor(a), kindFor(b))).toBe(kindFor([...a, ...b]));
      }),
    );
  });

  it("INV-22: a nested stack's resources, a NestedStack subclass's too, fold into its parent's module as if its construct were plain, and references through Parameters and Outputs resolve like direct ones, a custom resource named by Ref included", async () => {
    const placesArb = fc.record({
      fn: fc.constantFrom(...PLACES),
      queue: fc.constantFrom(...PLACES),
      table: fc.constantFrom(...PLACES),
      custom: fc.constantFrom(...PLACES),
      policy: fc.constantFrom(...PLACES),
      sharedRole: fc.boolean(),
      secondUser: fc.boolean(),
      subclass: fc.boolean(),
      sub: fc.boolean(),
    });
    await fc.assert(
      fc.property(placesArb, (places) => {
        const prefix = (place: Place) => (place === "" ? "" : `${place}/`);
        /** Resources, outputs and parameters per place, filled while routing references. */
        const stacks = new Map<
          Place,
          {
            resources: Record<string, TestResource>;
            outputs: Record<string, Json>;
            parameters: Record<string, Json>;
          }
        >(PLACES.map((place) => [place, { resources: {}, outputs: {}, parameters: {} }]));
        const at = (place: Place) =>
          stacks.get(place) as NonNullable<ReturnType<typeof stacks.get>>;
        const relative = (place: Place) => place.slice(place.lastIndexOf("/") + 1);
        /**
         * `value` written in `from`, as `to` must write it: up through Outputs, then down through
         * Parameters, each read with `Fn::GetAtt` and `Ref`, or with `sub` the same `${...}` of `Fn::Sub`.
         */
        const route = (
          value: Json,
          from: Place,
          to: Place,
          name: string,
          sub = places.sub,
        ): Json => {
          let place = from;
          while (!covers(place, to)) {
            at(place).outputs[name] = { Value: value };
            const stack = nestedStackId(relative(place));
            value = sub
              ? { "Fn::Sub": `\${${stack}.Outputs.${name}}` }
              : { "Fn::GetAtt": [stack, `Outputs.${name}`] };
            place = parentOf(place);
          }
          const down = PLACES.filter(
            (each) => each !== place && covers(place, each) && covers(each, to),
          ).sort((a, b) => a.length - b.length);
          for (const each of down) {
            at(each).parameters[name] = value;
            value = sub ? { "Fn::Sub": `\${${name}}` } : { Ref: name };
          }
          return value;
        };
        at(places.queue).resources.Q = { type: "AWS::SQS::Queue", path: "Q/Resource" };
        at(places.custom).resources.C = { type: "Custom::Thing", path: "C/Default" };
        const table = (name: Json): TestResource => ({
          type: "AWS::DynamoDB::Table",
          path: "T/Resource",
          properties: { TableName: name },
        });
        at(places.table).resources.T = table(
          // INV-39 makes an element only of a custom resource named by `Ref`.
          route({ Ref: "C" }, places.custom, places.table, "ThingName", false),
        );
        const fn = (table: Json, queue: Json): Record<string, TestResource> => ({
          Fn: {
            type: "AWS::Lambda::Function",
            path: "Fn/Resource",
            properties: { Role: arn("FnRole") },
          },
          FnRole: {
            type: "AWS::IAM::Role",
            path: places.sharedRole ? "Role/Resource" : "Fn/Role/Resource",
          },
          FnPolicy: {
            type: "AWS::IAM::Policy",
            path: "Fn/Role/Policy/Resource",
            properties: {
              Roles: [{ Ref: "FnRole" }],
              PolicyDocument: {
                Statement: [{ Effect: "Allow", Action: "dynamodb:GetItem", Resource: table }],
              },
            },
          },
          FnSource: {
            type: "AWS::Lambda::EventSourceMapping",
            path: "Fn/Source/Resource",
            properties: { FunctionName: { Ref: "Fn" }, EventSourceArn: queue },
          },
        });
        Object.assign(
          at(places.fn).resources,
          fn(
            route(arn("T"), places.table, places.fn, "TableArn"),
            route(arn("Q"), places.queue, places.fn, "QueueArn"),
          ),
        );
        // A policy of its own that names the role and the queue across stacks, as
        // `new iam.Policy(nestedStack, "Extra", { roles: [role] })` writes it.
        const extra = (role: Json, queue: Json): TestResource => ({
          type: "AWS::IAM::Policy",
          path: "Extra/Resource",
          properties: {
            Roles: [role],
            PolicyDocument: {
              Statement: [{ Effect: "Allow", Action: "sqs:SendMessage", Resource: queue }],
            },
          },
        });
        at(places.policy).resources.Extra = extra(
          route({ Ref: "FnRole" }, places.fn, places.policy, "RoleName"),
          route(arn("Q"), places.queue, places.policy, "ExtraQueueArn"),
        );
        if (places.secondUser)
          at(places.fn).resources.Fn2 = {
            type: "AWS::Lambda::Function",
            path: "Fn2/Resource",
            properties: { Role: arn("FnRole") },
          };
        const direct: Record<string, TestResource> = {
          ...fn(arn("T"), arn("Q")),
          T: table({ Ref: "C" }),
          Extra: extra({ Ref: "FnRole" }, arn("Q")),
        };

        const nestedBelow = (outer: Place): Record<string, TestNestedStack> =>
          Object.fromEntries(
            PLACES.filter(
              (place) => place !== outer && place !== "" && parentOf(place) === outer,
            ).map((place) => [
              relative(place),
              {
                ...at(place),
                nested: nestedBelow(place),
                ...(places.subclass ? { fqn: "lib.SubclassOfNestedStack" } : {}),
              },
            ]),
          );
        const root = at("");
        const nested: TestStack = {
          resources: root.resources,
          outputs: root.outputs,
          nested: nestedBelow(""),
        };
        const flat: TestStack = {
          resources: Object.fromEntries(
            PLACES.flatMap((place) =>
              Object.entries(at(place).resources).map(([id, resource]) => [
                id,
                { ...(direct[id] ?? resource), path: `${prefix(place)}${resource.path}` },
              ]),
            ),
          ),
        };
        const result = generate(multiStackAssembly({ S: nested }));
        expect(result.warnings).toEqual([]);
        expect(result).toEqual(generate(multiStackAssembly({ S: flat })));
        expect(result.model).toContain("-[trigger]->");
        expect(result.model).toContain("-[read]->");
        expect(result.model).toContain("evidence 'Extra: sqs:SendMessage'");
        expect(result.model).toContain("cfnTypes 'Custom::Thing'");
      }),
    );
  });

  it("INV-56: references through nested stack Parameters and Outputs and through exports stop with an InputError exactly when they name each other in a cycle, even one whose values never change", async () => {
    /**
     * The values that reference across templates, each a key naming what its value may name:
     * `N1.P` (a parameter of nested stack N1, written in S), `N1.O` (an output of N1), `S.x` and
     * `T.y` (exports x and y of stacks S and T), and the resource of the template it is written in.
     */
    const NAMES: Readonly<Record<string, readonly string[]>> = {
      "N1.P": ["B", "N1.O", "N2.O", "S.x", "T.y"],
      "N2.P": ["B", "N1.O", "N2.O", "S.x", "T.y"],
      "N1.O": ["Q", "N1.P"],
      "N2.O": ["Q", "N2.P"],
      "S.x": ["B", "N1.O", "N2.O", "S.x", "T.y"],
      "T.y": ["Q", "S.x", "T.y"],
    };
    const valuesArb = fc.record(
      Object.fromEntries(
        Object.entries(NAMES).map(([key, names]) => [key, fc.subarray([...names])]),
      ) as Record<string, fc.Arbitrary<string[]>>,
    );
    await fc.assert(
      fc.property(valuesArb, (values) => {
        const write = (name: string): Json => {
          const [stack, key] = name.split(".") as [string, string | undefined];
          if (key === undefined) return { Ref: name };
          if (key === "P") return { Ref: "P" };
          if (key === "O") return { "Fn::GetAtt": [nestedStackId(stack), "Outputs.O"] };
          return { "Fn::ImportValue": key };
        };
        const value = (key: string): Json => ({
          "Fn::Join": [",", (values[key] as string[]).map(write)],
        });
        const queue = { Q: { type: "AWS::SQS::Queue", path: "Q/Resource" } };
        const nested = (stack: string): TestNestedStack => ({
          parameters: { P: value(`${stack}.P`) },
          resources: queue,
          outputs: { O: { Value: value(`${stack}.O`) } },
        });
        const input = multiStackAssembly({
          S: {
            resources: { B: { type: "AWS::S3::Bucket", path: "B/Resource" } },
            outputs: { X: { Value: value("S.x"), Export: { Name: "x" } } },
            nested: { N1: nested("N1"), N2: nested("N2") },
          },
          T: { resources: queue, outputs: { Y: { Value: value("T.y"), Export: { Name: "y" } } } },
        });
        const reaches = (from: string, to: string, seen = new Set<string>()): boolean =>
          (values[from] ?? []).some(
            (name) => name === to || (!seen.has(name) && reaches(name, to, seen.add(name))),
          );
        const cycle = Object.keys(NAMES).some((key) => reaches(key, key));
        if (cycle)
          expect(() => generate(input)).toThrow(
            /^Parameters, Outputs or exports reference each other in a cycle\./,
          );
        else expect(() => generate(input)).not.toThrow();
      }),
    );
  });

  it("INV-43: each Stage, and the app outside Stages, is one environment whose cfnStack nodes hold an instanceOf for exactly the elements of that Stage's stack, under a region node exactly when the manifest names the region; the account is masked and the rest of the output is as without environments", async () => {
    const ELEMENTS: Readonly<Record<string, readonly string[]>> = {
      fn: ["fn"],
      queue: ["q"],
      alarm: ["a"],
      writer: ["w", "wt"],
      reader: ["w", "wt"],
    };
    const stackArb = fc.record({
      units: fc.subarray(UNIT_NAMES),
      account: fc.constantFrom(undefined, "111111111111", "222222222222"),
      region: fc.constantFrom(undefined, "us-east-1", "ap-northeast-1"),
    });
    const appArb = fc.dictionary(
      fc.constantFrom("", "Dev", "Prod"),
      fc.dictionary(fc.constantFrom(...STACKS), stackArb, { minKeys: 1 }),
      { minKeys: 1 },
    );
    await fc.assert(
      fc.property(appArb, (app) => {
        const build = (withEnvironment: boolean) =>
          stagedAssembly(
            Object.fromEntries(
              Object.entries(app).map(([stage, stacks]) => [
                stage,
                Object.fromEntries(
                  Object.entries(stacks).map(([stack, { units, account, region }]) => [
                    stack,
                    {
                      resources: resourcesOf(units),
                      ...(withEnvironment
                        ? {
                            environment: `aws://${account ?? "unknown-account"}/${region ?? "unknown-region"}`,
                          }
                        : {}),
                    },
                  ]),
                ),
              ]),
            ),
          );
        const { model } = generate(build(true));
        expect(model).not.toMatch(/[0-9]{12}/);
        expect(logicalPart(model)).toBe(logicalPart(generate(build(false)).model));
        type Placed = [
          region: string | undefined,
          account: string | undefined,
          instances: string[],
        ];
        // environment id → stack id → its placement
        const found = new Map<
          string,
          Map<string, [string | undefined, string | undefined, string[]]>
        >();
        let environment = "";
        let region: string | undefined;
        let stack: Placed = [undefined, undefined, []];
        const block = /^deployment \{\n([\s\S]*?)^\}\n/m.exec(model)?.[1] ?? "";
        for (const line of block.split("\n")) {
          const opened = /^ {2}(\w+) = environment '[^']*' \{$/.exec(line)?.[1];
          if (opened !== undefined) {
            environment = opened;
            found.set(opened, new Map());
            region = undefined;
          }
          const inRegion = /^ {4}\w+ = region '([^']*)' \{$/.exec(line)?.[1];
          if (inRegion !== undefined) region = inRegion;
          if (line === "    }") region = undefined;
          const cfnStack = /^( +)(\w+) = cfnStack '[^']*' \{$/.exec(line);
          if (cfnStack !== null) {
            expect(cfnStack[1]).toBe(region === undefined ? "    " : "      ");
            stack = [region, undefined, []];
            found.get(environment)?.set(cfnStack[2] as string, stack);
          }
          const account = /^ +account '([^']*)'$/.exec(line)?.[1];
          if (account !== undefined) stack[1] = account;
          const instance = /^ +instanceOf (\S+)$/.exec(line)?.[1];
          if (instance !== undefined) stack[2].push(instance);
        }
        const expected = new Map(
          Object.entries(app).map(([stage, stacks]) => [
            stage === "" ? "default" : stage.toLowerCase(),
            new Map(
              Object.entries(stacks).map(([name, { units, account, region: named }]) => {
                const id = name.toLowerCase();
                return [
                  id,
                  [
                    named,
                    account === undefined ? undefined : "************",
                    [
                      ...new Set(
                        units.flatMap((unit) =>
                          (ELEMENTS[unit] as string[]).map((e) => `${id}.${e}`),
                        ),
                      ),
                    ].sort(),
                  ] as Placed,
                ];
              }),
            ),
          ]),
        );
        expect(found).toEqual(expected);
        for (const [id, stacks] of expected) {
          const alarm = [...stacks.values()].some(([, , instances]) =>
            instances.some((instance) => instance.endsWith(".a")),
          );
          const view = new RegExp(
            `^ {2}deployment view ${id} \\{\\n((?: {4}.*\\n)*) {2}\\}$`,
            "m",
          ).exec(model)?.[1];
          expect(view?.includes("    exclude * where kind is alarm\n")).toBe(alarm);
          const regionId = (region: string) =>
            region.replace(/-(\w)/g, (_, c: string) => c.toUpperCase());
          const regions = [
            ...new Set([...stacks.values()].flatMap(([region]) => region ?? [])),
          ].sort();
          const named = [
            id,
            ...[...stacks]
              .filter(([, [inRegion]]) => inRegion === undefined)
              .map(([stackId]) => `${id}.${stackId}`)
              .sort()
              .flatMap((node) => [node, `${node}.*`]),
            ...regions.flatMap((region) => [
              `${id}.${regionId(region)}`,
              ...[...stacks]
                .filter(([, [inRegion]]) => inRegion === region)
                .map(([stackId]) => `${id}.${regionId(region)}.${stackId}`)
                .sort()
                .flatMap((node) => [node, `${node}.*`]),
            ]),
            `${id}.**`,
          ];
          expect(
            view?.startsWith(
              `    title '${id === "default" ? "default" : id.charAt(0).toUpperCase() + id.slice(1)}'\n    include\n${named.map((node, index) => `      ${node}${index < named.length - 1 ? "," : ""}\n`).join("")}`,
            ),
          ).toBe(true);
        }
        expect(model.match(/^ {2}deployment view /gm)).toHaveLength(expected.size);
      }),
    );
  });
});
