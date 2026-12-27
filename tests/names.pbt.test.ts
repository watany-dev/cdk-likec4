import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { generate } from "./output-contract.js";
import type { Json } from "../src/core/ir.js";
import { multiStackAssembly } from "./helpers.js";
import type { TestResource, TestStack } from "./helpers.js";

const HERE = { account: "123456789012", region: "ap-northeast-1" };
const PLACES = [HERE, { account: "123456789012", region: "us-east-1" }, undefined] as const;

const fieldArb = (literals: readonly string[]) =>
  fc.oneof(fc.constant(undefined), fc.constantFrom(...literals));

const caseArb = fc.record({
  inA: fc.nat({ max: 2 }),
  inB: fc.nat({ max: 2 }),
  placeB: fc.nat({ max: PLACES.length - 1 }),
  region: fieldArb(["ap-northeast-1", "us-east-1"]),
  account: fieldArb(["123456789012", "210987654321"]),
  sub: fc.boolean(),
  shared: fc.boolean(),
});

const NAME = "app/web";

function arn(region: string | undefined, account: string | undefined, sub: boolean): Json {
  if (sub)
    return {
      "Fn::Sub": `arn:\${AWS::Partition}:ecr:${region ?? "${AWS::Region}"}:${account ?? "${AWS::AccountId}"}:repository/${NAME}`,
    };
  return {
    "Fn::Join": [
      "",
      [
        "arn:",
        { Ref: "AWS::Partition" },
        ":ecr:",
        region ?? { Ref: "AWS::Region" },
        ":",
        account ?? { Ref: "AWS::AccountId" },
        `:repository/${NAME}`,
      ],
    ],
  };
}

const repos = (count: number, name: string): Record<string, TestResource> =>
  Object.fromEntries(
    Array.from({ length: count }, (_, k) => [
      `Repo${k}`,
      {
        type: "AWS::ECR::Repository",
        path: `Repo${k}/Resource`,
        properties: { RepositoryName: name },
      },
    ]),
  );

const environment = (place: (typeof PLACES)[number]) =>
  place === undefined ? {} : { environment: `aws://${place.account}/${place.region}` };

function stacks(c: CaseValue, resource: Json, name: string): Record<string, TestStack> {
  return {
    A: {
      ...environment(HERE),
      resources: {
        ...repos(c.inA, name),
        Fn: {
          type: "AWS::Lambda::Function",
          path: "Fn/Resource",
          properties: { Role: { "Fn::GetAtt": ["Role", "Arn"] } },
        },
        Role: { type: "AWS::IAM::Role", path: "Fn/Role/Resource" },
        Policy: {
          type: "AWS::IAM::Policy",
          path: "Fn/Role/Policy/Resource",
          properties: {
            Roles: [{ Ref: "Role" }],
            PolicyDocument: {
              Statement: [{ Effect: "Allow", Action: "ecr:BatchGetImage", Resource: resource }],
            },
          },
        },
      },
    },
    B: { ...environment(PLACES[c.placeB]), resources: repos(c.inB, name) },
  };
}

type CaseValue = {
  inA: number;
  inB: number;
  placeB: number;
  region: string | undefined;
  account: string | undefined;
  sub: boolean;
  shared: boolean;
};

function eligible(c: CaseValue): string[] {
  const inA = Array.from({ length: c.inA }, (_, k) => `a.repo${k}`).filter(
    () =>
      (c.region === undefined || c.region === HERE.region) &&
      (c.account === undefined || c.account === HERE.account),
  );
  const place = PLACES[c.placeB];
  const inB = Array.from({ length: c.inB }, (_, k) => `b.repo${k}`).filter(
    () =>
      place !== undefined &&
      (c.region ?? HERE.region) === place.region &&
      (c.account ?? HERE.account) === place.account,
  );
  return [...inA, ...inB];
}

const relationsTo = (model: string) =>
  [...model.matchAll(/^\s+(\S+) -\[\w+\]-> (\S+) \{$/gm)].map(([, from, to]) => `${from} -> ${to}`);

describe("references by name", () => {
  it("INV-45: an IAM resource ARN of literals and pseudo parameters that names a repository resolves to it exactly when one repository of the assembly has that name where the ARN points, with confidence medium and the name as evidence; otherwise the output is as if no resource had that name", async () => {
    await fc.assert(
      fc.property(caseArb, (c: CaseValue) => {
        const value = arn(c.region, c.account, c.sub);
        const named = generate(multiStackAssembly(stacks(c, value, c.shared ? NAME : "other")));
        const found = c.shared ? eligible(c) : [];
        if (found.length === 1) {
          const [target] = found as [string];
          const from = target.startsWith("a.") ? "fn" : "a.fn";
          const to = target.startsWith("a.") ? target.slice(2) : target;
          expect(relationsTo(named.model)).toEqual([`${from} -> ${to}`]);
          expect(named.model).toContain("confidence 'medium'");
          expect(named.model).toMatch(
            /evidence 'Repo\d: AWS::ECR::Repository RepositoryName app\/web'/,
          );
          expect(named.warnings.filter((w) => w.includes("not in this stack"))).toEqual([]);
          if (target.startsWith("a.")) {
            const ref = generate(
              multiStackAssembly(
                stacks(c, { "Fn::GetAtt": [`Repo${target.slice(-1)}`, "Arn"] }, NAME),
              ),
            );
            expect(
              named.model
                .replace("confidence 'medium'", "confidence 'high'")
                .replace(/\n\s+evidence 'Repo\d: AWS::ECR::Repository[^\n]*/, ""),
            ).toBe(ref.model);
          }
        } else {
          const unnamed = generate(multiStackAssembly(stacks(c, value, "other")));
          expect(named.model).toBe(unnamed.model);
          expect(named.warnings).toEqual(unnamed.warnings);
          expect(relationsTo(named.model)).toEqual([]);
        }
      }),
    );
  });

  it("INV-45, INV-38: naming a bucket next to a pipeline by ARN draws what its Fn::GetAtt does, apart from confidence and the name evidence; only the artifact store itself is never a target", async () => {
    // Each bucket sits inside the pipeline's construct (folding into its element) or beside it,
    // and either one may be the pipeline's artifact store.
    const caseArb = fc.record({
      target: fc.constantFrom("Store", "Other"),
      storeInside: fc.boolean(),
      otherInside: fc.boolean(),
      action: fc.constantFrom("s3:GetObject", "s3:PutObject"),
    });
    await fc.assert(
      fc.property(caseArb, ({ target, storeInside, otherInside, action }) => {
        const bucket = (id: string, inside: boolean): TestResource => ({
          type: "AWS::S3::Bucket",
          path: inside ? `Pipeline/${id}/Resource` : `${id}/Resource`,
          properties: { BucketName: id.toLowerCase() },
        });
        const run = (resource: Json) =>
          generate(
            multiStackAssembly({
              S: {
                ...environment(HERE),
                resources: {
                  Pipeline: {
                    type: "AWS::CodePipeline::Pipeline",
                    path: "Pipeline/Resource",
                    properties: { ArtifactStore: { Type: "S3", Location: { Ref: "Store" } } },
                  },
                  Store: bucket("Store", storeInside),
                  Other: bucket("Other", otherInside),
                  Fn: {
                    type: "AWS::Lambda::Function",
                    path: "Fn/Resource",
                    properties: { Role: { "Fn::GetAtt": ["Role", "Arn"] } },
                  },
                  Role: { type: "AWS::IAM::Role", path: "Fn/Role/Resource" },
                  Policy: {
                    type: "AWS::IAM::Policy",
                    path: "Fn/Role/Policy/Resource",
                    properties: {
                      Roles: [{ Ref: "Role" }],
                      PolicyDocument: {
                        Statement: [{ Effect: "Allow", Action: action, Resource: resource }],
                      },
                    },
                  },
                },
              },
            }),
          );
        const named = run(`arn:aws:s3:::${target.toLowerCase()}/*`);
        const byRef = run({ "Fn::Join": ["", [{ "Fn::GetAtt": [target, "Arn"] }, "/*"]] });
        const isStore = target === "Store" && storeInside;
        expect(relationsTo(byRef.model)).toHaveLength(isStore ? 0 : 1);
        expect(
          named.model
            .replace("confidence 'medium'", "confidence 'high'")
            .replace(/\n\s+evidence '\w+: AWS::S3::Bucket BucketName [^\n]*/, ""),
        ).toBe(byRef.model);
        expect(named.warnings).toEqual(byRef.warnings);
      }),
    );
  });

  it("INV-45: a name matches only as a whole, whatever characters a Glue database's name holds", async () => {
    // CloudFormation lets a Glue database's name hold any character, `$` included.
    const nameArb = fc.string({
      unit: fc.constantFrom("a", "$", "&", "'", "`", "{", "}"),
      minLength: 1,
      maxLength: 4,
    });
    const caseArb = fc.record({
      name: nameArb,
      other: fc.option(nameArb, { nil: undefined }),
      table: fc.boolean(),
    });
    await fc.assert(
      fc.property(caseArb, ({ name, other, table }) => {
        const named = other ?? name;
        const resource = table ? `table/${named}/t` : `database/${named}`;
        const { model, warnings } = generate(
          multiStackAssembly({
            S: {
              resources: {
                Db: {
                  type: "AWS::Glue::Database",
                  path: "Db/Resource",
                  properties: {
                    CatalogId: { Ref: "AWS::AccountId" },
                    DatabaseInput: { Name: name },
                  },
                },
                Fn: {
                  type: "AWS::Lambda::Function",
                  path: "Fn/Resource",
                  properties: { Role: { "Fn::GetAtt": ["Role", "Arn"] } },
                },
                Role: { type: "AWS::IAM::Role", path: "Fn/Role/Resource" },
                Policy: {
                  type: "AWS::IAM::Policy",
                  path: "Fn/Role/Policy/Resource",
                  properties: {
                    Roles: [{ Ref: "Role" }],
                    PolicyDocument: {
                      Statement: [
                        {
                          Effect: "Allow",
                          Action: "glue:GetTable",
                          Resource: {
                            "Fn::Join": [
                              "",
                              [
                                "arn:",
                                { Ref: "AWS::Partition" },
                                ":glue:",
                                { Ref: "AWS::Region" },
                                ":",
                                { Ref: "AWS::AccountId" },
                                `:${resource}`,
                              ],
                            ],
                          },
                        },
                      ],
                    },
                  },
                },
              },
            },
          }),
        );
        const matches = named === name;
        expect(relationsTo(model)).toEqual(matches ? ["fn -> db"] : []);
        expect(warnings.some((w) => w.includes("not in this stack"))).toBe(!matches);
      }),
    );
  });
});
