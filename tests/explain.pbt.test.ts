import { join } from "node:path";
import * as fc from "fast-check";
import { describe, expect, inject, it } from "vite-plus/test";
import { FIXTURE_NAMES } from "../fixtures/fixtures.js";
import { loadAssembly } from "../src/cli/load.js";
import { parseConfig } from "../src/core/index.js";
import type { Json } from "../src/core/ir.js";
import { explainViolations } from "./explain-contract.js";
import { multiStackAssembly, stagedAssembly } from "./helpers.js";
import type { TestResource, TestStack } from "./helpers.js";

const arn = (id: string): Json => ({ "Fn::GetAtt": [id, "Arn"] });
const LOG_RETENTION = "LogRetentionaae0aa3c5b4d4f87b02d85b201efdd8a";

const writer = (id: string, table: string, role: string): Record<string, TestResource> => ({
  [id]: { type: "AWS::Lambda::Function", path: `${id}/Resource`, properties: { Role: arn(role) } },
  [role]: { type: "AWS::IAM::Role", path: `${id}/Role/Resource` },
  [`${id}Policy`]: {
    type: "AWS::IAM::Policy",
    path: `${id}/Role/Policy/Resource`,
    properties: {
      Roles: [{ Ref: role }],
      PolicyDocument: {
        Statement: [{ Effect: "Allow", Action: "dynamodb:PutItem", Resource: arn(table) }],
      },
    },
  },
});

const RESOURCE_GROUPS: Readonly<Record<string, Record<string, TestResource>>> = {
  table: { T: { type: "AWS::DynamoDB::Table", path: "T/Resource" } },
  writer: writer("W", "T", "WRole"),
  queue: {
    Q: { type: "AWS::SQS::Queue", path: "Q/Resource" },
    QPolicy: {
      type: "AWS::SQS::QueuePolicy",
      path: "Q/Policy/Resource",
      properties: { Queues: [{ Ref: "Q" }] },
    },
  },
  alarm: {
    A: {
      type: "AWS::CloudWatch::Alarm",
      path: "A/Resource",
      properties: { AlarmActions: [{ Ref: "Topic" }] },
    },
    Topic: { type: "AWS::SNS::Topic", path: "Topic/Resource" },
  },
  loose: {
    LooseRole: { type: "AWS::IAM::Role", path: "LooseRole/Resource" },
    Custom: { type: "AWS::CloudFormation::CustomResource", path: "Custom/Default" },
  },
  handler: {
    ...writer(LOG_RETENTION, "T", "HRole"),
    HRole: { type: "AWS::IAM::Role", path: `${LOG_RETENTION}/ServiceRole/Resource` },
    HUserPolicy: {
      type: "AWS::IAM::Policy",
      path: "Grant/Resource",
      properties: {
        Roles: [{ Ref: "HRole" }],
        PolicyDocument: {
          Statement: [{ Effect: "Allow", Action: "sqs:SendMessage", Resource: arn("Q") }],
        },
      },
    },
  },
};
const UNIT_NAMES = Object.keys(RESOURCE_GROUPS);

interface Choice {
  readonly units: readonly string[];
  readonly nested: readonly string[];
}

const stackOf = ({ units, nested }: Choice): TestStack => ({
  resources: Object.assign({}, ...units.map((unit) => RESOURCE_GROUPS[unit])),
  fqns: { [LOG_RETENTION]: "constructs.Construct" },
  ...(nested.length === 0
    ? {}
    : {
        nested: {
          N: { resources: Object.assign({}, ...nested.map((unit) => RESOURCE_GROUPS[unit])) },
        },
      }),
});

describe("explain invariants", () => {
  it("INV-41: explain shows each element and relation of model.c4 as written, and explains every template resource exactly once", async () => {
    const assemblies = inject("assemblies");
    for (const name of FIXTURE_NAMES)
      expect(explainViolations(loadAssembly(join(assemblies, name)))).toEqual([]);
    const stackArb: fc.Arbitrary<Choice> = fc.record({
      units: fc.subarray(UNIT_NAMES),
      nested: fc.subarray(["queue", "alarm", "loose"]),
    });
    await fc.assert(
      fc.property(
        fc.uniqueArray(fc.constantFrom("", "Dev", "Prod"), { minLength: 1, maxLength: 2 }),
        fc.array(fc.tuple(stackArb, stackArb), { minLength: 2, maxLength: 2 }),
        (stages, stacksByStage) => {
          const input = stagedAssembly(
            Object.fromEntries(
              stages.map((stage, s) => {
                const [api, data] = stacksByStage[s] as [Choice, Choice];
                return [stage, { Api: stackOf(api), Data: stackOf(data) }];
              }),
            ),
          );
          expect(explainViolations(input)).toEqual([]);
        },
      ),
    );
  });

  it("INV-41: explain <masked path> finds the one module or element with that path, and fails naming all when paths differ only in account IDs", async () => {
    await fc.assert(
      fc.property(
        fc.uniqueArray(fc.stringMatching(/^[0-9]{12}$/), { minLength: 1, maxLength: 3 }),
        fc.subarray(UNIT_NAMES, { minLength: 1 }),
        fc.constantFrom("", "Dev"),
        (accounts, units, stage) => {
          const queues = Object.fromEntries(
            accounts.map((account) => [
              `Q${account}`,
              { type: "AWS::SQS::Queue", path: `Q${account}/Resource` },
            ]),
          );
          const input = stagedAssembly({
            [stage]: {
              Shared: { resources: queues },
              ...Object.fromEntries(
                accounts.map((account) => [`Svc${account}`, stackOf({ units, nested: [] })]),
              ),
            },
          });
          const config = parseConfig(
            {
              rename: Object.fromEntries(
                accounts.flatMap((account, i) => [
                  [`Svc${account}`, `svc${i}`],
                  [`Shared/Q${account}`, `q${i}`],
                ]),
              ),
            },
            "cdk-likec4.config.ts",
          );
          expect(explainViolations(input, config)).toEqual([]);
        },
      ),
    );
  });

  it("INV-41: explain <module> lists the module's elements when one of them has the module's id", async () => {
    const stackArb = fc.record({
      named: fc.boolean(),
      others: fc.subarray(["Queue", "Topic"]),
    });
    await fc.assert(
      fc.property(fc.tuple(stackArb, stackArb), (choices) => {
        const input = multiStackAssembly(
          Object.fromEntries(
            ["Api", "Data"].map((stack, k) => {
              const { named, others } = choices[k] as (typeof choices)[number];
              const ids = [...(named ? [stack] : []), ...others];
              return [
                stack,
                {
                  resources: Object.fromEntries(
                    ids.map((id) => [id, { type: "AWS::SQS::Queue", path: `${id}/Resource` }]),
                  ),
                },
              ];
            }),
          ),
        );
        expect(explainViolations(input)).toEqual([]);
      }),
    );
  });
});
