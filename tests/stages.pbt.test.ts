import fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";
import { generate } from "../src/core/index.js";
import type { Json } from "../src/core/ir.js";
import { multiStackAssembly, nestedStackId, stagedAssembly } from "./helpers.js";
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
          expect(result).toEqual(generate(union));
          for (const stage of stages) expect(result.model).not.toContain(`'${stage}/`);
        },
      ),
    );
  });

  it("INV-22: a nested stack's resources, a NestedStack subclass's too, fold into its parent's module as if its construct were plain, and references through Parameters and Outputs resolve like direct ones, a custom resource in use included", () => {
    const placesArb = fc.record({
      fn: fc.constantFrom(...PLACES),
      queue: fc.constantFrom(...PLACES),
      table: fc.constantFrom(...PLACES),
      custom: fc.constantFrom(...PLACES),
      subclass: fc.boolean(),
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
        /** `value` written in `from`, as `to` must write it: up through Outputs, then down through Parameters. */
        const route = (value: Json, from: Place, to: Place, name: string): Json => {
          let place = from;
          while (!covers(place, to)) {
            at(place).outputs[name] = { Value: value };
            value = { "Fn::GetAtt": [nestedStackId(relative(place)), `Outputs.${name}`] };
            place = parentOf(place);
          }
          const down = PLACES.filter(
            (each) => each !== place && covers(place, each) && covers(each, to),
          ).sort((a, b) => a.length - b.length);
          for (const each of down) {
            at(each).parameters[name] = value;
            value = { Ref: name };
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
          route({ Ref: "C" }, places.custom, places.table, "ThingName"),
        );
        const fn = (table: Json, queue: Json): Record<string, TestResource> => ({
          Fn: {
            type: "AWS::Lambda::Function",
            path: "Fn/Resource",
            properties: { Role: arn("FnRole") },
          },
          FnRole: { type: "AWS::IAM::Role", path: "Fn/Role/Resource" },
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
        const direct: Record<string, TestResource> = {
          ...fn(arn("T"), arn("Q")),
          T: table({ Ref: "C" }),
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
                // A subclass in a jsii library has its own fqn in tree.json.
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
        expect(result.model).toContain("cfnTypes 'Custom::Thing'");
      }),
    );
  });
});
