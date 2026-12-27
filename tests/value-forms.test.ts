import { describe, expect, it } from "vite-plus/test";
import { generate } from "../src/core/index.js";
import type { Json } from "../src/core/ir.js";
import { allow, att, drawn, out, ref, res } from "./drawn.js";
import { assembly, multiStackAssembly, nestedStackId } from "./helpers.js";
import type { TestResource } from "./helpers.js";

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

describe("what an ARN's references name", () => {
  /** The relations of a function that may call `Resource`, beside a resource that the ARN names. */
  const granted = (type: string, Resource: Json) =>
    drawn(
      assembly({
        Named: res(type, "Named/Resource"),
        Role: res("AWS::IAM::Role", "Fn/ServiceRole/Resource", {
          Policies: [{ PolicyName: "in", PolicyDocument: allow("svc:Act", Resource) }],
        }),
        Fn: res("AWS::Lambda::Function", "Fn/Resource", { Role: att("Role") }),
      }),
    );

  // `api.grant(fn, appsync.IamResource.all(), …)` writes the first one.
  it.each([
    ["AWS::AppSync::GraphQLApi", "appsync", "apis/${Named.ApiId}/*"],
    ["AWS::DynamoDB::Table", "dynamodb", "table/${Named}/*"],
    ["AWS::Kinesis::Stream", "kinesis", "stream/${Named}/*"],
    ["AWS::Kinesis::Stream", "kinesis", "stream/${Named}/consumer/*"],
    ["AWS::SNS::Topic", "sns", "${Named.TopicName}:*"],
    ["AWS::ApiGateway::RestApi", "apigateway", "/restapis/${Named}/*"],
    ["AWS::OpenSearchService::Domain", "es", "domain/${Named}/*"],
    ["AWS::Cognito::UserPool", "cognito-idp", "userpool/${Named}/*"],
    ["AWS::SecretsManager::Secret", "secretsmanager", "secret:${Named}-??????"],
    ["AWS::Events::EventBus", "events", "rule/${Named}/*"],
  ])("%s is the target of a grant on %s %s", (type, service, resource) => {
    const { relations, warnings } = granted(type, {
      "Fn::Sub": `arn:\${AWS::Partition}:${service}:\${AWS::Region}:\${AWS::AccountId}:${resource}`,
    });
    expect(relations).toEqual(["fn -[uses]-> named | Role/in: svc:Act"]);
    expect(warnings).toEqual([]);
  });
});

describe("outputs of a stack that is not in the assembly", () => {
  it("name the box of that stack", () => {
    const external = (name: string) => att("Ext", `Outputs.${name}`);
    expect(
      drawn(
        assembly({
          Ext: res("AWS::CloudFormation::Stack", "Ext/Resource", {
            TemplateURL: "https://example.com/t.json",
          }),
          Role: res("AWS::IAM::Role", "Fn/ServiceRole/Resource", {
            Policies: [
              { PolicyName: "in", PolicyDocument: allow("sqs:SendMessage", external("QueueArn")) },
            ],
          }),
          Fn: res("AWS::Lambda::Function", "Fn/Resource", { Role: att("Role") }),
          Rule: res("AWS::Events::Rule", "Rule/Resource", { Targets: [{ Arn: external("Fn") }] }),
          Acl: res("AWS::WAFv2::WebACLAssociation", "Acl/Resource", {
            ResourceArn: external("Alb"),
          }),
        }),
      ),
    ).toEqual({
      relations: [
        "fn -[write]-> ext | Role/in: sqs:SendMessage",
        "rule -[trigger]-> ext | Rule: AWS::Events::Rule",
      ],
      warnings: [],
    });
  });

  it("keep an accessory that a parameter may name instead as a box", () => {
    const model = (group: Json) =>
      generate(
        multiStackAssembly({
          S: {
            resources: {
              Ext: res("AWS::CloudFormation::Stack", "Ext/Resource", {
                TemplateURL: "https://example.com/t.json",
              }),
              Group: res("AWS::EC2::SecurityGroup", "Group/Resource"),
            },
            nested: {
              N1: {
                parameters: { GroupId: group },
                resources: {
                  Fn: res("AWS::Lambda::Function", "Fn/Resource", {
                    VpcConfig: { SecurityGroupIds: [ref("GroupId")] },
                  }),
                },
              },
            },
          },
        }),
      ).model;
    expect(model(att("Group", "GroupId"))).not.toMatch(/ group = /);
    expect(
      model({ "Fn::If": ["C", att("Group", "GroupId"), att("Ext", "Outputs.GroupId")] }),
    ).toMatch(/ group = /);
  });
});

it("a log group of either function that shares a role gives no warning", () => {
  const fn = (path: string) => res("AWS::Lambda::Function", path, { Role: att("Role") });
  const logs = { "Fn::Sub": "arn:aws:logs:${AWS::Region}:1:log-group:/aws/lambda/${A}:*" };
  expect(
    drawn(
      assembly({
        Role: res("AWS::IAM::Role", "Role/Resource", {
          Policies: [{ PolicyName: "in", PolicyDocument: allow("logs:PutLogEvents", logs) }],
        }),
        A: fn("A/Resource"),
        B: fn("B/Resource"),
      }),
    ),
  ).toEqual({ relations: [], warnings: [] });
});

describe("Fn::If around an object that a rule reads into", () => {
  const same = (model: (wrap: (value: Json) => Json) => Record<string, TestResource>) => {
    const plain = generate(assembly(model((value) => value)));
    const wrapped = generate(
      assembly(model((value) => ({ "Fn::If": ["C", value, ref("AWS::NoValue")] }))),
    );
    expect(wrapped).toEqual(plain);
    return plain.model;
  };

  it("keeps a task's security group with the task", () => {
    same((wrap) => ({
      Sg: res("AWS::EC2::SecurityGroup", "Sg/Resource"),
      Task: res("AWS::ECS::TaskDefinition", "Task/Resource"),
      Rule: res("AWS::Events::Rule", "Rule/Resource", {
        Targets: [
          {
            Arn: "arn:aws:ecs:us-east-1:111111111111:cluster/c",
            EcsParameters: wrap({
              TaskDefinitionArn: ref("Task"),
              NetworkConfiguration: {
                AwsVpcConfiguration: { SecurityGroups: [att("Sg", "GroupId")] },
              },
            }),
          },
        ],
      }),
    }));
  });

  it("reads the role of an API method's integration", () => {
    const model = same((wrap) => ({
      Bucket: res("AWS::S3::Bucket", "Bucket/Resource"),
      Role: res("AWS::IAM::Role", "Role/Resource", {
        Policies: [{ PolicyName: "in", PolicyDocument: allow("s3:GetObject", att("Bucket")) }],
      }),
      Method: res("AWS::ApiGateway::Method", "Api/Method/Resource", {
        Integration: wrap({ Type: "MOCK", Credentials: att("Role") }),
      }),
    }));
    expect(model).toMatch(/-\[read\]-> bucket \{/);
  });

  it("reads a pipeline action's type and configuration", () => {
    const model = same((wrap) => ({
      Build: res("AWS::CodeBuild::Project", "Build/Resource"),
      Pipe: res("AWS::CodePipeline::Pipeline", "Pipe/Resource", {
        Stages: [
          {
            Actions: [
              {
                ActionTypeId: wrap({ Category: "Build", Provider: "CodeBuild" }),
                Configuration: wrap({ ProjectName: ref("Build") }),
              },
            ],
          },
        ],
      }),
    }));
    expect(model).toMatch(/pipe -\[uses\]-> build \{/);
  });

  it("keeps the target groups that a service swaps as boxes", () => {
    const model = same((wrap) => ({
      Lb: res("AWS::ElasticLoadBalancingV2::LoadBalancer", "Lb/Resource"),
      Listener: res("AWS::ElasticLoadBalancingV2::Listener", "Lb/Listener/Resource", {
        LoadBalancerArn: ref("Lb"),
        DefaultActions: [{ Type: "forward", TargetGroupArn: ref("Blue") }],
      }),
      Blue: res("AWS::ElasticLoadBalancingV2::TargetGroup", "Blue/Resource"),
      Green: res("AWS::ElasticLoadBalancingV2::TargetGroup", "Green/Resource"),
      Service: res("AWS::ECS::Service", "Service/Resource", {
        LoadBalancers: [
          wrap({
            TargetGroupArn: ref("Blue"),
            AdvancedConfiguration: { AlternateTargetGroupArn: ref("Green") },
          }),
        ],
      }),
    }));
    expect(model).toMatch(/ blue = /);
  });
});
