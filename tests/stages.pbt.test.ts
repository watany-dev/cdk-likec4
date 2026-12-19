import fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";
import { generate } from "../src/core/index.js";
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
};
const UNIT_NAMES = Object.keys(UNITS);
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
  it("INV-21: Stages merge into one logical model whose elements are the union over the Stages, with the Stage left out of ids and cdkPath", () => {
    const stagesArb = fc.uniqueArray(fc.constantFrom("Dev", "Prod", "Test"), {
      minLength: 1,
      maxLength: 3,
    });
    const unitsArb = fc.subarray(UNIT_NAMES);
    fc.assert(
      fc.property(
        stagesArb.chain((stages) =>
          fc.tuple(
            fc.constant(stages),
            fc.array(fc.tuple(unitsArb, unitsArb), {
              minLength: stages.length,
              maxLength: stages.length,
            }),
          ),
        ),
        ([stages, unitsByStage]) => {
          const staged = stagedAssembly(
            Object.fromEntries(
              stages.map((stage, s) => [
                stage,
                Object.fromEntries(
                  STACKS.map((stack, k) => [
                    stack,
                    { resources: resourcesOf((unitsByStage[s] as string[][])[k] as string[]) },
                  ]),
                ),
              ]),
            ),
          );
          const union = multiStackAssembly(
            Object.fromEntries(
              STACKS.map((stack, k) => [
                stack,
                {
                  resources: resourcesOf(
                    UNIT_NAMES.filter((unit) =>
                      unitsByStage.some((units) => (units[k] as string[]).includes(unit)),
                    ),
                  ),
                },
              ]),
            ),
          );
          const result = generate(staged);
          const plain = generate(union);
          expect({ ...result, model: logicalPart(result.model) }).toEqual({
            ...plain,
            model: logicalPart(plain.model),
          });
          for (const stage of stages) expect(logicalPart(result.model)).not.toContain(`'${stage}/`);
        },
      ),
    );
  });

  it("INV-22: a nested stack's resources, a NestedStack subclass's too, fold into its parent's module as if its construct were plain, and references through Parameters and Outputs resolve like direct ones, a custom resource named by Ref included", () => {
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
    fc.assert(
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

  it("INV-43: each Stage, and the app outside Stages, is one environment whose cfnStack nodes hold an instanceOf for exactly the elements of that Stage's stack, under a region node exactly when the manifest names the region; the account is masked and the rest of the output is as without environments", () => {
    const ELEMENTS: Readonly<Record<string, readonly string[]>> = {
      fn: ["fn"],
      queue: ["q"],
      alarm: ["a"],
      writer: ["w", "wt"],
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
    fc.assert(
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
                  <Placed>[
                    named,
                    account === undefined ? undefined : "************",
                    units
                      .flatMap((unit) => (ELEMENTS[unit] as string[]).map((e) => `${id}.${e}`))
                      .sort(),
                  ],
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
              .sort(),
            ...regions.flatMap((region) => [
              `${id}.${regionId(region)}`,
              ...[...stacks]
                .filter(([, [inRegion]]) => inRegion === region)
                .map(([stackId]) => `${id}.${regionId(region)}.${stackId}`)
                .sort(),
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
