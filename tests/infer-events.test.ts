import { describe, expect, it } from "vite-plus/test";
import { inferEvents } from "../src/core/infer-events.js";
import { generate } from "../src/core/index.js";
import type { Json } from "../src/core/ir.js";
import { assembly, foldOnly } from "./helpers.js";
import type { TestResource } from "./helpers.js";

const arn = (id: string): Json => ({ "Fn::GetAtt": [id, "Arn"] });
const fn = (path: string): TestResource => ({ type: "AWS::Lambda::Function", path });
const queue = (path: string): TestResource => ({ type: "AWS::SQS::Queue", path });

function infer(resources: Record<string, TestResource>) {
  const { template, absorbedBy } = foldOnly(assembly(resources));
  return inferEvents(template, absorbedBy);
}

const trigger = (from: string, to: string, ...evidence: string[]) => ({
  from,
  to,
  kind: "trigger",
  via: "event-source",
  confidence: "high",
  evidence,
});

describe("event-source inference", () => {
  it("points an EventSourceMapping from its source to the function", () => {
    const { edges, warnings } = infer({
      Fn: fn("Fn/Resource"),
      Jobs: queue("Jobs/Resource"),
      Esm: {
        type: "AWS::Lambda::EventSourceMapping",
        path: "Fn/SqsEventSource:Jobs/Resource",
        properties: { EventSourceArn: arn("Jobs"), FunctionName: { Ref: "Fn" } },
      },
    });
    expect(edges).toEqual([trigger("Jobs", "Fn", "Esm: AWS::Lambda::EventSourceMapping")]);
    expect(warnings).toEqual([]);
  });

  it("points an SNS subscription from the topic to its endpoint", () => {
    const { edges } = infer({
      Topic: { type: "AWS::SNS::Topic", path: "Topic/Resource" },
      Audit: queue("Audit/Resource"),
      Sub: {
        type: "AWS::SNS::Subscription",
        path: "Audit/Topic/Resource",
        properties: { Protocol: "sqs", TopicArn: { Ref: "Topic" }, Endpoint: arn("Audit") },
      },
    });
    expect(edges).toEqual([trigger("Topic", "Audit", "Sub: AWS::SNS::Subscription")]);
  });

  it("points S3 notifications from the bucket to each destination, ignoring the handler", () => {
    const { edges } = infer({
      Bucket: { type: "AWS::S3::Bucket", path: "Bucket/Resource" },
      Q: queue("Q/Resource"),
      Fn: fn("Fn/Resource"),
      Handler: fn("Handler/Resource"),
      Topic: { type: "AWS::SNS::Topic", path: "Topic/Resource" },
      Notifications: {
        type: "Custom::S3BucketNotifications",
        path: "Bucket/Notifications/Resource",
        properties: {
          ServiceToken: arn("Handler"),
          BucketName: { Ref: "Bucket" },
          NotificationConfiguration: {
            LambdaFunctionConfigurations: [
              { Events: ["s3:ObjectRemoved:*"], LambdaFunctionArn: arn("Fn") },
            ],
            QueueConfigurations: [{ Events: ["s3:ObjectCreated:*"], QueueArn: arn("Q") }],
            TopicConfigurations: [{ Events: ["s3:ObjectCreated:*"], TopicArn: { Ref: "Topic" } }],
          },
        },
      },
    });
    expect(edges).toEqual([
      trigger("Bucket", "Fn", "Notifications: Custom::S3BucketNotifications"),
      trigger("Bucket", "Q", "Notifications: Custom::S3BucketNotifications"),
      trigger("Bucket", "Topic", "Notifications: Custom::S3BucketNotifications"),
    ]);
  });

  it("reads NotificationConfiguration written on the bucket itself", () => {
    const { edges } = infer({
      Bucket: {
        type: "AWS::S3::Bucket",
        path: "Bucket/Resource",
        properties: {
          NotificationConfiguration: { TopicConfigurations: [{ Topic: { Ref: "Topic" } }] },
        },
      },
      Topic: { type: "AWS::SNS::Topic", path: "Topic/Resource" },
    });
    expect(edges).toEqual([trigger("Bucket", "Topic", "Bucket: AWS::S3::Bucket")]);
  });

  it("points an EventBridge rule at each target Arn, not at its dead-letter queue", () => {
    const { edges } = infer({
      Rule: {
        type: "AWS::Events::Rule",
        path: "Rule/Resource",
        properties: {
          ScheduleExpression: "rate(5 minutes)",
          Targets: [
            { Arn: arn("Fn"), Id: "Target0", DeadLetterConfig: { Arn: arn("Dlq") } },
            { Arn: arn("Q"), Id: "Target1" },
          ],
        },
      },
      Fn: fn("Fn/Resource"),
      Q: queue("Q/Resource"),
      Dlq: queue("Dlq/Resource"),
    });
    expect(edges).toEqual([
      trigger("Rule", "Fn", "Rule: AWS::Events::Rule"),
      trigger("Rule", "Q", "Rule: AWS::Events::Rule"),
    ]);
  });

  it("merges sources between the same elements into one edge with sorted evidence", () => {
    const esm = (id: string): TestResource => ({
      type: "AWS::Lambda::EventSourceMapping",
      path: `Fn/${id}/Resource`,
      properties: { EventSourceArn: arn("Jobs"), FunctionName: { Ref: "Fn" } },
    });
    const { edges } = infer({
      Fn: fn("Fn/Resource"),
      Jobs: queue("Jobs/Resource"),
      B: esm("B"),
      A: esm("A"),
    });
    expect(edges).toEqual([
      trigger(
        "Jobs",
        "Fn",
        "A: AWS::Lambda::EventSourceMapping",
        "B: AWS::Lambda::EventSourceMapping",
      ),
    ]);
  });

  it("drops a relation from an element to itself", () => {
    const { edges } = infer({
      Fn: fn("Fn/Resource"),
      Q: queue("Fn/Q/Resource"),
      Esm: {
        type: "AWS::Lambda::EventSourceMapping",
        path: "Fn/Esm/Resource",
        properties: { EventSourceArn: arn("Q"), FunctionName: { Ref: "Fn" } },
      },
    });
    expect(edges).toEqual([]);
  });

  it("warns without echoing the value when an end is outside the stack", () => {
    const { edges, warnings } = infer({
      Topic: { type: "AWS::SNS::Topic", path: "Topic/Resource" },
      Sub: {
        type: "AWS::SNS::Subscription",
        path: "Topic/Queue/Resource",
        properties: {
          Protocol: "sqs",
          TopicArn: { Ref: "Topic" },
          Endpoint: "arn:aws:sqs:us-east-1:123456789012:example-com",
        },
      },
      Esm: {
        type: "AWS::Lambda::EventSourceMapping",
        path: "Esm/Resource",
        properties: { EventSourceArn: "arn:aws:kafka:x", FunctionName: "external" },
      },
    });
    expect(edges).toEqual([]);
    expect(warnings).toEqual([
      "Event source Esm (AWS::Lambda::EventSourceMapping): EventSourceArn is not in this stack; no relation inferred.",
      "Event source Sub (AWS::SNS::Subscription): Endpoint is not in this stack; no relation inferred.",
    ]);
    expect(warnings.join("\n")).not.toContain("example-com");
  });

  it.each(["email", "email-json", "sms", "http", "https"])(
    "does not warn about the address of a %s subscription, and relates an endpoint in the stack",
    (protocol) => {
      const subscription = (endpoint: Json) => ({
        Topic: { type: "AWS::SNS::Topic", path: "Topic/Resource" },
        Fn: fn("Fn/Resource"),
        Sub: {
          type: "AWS::SNS::Subscription",
          path: "Topic/Sub/Resource",
          properties: { Protocol: protocol, TopicArn: { Ref: "Topic" }, Endpoint: endpoint },
        },
      });
      expect(infer(subscription("ops@example.com"))).toEqual({
        edges: [],
        warnings: [],
        unlisted: [],
      });
      expect(infer(subscription({ "Fn::GetAtt": ["Fn", "Url"] }))).toEqual({
        edges: [trigger("Topic", "Fn", "Sub: AWS::SNS::Subscription")],
        warnings: [],
        unlisted: [],
      });
    },
  );

  it("names the property when a destination ARN is built outside the stack", () => {
    const outside: Json = {
      "Fn::Sub": "arn:${AWS::Partition}:sqs:${AWS::Region}:${AWS::AccountId}:q",
    };
    const { edges, warnings } = infer({
      Bucket: {
        type: "AWS::S3::Bucket",
        path: "Bucket/Resource",
        properties: { NotificationConfiguration: { QueueConfigurations: [{ Queue: outside }] } },
      },
      Rule: {
        type: "AWS::Events::Rule",
        path: "Rule/Resource",
        properties: { Targets: [{ Arn: outside, Id: "T" }] },
      },
    });
    expect(edges).toEqual([]);
    expect(warnings).toEqual([
      "Event source Bucket (AWS::S3::Bucket): NotificationConfiguration is not in this stack; no relation inferred.",
      "Event source Rule (AWS::Events::Rule): Targets is not in this stack; no relation inferred.",
    ]);
  });

  it("stays silent for sources that declare no ends", () => {
    const { edges, warnings } = infer({
      Bucket: { type: "AWS::S3::Bucket", path: "Bucket/Resource" },
      Rule: { type: "AWS::Events::Rule", path: "Rule/Resource", properties: {} },
      Fn: fn("Fn/Resource"),
      Kafka: {
        type: "AWS::Lambda::EventSourceMapping",
        path: "Fn/Kafka/Resource",
        properties: { FunctionName: { Ref: "Fn" }, SelfManagedEventSource: {} },
      },
    });
    expect(edges).toEqual([]);
    expect(warnings).toEqual([]);
  });
});

describe("event-source and IAM relations together", () => {
  it("keeps one event-source relation when IAM points the same way", () => {
    const { model } = generate(
      assembly({
        Rule: {
          type: "AWS::Events::Rule",
          path: "Rule/Resource",
          properties: { Targets: [{ Arn: { Ref: "Machine" }, Id: "T", RoleArn: arn("RuleRole") }] },
        },
        RuleRole: { type: "AWS::IAM::Role", path: "Rule/EventsRole/Resource" },
        RulePolicy: {
          type: "AWS::IAM::Policy",
          path: "Rule/EventsRole/DefaultPolicy/Resource",
          properties: {
            Roles: [{ Ref: "RuleRole" }],
            PolicyDocument: {
              Statement: [
                { Effect: "Allow", Action: "states:StartExecution", Resource: { Ref: "Machine" } },
              ],
            },
          },
        },
        Machine: { type: "AWS::StepFunctions::StateMachine", path: "Machine/Resource" },
      }),
    );
    expect(model).toContain("rule -[trigger]-> machine {");
    expect(model).not.toContain("-[invoke]->");
  });

  const polling = (
    actions: Json,
    more: Record<string, TestResource> = {},
    source = "AWS::SQS::Queue",
  ) =>
    generate(
      assembly({
        Fn: {
          type: "AWS::Lambda::Function",
          path: "Fn/Resource",
          properties: { Role: arn("FnRole") },
        },
        FnRole: { type: "AWS::IAM::Role", path: "Fn/ServiceRole/Resource" },
        FnPolicy: {
          type: "AWS::IAM::Policy",
          path: "Fn/ServiceRole/DefaultPolicy/Resource",
          properties: {
            Roles: [{ Ref: "FnRole" }],
            PolicyDocument: {
              Statement: [{ Effect: "Allow", Action: actions, Resource: arn("Jobs") }],
            },
          },
        },
        Jobs: { type: source, path: "Jobs/Resource" },
        Esm: {
          type: "AWS::Lambda::EventSourceMapping",
          path: "Fn/Esm/Resource",
          properties: { EventSourceArn: arn("Jobs"), FunctionName: { Ref: "Fn" } },
        },
        ...more,
      }),
    ).model;

  it("draws only the trigger when the receiver's role allows just what its event source mapping polls with", () => {
    const model = polling(["sqs:ReceiveMessage", "sqs:DeleteMessage", "SQS:GetQueueAttributes"]);
    expect(model).not.toContain("fn -[");
    expect(model).toContain(
      [
        "jobs -[trigger]-> fn {",
        "      metadata {",
        "        via 'event-source'",
        "        confidence 'high'",
        "        evidence 'Esm: AWS::Lambda::EventSourceMapping'",
        "        evidence 'FnPolicy: SQS:GetQueueAttributes, sqs:DeleteMessage, sqs:ReceiveMessage'",
      ].join("\n"),
    );
  });

  it.each([
    [
      "AWS::DynamoDB::Table",
      [
        "dynamodb:DescribeStream",
        "dynamodb:GetRecords",
        "dynamodb:GetShardIterator",
        "dynamodb:ListStreams",
      ],
    ],
    [
      "AWS::Kinesis::Stream",
      [
        "kinesis:DescribeStream",
        "kinesis:DescribeStreamConsumer",
        "kinesis:DescribeStreamSummary",
        "kinesis:GetRecords",
        "kinesis:GetShardIterator",
        "kinesis:ListShards",
        "kinesis:ListStreams",
        "kinesis:SubscribeToShard",
      ],
    ],
  ])("draws only the trigger when a %s mapping's receiver may just poll it", (source, actions) => {
    const model = polling(actions, {}, source);
    expect(model).not.toContain("fn -[");
    expect(model).toContain(`evidence 'FnPolicy: ${actions.join(", ")}'`);
  });

  it("keeps an IAM relation with only the actions that the event source mapping does not take", () => {
    const model = polling(["sqs:ReceiveMessage", "sqs:SendMessage"]);
    expect(model).toContain(
      [
        "fn -[write]-> jobs {",
        "      metadata {",
        "        via 'iam'",
        "        confidence 'high'",
        "        evidence 'FnPolicy: sqs:SendMessage'",
      ].join("\n"),
    );
    expect(model).toContain("evidence 'FnPolicy: sqs:ReceiveMessage'");
  });

  it("keeps the IAM relations of principals that no event source mapping feeds", () => {
    const model = polling("sqs:ReceiveMessage", {
      Other: {
        type: "AWS::Lambda::Function",
        path: "Other/Resource",
        properties: { Role: arn("OtherRole") },
      },
      OtherRole: { type: "AWS::IAM::Role", path: "Other/ServiceRole/Resource" },
      OtherPolicy: {
        type: "AWS::IAM::Policy",
        path: "Other/ServiceRole/DefaultPolicy/Resource",
        properties: {
          Roles: [{ Ref: "OtherRole" }],
          PolicyDocument: {
            Statement: [{ Effect: "Allow", Action: "sqs:ReceiveMessage", Resource: arn("Jobs") }],
          },
        },
      },
    });
    expect(model).toContain("other -[read]-> jobs {");
    expect(model).not.toContain("fn -[read]-> jobs {");
  });

  it("keeps an IAM relation to a source when no event source mapping reads it", () => {
    const model = polling("sqs:ReceiveMessage", {
      Esm: { type: "AWS::SQS::Queue", path: "Other/Resource" },
    });
    expect(model).toContain("fn -[read]-> jobs {");
  });
});
