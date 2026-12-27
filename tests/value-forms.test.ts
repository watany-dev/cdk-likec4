import { describe, expect, it } from "vite-plus/test";
import { generate } from "../src/core/index.js";
import type { Json } from "../src/core/ir.js";
import { allow, att, drawn, out, ref, res } from "./drawn.js";
import { assembly, multiStackAssembly, nestedStackId } from "./helpers.js";

describe("values that CloudFormation reads alike draw the same relations", () => {
  it("a Fn::Sub variable hides ${Queue} but not ${Queue.Arn}", () => {
    const model = (Endpoint: Json) =>
      drawn(
        assembly({
          Queue: res("AWS::SQS::Queue", "Queue/Resource"),
          Topic: res("AWS::SNS::Topic", "Topic/Resource"),
          Sub: res("AWS::SNS::Subscription", "Sub/Resource", {
            TopicArn: ref("Topic"),
            Protocol: "sqs",
            Endpoint,
          }),
        }),
      );
    const plain = model({ "Fn::Sub": "${Queue.Arn}" });
    expect(plain.relations).toEqual(["topic -[trigger]-> queue | Sub: AWS::SNS::Subscription"]);
    // CloudFormation looks up the whole name: the variable Queue does not define Queue.Arn.
    expect(model({ "Fn::Sub": ["${Queue.Arn}", { Queue: "unused" }] })).toEqual(plain);
  });

  it("the array form of Fn::Sub is as literal as the string form", () => {
    const model = (target: Json) =>
      drawn(
        assembly({
          Bucket: res("AWS::S3::Bucket", "Bucket/Resource", { BucketName: "named-bucket" }),
          Role: res("AWS::IAM::Role", "Fn/ServiceRole/Resource", {
            Policies: [{ PolicyName: "in", PolicyDocument: allow("s3:GetObject", target) }],
          }),
          Fn: res("AWS::Lambda::Function", "Fn/Resource", { Role: att("Role") }),
        }),
      );
    const plain = model({ "Fn::Sub": "arn:${AWS::Partition}:s3:::named-bucket/*" });
    expect(plain.relations).toHaveLength(1);
    expect(model({ "Fn::Sub": ["arn:${AWS::Partition}:s3:::named-bucket/*", {}] })).toEqual(plain);
    expect(
      model({ "Fn::Sub": ["arn:${P}:s3:::named-bucket/*", { P: ref("AWS::Partition") }] }),
    ).toEqual(plain);
  });

  const when = (value: Json): Json => ({ "Fn::If": ["C", value, ref("AWS::NoValue")] });
  it("Fn::If around a target reads like Fn::If around its Arn", () => {
    const model = (Targets: Json) =>
      drawn(
        assembly({
          Fn: res("AWS::Lambda::Function", "Fn/Resource"),
          Rule: res("AWS::Events::Rule", "Rule/Resource", { Targets }),
        }),
      );
    const plain = model([{ Id: "T", Arn: att("Fn") }]);
    expect(model([{ Id: "T", Arn: when(att("Fn")) }])).toEqual(plain);
    expect(model([when({ Id: "T", Arn: att("Fn") })])).toEqual(plain);
  });
  it("Fn::If around an IAM statement reads like Fn::If around its Resource", () => {
    const model = (Statement: Json) =>
      drawn(
        assembly({
          Bucket: res("AWS::S3::Bucket", "Bucket/Resource"),
          Role: res("AWS::IAM::Role", "Fn/ServiceRole/Resource", {
            Policies: [{ PolicyName: "in", PolicyDocument: { Statement } }],
          }),
          Fn: res("AWS::Lambda::Function", "Fn/Resource", { Role: att("Role") }),
        }),
      );
    const statement = (Resource: Json) => ({ Effect: "Allow", Action: "s3:GetObject", Resource });
    const plain = model([statement(att("Bucket"))]);
    expect(model([statement(when(att("Bucket")))])).toEqual(plain);
    expect(model([when(statement(att("Bucket")))])).toEqual(plain);
  });

  it("ServiceToken may be the string form of Fn::GetAtt", () => {
    const model = (ServiceToken: Json) =>
      generate(
        assembly({
          Fn: res("AWS::Lambda::Function", "Fn/Resource"),
          Custom: res("Custom::Thing", "Custom/Default", { ServiceToken }),
        }),
      ).model;
    expect(model({ "Fn::GetAtt": "Fn.Arn" })).toBe(model(att("Fn")));
  });
  it("a custom resource finds a nested stack's handler through the string form of Fn::GetAtt", () => {
    const model = (ServiceToken: Json) =>
      generate(
        multiStackAssembly({
          S: {
            resources: { Custom: res("Custom::Thing", "Custom/Default", { ServiceToken }) },
            nested: {
              N1: {
                resources: { Fn: res("AWS::Lambda::Function", "Fn/Resource") },
                outputs: { Arn: { Value: att("Fn") } },
              },
            },
          },
        }),
      ).model;
    expect(model({ "Fn::GetAtt": `${nestedStackId("N1")}.Outputs.Arn` })).toBe(
      model(out("N1", "Arn")),
    );
  });

  it("CatalogId may write the account as Fn::Sub", () => {
    const model = (CatalogId: Json) =>
      drawn(
        assembly({
          Db: res("AWS::Glue::Database", "Db/Resource", {
            CatalogId,
            DatabaseInput: { Name: "logs" },
          }),
          Role: res("AWS::IAM::Role", "Fn/ServiceRole/Resource", {
            Policies: [
              {
                PolicyName: "in",
                PolicyDocument: allow("glue:GetDatabase", {
                  "Fn::Sub":
                    "arn:${AWS::Partition}:glue:${AWS::Region}:${AWS::AccountId}:database/logs",
                }),
              },
            ],
          }),
          Fn: res("AWS::Lambda::Function", "Fn/Resource", { Role: att("Role") }),
        }),
      );
    const plain = model(ref("AWS::AccountId"));
    expect(plain.relations).toEqual([
      "fn -[read]-> db | Db: AWS::Glue::Database DatabaseInput.Name logs | Role/in: glue:GetDatabase",
    ]);
    expect(model({ "Fn::Sub": "${AWS::AccountId}" })).toEqual(plain);
  });

  it.each([
    ["aws-eusc", "eusc-de-east-1"],
    ["aws-iso", "us-iso-east-1"],
    ["aws-iso-b", "us-isob-east-1"],
    ["aws-iso-e", "eu-isoe-west-1"],
    ["aws-iso-f", "us-isof-south-1"],
  ])("a literal ARN of partition %s names a bucket of a stack in %s", (partition, region) => {
    const { relations: found } = drawn(
      multiStackAssembly({
        S: {
          environment: `aws://111111111111/${region}`,
          resources: {
            Bucket: res("AWS::S3::Bucket", "Bucket/Resource", { BucketName: "named-bucket" }),
            Role: res("AWS::IAM::Role", "Fn/ServiceRole/Resource", {
              Policies: [
                {
                  PolicyName: "in",
                  PolicyDocument: allow("s3:GetObject", `arn:${partition}:s3:::named-bucket/*`),
                },
              ],
            }),
            Fn: res("AWS::Lambda::Function", "Fn/Resource", { Role: att("Role") }),
          },
        },
      }),
    );
    expect(found).toEqual([
      "fn -[read]-> bucket | Bucket: AWS::S3::Bucket BucketName named-bucket | Role/in: s3:GetObject",
    ]);
  });

  it("a Ref inside the object key or name of an ARN is no target of the policy", () => {
    const { relations: found } = drawn(
      assembly({
        Bucket: res("AWS::S3::Bucket", "Bucket/Resource"),
        Other: res("AWS::Lambda::Function", "Other/Resource"),
        Role: res("AWS::IAM::Role", "Fn/ServiceRole/Resource", {
          Policies: [
            {
              PolicyName: "in",
              PolicyDocument: allow("s3:PutObject", {
                "Fn::Join": ["", [att("Bucket"), "/", ref("Other"), "/*"]],
              }),
            },
          ],
        }),
        Fn: res("AWS::Lambda::Function", "Fn/Resource", { Role: att("Role") }),
      }),
    );
    expect(found).toEqual(["fn -[write]-> bucket | Role/in: s3:PutObject"]);
  });
});
