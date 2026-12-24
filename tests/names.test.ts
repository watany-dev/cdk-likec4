import { describe, expect, it } from "vitest";
import { BUILD_THE_ARN } from "../src/core/infer-iam.js";
import { generate } from "../src/core/index.js";
import type { Json } from "../src/core/ir.js";
import { multiStackAssembly } from "./helpers.js";
import type { TestResource, TestStack } from "./helpers.js";

const HERE = "aws://123456789012/ap-northeast-1";
const EAST = "aws://123456789012/us-east-1";

const policy = (resource: Json, action = "ecr:BatchGetImage"): Record<string, TestResource> => ({
  Fn: { type: "AWS::Lambda::Function", path: "Fn/Resource", properties: { Role: getAtt("Role") } },
  Role: { type: "AWS::IAM::Role", path: "Fn/Role/Resource" },
  Policy: {
    type: "AWS::IAM::Policy",
    path: "Fn/Role/Policy/Resource",
    properties: {
      Roles: [{ Ref: "Role" }],
      PolicyDocument: { Statement: [{ Effect: "Allow", Action: action, Resource: resource }] },
    },
  },
});
const getAtt = (id: string): Json => ({ "Fn::GetAtt": [id, "Arn"] });
const join = (...parts: Json[]): Json => ({ "Fn::Join": ["", parts] });
const repo = (name: Json = "app/web"): Record<string, TestResource> => ({
  Repo: {
    type: "AWS::ECR::Repository",
    path: "Repo/Resource",
    properties: { RepositoryName: name },
  },
});
const repoArn = (name = "app/web", region: Json = "ap-northeast-1", account = "123456789012") =>
  join("arn:", { Ref: "AWS::Partition" }, ":ecr:", region, `:${account}:repository/${name}`);

const run = (stacks: Record<string, TestStack>) => generate(multiStackAssembly(stacks));
const relations = (model: string) =>
  [
    ...model.matchAll(/^\s+(\S+) -\[(\w+)\]-> (\S+) \{\n\s+metadata \{\n((?:\s+\w+ '[^']*'\n)+)/gm),
  ].map(([, from, kind, to, metadata]) => ({
    from,
    kind,
    to,
    confidence: /confidence '([^']*)'/.exec(metadata as string)?.[1],
    evidence: [...(metadata as string).matchAll(/evidence '([^']*)'/g)].map(([, e]) => e),
  }));
const notInStack = (warnings: readonly string[]) =>
  warnings.filter((warning) => warning.includes("is not in this stack"));

describe("references by name", () => {
  it("resolves an IAM resource that names an ECR repository of the stack by ARN, with medium confidence and the name as evidence", () => {
    const { model, warnings } = run({
      S: { environment: HERE, resources: { ...repo(), ...policy(repoArn()) } },
    });
    expect(relations(model)).toEqual([
      {
        from: "fn",
        kind: "uses",
        to: "repo",
        confidence: "medium",
        evidence: [
          "Policy: ecr:BatchGetImage",
          "Repo: AWS::ECR::Repository RepositoryName app/web",
        ],
      },
    ]);
    expect(notInStack(warnings)).toEqual([]);
  });

  it("keeps high confidence when a Ref names the same element too, and lists the name", () => {
    const resources = { ...repo(), ...policy([repoArn(), getAtt("Repo")]) };
    const [relation] = relations(run({ S: { environment: HERE, resources } }).model);
    expect(relation?.confidence).toBe("high");
    expect(relation?.evidence).toContain("Repo: AWS::ECR::Repository RepositoryName app/web");
  });

  it("resolves pseudo parameters for the region and account of the stack itself, even without an environment", () => {
    const arn = {
      "Fn::Sub": "arn:${AWS::Partition}:ecr:${AWS::Region}:${AWS::AccountId}:repository/app/web",
    };
    const { model, warnings } = run({ S: { resources: { ...repo(), ...policy(arn) } } });
    expect(relations(model).map(({ to }) => to)).toEqual(["repo"]);
    expect(notInStack(warnings)).toEqual([]);
  });

  it("resolves a Glue database and the tables in it to the database", () => {
    const db = {
      Db: {
        type: "AWS::Glue::Database",
        path: "Db/Resource",
        properties: { CatalogId: "123456789012", DatabaseInput: { Name: "sales" } },
      },
    };
    const { model, warnings } = run({
      S: {
        environment: HERE,
        resources: {
          ...db,
          ...policy(
            [
              "arn:aws:glue:ap-northeast-1:123456789012:database/sales",
              "arn:aws:glue:ap-northeast-1:123456789012:table/sales/*",
              "arn:aws:glue:ap-northeast-1:123456789012:catalog",
            ],
            "glue:GetTable",
          ),
        },
      },
    });
    expect(relations(model)).toEqual([
      expect.objectContaining({
        from: "fn",
        to: "db",
        evidence: ["Policy: glue:GetTable", "Db: AWS::Glue::Database DatabaseInput.Name sales"],
      }),
    ]);
    expect(notInStack(warnings)).toEqual([
      `IAM policy Policy: resource "arn:aws:glue:ap-northeast-1:************:catalog" is not in this stack; no relation inferred. ${BUILD_THE_ARN}`,
    ]);
  });

  it("resolves a bucket of another stack in another region by its global name", () => {
    const { model, warnings } = run({
      A: {
        environment: HERE,
        resources: policy(
          [
            join("arn:", { Ref: "AWS::Partition" }, ":s3:::replica-bucket"),
            join("arn:", { Ref: "AWS::Partition" }, ":s3:::replica-bucket/*"),
          ],
          "s3:GetObject",
        ),
      },
      B: {
        environment: EAST,
        resources: {
          Replica: {
            type: "AWS::S3::Bucket",
            path: "Replica/Resource",
            properties: { BucketName: "replica-bucket" },
          },
        },
      },
    });
    expect(relations(model)).toEqual([
      {
        from: "a.fn",
        kind: "read",
        to: "b.replica",
        confidence: "medium",
        evidence: ["Policy: s3:GetObject", "Replica: AWS::S3::Bucket BucketName replica-bucket"],
      },
    ]);
    expect(notInStack(warnings)).toEqual([]);
  });

  it("resolves a repository of another stack only when the ARN names its region and account", () => {
    const other = (environment?: string): TestStack => ({
      ...(environment === undefined ? {} : { environment }),
      resources: repo(),
    });
    const resolved = (arn: Json, environment?: string, here = HERE) =>
      relations(
        run({ A: { environment: here, resources: policy(arn) }, B: other(environment) }).model,
      ).length === 1;
    expect(resolved(repoArn(), HERE)).toBe(true);
    expect(resolved(repoArn("app/web", { Ref: "AWS::Region" }), HERE)).toBe(true);
    expect(resolved(repoArn("app/web", "us-east-1"), EAST)).toBe(true);
    expect(resolved(repoArn("app/web", { Ref: "AWS::Region" }), EAST)).toBe(false);
    expect(resolved(repoArn(), EAST)).toBe(false);
    expect(resolved(repoArn("app/web", "ap-northeast-1", "210987654321"), HERE)).toBe(false);
    expect(resolved(repoArn())).toBe(false);
    expect(
      resolved(
        repoArn("app/web", { Ref: "AWS::Region" }),
        undefined,
        "aws://unknown-account/unknown-region",
      ),
    ).toBe(false);
  });

  it("resolves nothing when the name is on two resources, holds a token, or matches only in part", () => {
    const unresolved = (stacks: Record<string, TestStack>) => {
      const { model, warnings } = run(stacks);
      return relations(model).length === 0 && notInStack(warnings).length > 0;
    };
    expect(
      unresolved({
        S: {
          environment: HERE,
          resources: {
            ...repo(),
            Repo2: {
              type: "AWS::ECR::Repository",
              path: "Repo2/Resource",
              properties: { RepositoryName: "app/web" },
            },
            ...policy(repoArn()),
          },
        },
      }),
    ).toBe(true);
    expect(
      unresolved({
        S: {
          environment: HERE,
          resources: {
            ...repo({ "Fn::Sub": "${AWS::StackName}-web" }),
            ...policy(repoArn("S-web")),
          },
        },
      }),
    ).toBe(true);
    expect(
      unresolved({
        S: { environment: HERE, resources: { ...repo(), ...policy(repoArn("app/*")) } },
      }),
    ).toBe(true);
    expect(
      unresolved({ S: { environment: HERE, resources: { ...repo(), ...policy(repoArn("app")) } } }),
    ).toBe(true);
    expect(
      unresolved({
        S: { environment: HERE, resources: { ...repo(), ...policy(repoArn("app/web/x")) } },
      }),
    ).toBe(true);
    expect(
      unresolved({ S: { environment: HERE, resources: { ...repo(), ...policy("app/web") } } }),
    ).toBe(true);
    expect(
      unresolved({
        S: {
          environment: HERE,
          resources: {
            ...repo(),
            ...policy("arn:aws:ecs:ap-northeast-1:123456789012:repository/app/web"),
          },
        },
      }),
    ).toBe(true);
  });

  it("resolves a property reference that names a bucket by its ARN", () => {
    const { model, warnings } = run({
      S: {
        environment: HERE,
        resources: {
          Logs: {
            type: "AWS::S3::Bucket",
            path: "Logs/Resource",
            properties: { BucketName: "audit-logs" },
          },
          Flow: {
            type: "AWS::EC2::FlowLog",
            path: "Flow/Resource",
            properties: { LogDestinationType: "s3", LogDestination: "arn:aws:s3:::audit-logs/vpc" },
          },
        },
      },
    });
    expect(relations(model)).toEqual([
      {
        from: "flow",
        kind: "write",
        to: "logs",
        confidence: "medium",
        evidence: ["Flow: AWS::EC2::FlowLog", "Logs: AWS::S3::Bucket BucketName audit-logs"],
      },
    ]);
    expect(notInStack(warnings)).toEqual([]);
  });

  it("does not resolve a name alone, which says nothing of the type it names", () => {
    const { model, warnings } = run({
      S: {
        environment: HERE,
        resources: {
          ...repo("audit-logs"),
          Trail: {
            type: "AWS::CloudTrail::Trail",
            path: "Trail/Resource",
            properties: { S3BucketName: "audit-logs", IsLogging: true },
          },
          Alarm: {
            type: "AWS::CloudWatch::Alarm",
            path: "Alarm/Resource",
            properties: { Dimensions: [{ Name: "QueueName", Value: "audit-logs" }] },
          },
        },
      },
    });
    expect(relations(model)).toEqual([]);
    expect(notInStack(warnings)).toEqual([
      "Reference Trail (AWS::CloudTrail::Trail): S3BucketName is not in this stack; no relation inferred.",
    ]);
  });

  it("keeps the Ref-based relation over a name-only one in the same direction", () => {
    const { model } = run({
      S: {
        environment: HERE,
        resources: {
          Logs: {
            type: "AWS::S3::Bucket",
            path: "Logs/Resource",
            properties: { BucketName: "audit-logs" },
          },
          Trail: {
            type: "AWS::CloudTrail::Trail",
            path: "Trail/Resource",
            properties: {
              S3BucketName: { Ref: "Logs" },
              CloudWatchLogsRoleArn: getAtt("TrailRole"),
            },
          },
          TrailRole: { type: "AWS::IAM::Role", path: "Trail/Role/Resource" },
          Policy: {
            type: "AWS::IAM::Policy",
            path: "Trail/Role/Policy/Resource",
            properties: {
              Roles: [{ Ref: "TrailRole" }],
              PolicyDocument: {
                Statement: [
                  {
                    Effect: "Allow",
                    Action: "s3:PutObject",
                    Resource: "arn:aws:s3:::audit-logs/*",
                  },
                ],
              },
            },
          },
        },
      },
    });
    expect(relations(model)).toEqual([
      {
        from: "trail",
        kind: "write",
        to: "logs",
        confidence: "high",
        evidence: ["Trail: AWS::CloudTrail::Trail"],
      },
    ]);
  });

  it("resolves nothing in another partition, or in a Glue catalog of another account", () => {
    const bucket = {
      Logs: {
        type: "AWS::S3::Bucket",
        path: "Logs/Resource",
        properties: { BucketName: "audit-logs" },
      },
    };
    const db = (catalog: Json) => ({
      Db: {
        type: "AWS::Glue::Database",
        path: "Db/Resource",
        properties: { CatalogId: catalog, DatabaseInput: { Name: "sales" } },
      },
    });
    const count = (resources: Record<string, TestResource>, environment = HERE) =>
      relations(run({ S: { environment, resources } }).model).length;
    const glue = "arn:aws:glue:ap-northeast-1:123456789012:database/sales";
    expect(count({ ...bucket, ...policy("arn:aws:s3:::audit-logs/*", "s3:GetObject") })).toBe(1);
    expect(count({ ...bucket, ...policy("arn:aws-cn:s3:::audit-logs/*", "s3:GetObject") })).toBe(0);
    expect(count({ ...db("123456789012"), ...policy(glue, "glue:GetTable") })).toBe(1);
    expect(count({ ...db({ Ref: "AWS::AccountId" }), ...policy(glue, "glue:GetTable") })).toBe(1);
    expect(count({ ...db("111111111111"), ...policy(glue, "glue:GetTable") })).toBe(0);
  });

  it("draws no relation into a pipeline from its artifact store named by ARN, as with a Ref", () => {
    const resources = (store: Json): Record<string, TestResource> => ({
      Pipeline: {
        type: "AWS::CodePipeline::Pipeline",
        path: "Pipeline/Resource",
        properties: { ArtifactStore: { Type: "S3", Location: { Ref: "Store" } } },
      },
      Store: {
        type: "AWS::S3::Bucket",
        path: "Pipeline/Store/Resource",
        properties: { BucketName: "artifacts" },
      },
      ...policy(store, "s3:GetObject"),
    });
    const named = run({
      S: { environment: HERE, resources: resources("arn:aws:s3:::artifacts/*") },
    });
    const byRef = run({
      S: {
        environment: HERE,
        resources: resources({ "Fn::Join": ["", [{ "Fn::GetAtt": ["Store", "Arn"] }, "/*"]] }),
      },
    });
    expect(relations(named.model)).toEqual([]);
    expect(named.model).toBe(byRef.model);
    expect(named.warnings).toEqual(byRef.warnings);
  });

  it("draws a relation to another bucket in a pipeline's element named by ARN, as with a Ref", () => {
    // Only the artifact store itself is never a target (INV-38), not every bucket it shares an
    // element with.
    const resources = (other: Json): Record<string, TestResource> => ({
      Pipeline: {
        type: "AWS::CodePipeline::Pipeline",
        path: "Pipeline/Resource",
        properties: { ArtifactStore: { Type: "S3", Location: { Ref: "Store" } } },
      },
      Store: { type: "AWS::S3::Bucket", path: "Pipeline/Store/Resource" },
      Other: {
        type: "AWS::S3::Bucket",
        path: "Pipeline/Other/Resource",
        properties: { BucketName: "other-bucket" },
      },
      ...policy(other, "s3:GetObject"),
    });
    const named = run({
      S: { environment: HERE, resources: resources("arn:aws:s3:::other-bucket/*") },
    });
    const byRef = run({
      S: { environment: HERE, resources: resources(join(getAtt("Other"), "/*")) },
    });
    const ends = (model: string) =>
      relations(model).map(({ from, kind, to }) => `${from} -[${kind}]-> ${to}`);
    expect(ends(byRef.model)).toEqual(["fn -[read]-> pipeline"]);
    expect(ends(named.model)).toEqual(ends(byRef.model));
    expect(named.warnings).toEqual(byRef.warnings);
  });

  it("draws a relation to another stack's bucket named by ARN that shares its logical ID with the pipeline's artifact store", () => {
    const pipeline: Record<string, TestResource> = {
      Pipeline: {
        type: "AWS::CodePipeline::Pipeline",
        path: "Pipeline/Resource",
        properties: { ArtifactStore: { Type: "S3", Location: { Ref: "Store" } } },
      },
      Store: {
        type: "AWS::S3::Bucket",
        path: "Pipeline/Store/Resource",
        properties: { BucketName: "artifacts" },
      },
    };
    const store: TestResource = {
      type: "AWS::S3::Bucket",
      path: "Store/Resource",
      properties: { BucketName: "shared" },
    };
    const named = run({
      A: {
        environment: HERE,
        resources: { ...pipeline, ...policy("arn:aws:s3:::shared/*", "s3:GetObject") },
      },
      B: { environment: HERE, resources: { Store: store } },
    });
    expect(relations(named.model).map(({ from, to }) => `${from} -> ${to}`)).toEqual([
      "a.fn -> b.store",
    ]);
  });

  it("matches each part of an ARN against where the resource is", () => {
    const bucketIn = (environment: string, arn: string) =>
      relations(
        run({
          A: { environment, resources: policy(arn, "s3:GetObject") },
          B: {
            environment,
            resources: {
              Logs: {
                type: "AWS::S3::Bucket",
                path: "Logs/Resource",
                properties: { BucketName: "audit-logs" },
              },
            },
          },
        }).model,
      ).length;
    expect(bucketIn(HERE, "arn:aws:s3:::audit-logs")).toBe(1);
    expect(bucketIn(HERE, "arn:aws:s3:ap-northeast-1::audit-logs")).toBe(0);
    expect(bucketIn(HERE, "arn:aws:s3::123456789012:audit-logs")).toBe(0);
    expect(bucketIn("aws://123456789012/cn-north-1", "arn:aws-cn:s3:::audit-logs")).toBe(1);
    expect(bucketIn("aws://123456789012/cn-north-1", "arn:aws:s3:::audit-logs")).toBe(0);
    expect(bucketIn("aws://123456789012/us-gov-west-1", "arn:aws-us-gov:s3:::audit-logs")).toBe(1);
    expect(bucketIn("aws://123456789012/us-gov-west-1", "arn:aws-cn:s3:::audit-logs")).toBe(0);
    expect(bucketIn("aws://123456789012/xcn-1", "arn:aws:s3:::audit-logs")).toBe(1);
    const repoIn = (arn: string, environment = HERE, name: Json = "app/web") =>
      relations(run({ S: { environment, resources: { ...repo(name), ...policy(arn) } } }).model)
        .length;
    expect(repoIn("arn:aws:ecr:ap-northeast-1:123456789012:repository/app/web")).toBe(1);
    expect(repoIn("arn:aws:ecr::123456789012:repository/app/web")).toBe(0);
    expect(repoIn("arn:aws:ecr:ap-northeast-1::repository/app/web")).toBe(0);
    expect(repoIn("arn:aws:ecr:us-east-1:123456789012:repository/app/web")).toBe(0);
    expect(repoIn("arn:aws:ecr:ap-northeast-1:123456789012:repository/1", HERE, 1)).toBe(0);
    expect(
      repoIn(
        "arn:aws:ecr:ap-northeast-1:123456789012:repository/app/web",
        "aws://unknown-account/unknown-region",
      ),
    ).toBe(0);
  });

  it("counts a Glue database only in its stack's own catalog", () => {
    const dbIn = (catalog: Json | undefined, environment = HERE) =>
      relations(
        run({
          S: {
            environment,
            resources: {
              Db: {
                type: "AWS::Glue::Database",
                path: "Db/Resource",
                properties: {
                  ...(catalog === undefined ? {} : { CatalogId: catalog }),
                  DatabaseInput: { Name: "sales" },
                },
              },
              ...policy(
                {
                  "Fn::Sub":
                    "arn:${AWS::Partition}:glue:${AWS::Region}:${AWS::AccountId}:database/sales",
                },
                "glue:GetTable",
              ),
            },
          },
        }).model,
      ).length;
    expect(dbIn({ Ref: "AWS::AccountId" }, "aws://unknown-account/unknown-region")).toBe(1);
    expect(dbIn("123456789012")).toBe(1);
    expect(dbIn(undefined, "aws://unknown-account/unknown-region")).toBe(0);
    expect(dbIn({ Ref: "Catalog" })).toBe(0);
    expect(dbIn({ "Fn::ImportValue": "AWS::AccountId" })).toBe(0);
  });

  it("keeps high confidence when one value of an end names the element by Ref and another by ARN", () => {
    const { model } = run({
      S: {
        environment: HERE,
        resources: {
          Logs: {
            type: "AWS::S3::Bucket",
            path: "Logs/Resource",
            properties: { BucketName: "audit-logs" },
          },
          Alarm: {
            type: "AWS::CloudWatch::Alarm",
            path: "Alarm/Resource",
            properties: {
              Dimensions: [
                { Name: "BucketName", Value: { Ref: "Logs" } },
                { Name: "Other", Value: "arn:aws:s3:::audit-logs" },
              ],
            },
          },
        },
      },
    });
    expect(relations(model)).toEqual([
      expect.objectContaining({ from: "alarm", to: "logs", confidence: "high" }),
    ]);
  });

  it("resolves an SSM parameter of another stack by ARN, whether or not its name starts with /", () => {
    const param = (name: string) => ({
      type: "AWS::SSM::Parameter",
      path: "Config/Resource",
      properties: { Type: "String", Name: name, Value: "{}" },
    });
    const readParam = (name: string, resource: string) =>
      run({
        Main: { environment: HERE, resources: { Config: param(name) } },
        Agent: {
          environment: EAST,
          resources: policy(
            `arn:aws:ssm:ap-northeast-1:123456789012:${resource}`,
            "ssm:GetParameter",
          ),
        },
      });
    for (const [name, resource] of [
      ["/app/runtime-config", "parameter/app/runtime-config"],
      ["runtime-config", "parameter/runtime-config"],
    ] as const) {
      const { model, warnings } = readParam(name, resource);
      expect(relations(model)).toEqual([
        {
          from: "agent.fn",
          kind: "read",
          to: "main.config",
          confidence: "medium",
          evidence: ["Policy: ssm:GetParameter", `Config: AWS::SSM::Parameter Name ${name}`],
        },
      ]);
      expect(notInStack(warnings)).toEqual([]);
    }
    for (const [name, resource] of [
      ["/app/runtime-config", "parameter//app/runtime-config"],
      ["/app/runtime-config", "parameter/app/runtime"],
      ["runtime-config", "parameter/other-config"],
    ] as const) {
      const { model, warnings } = readParam(name, resource);
      expect(relations(model)).toEqual([]);
      expect(notInStack(warnings)).toHaveLength(1);
    }
  });
});
