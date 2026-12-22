import { describe, expect, it } from "vite-plus/test";
import { inferEvents } from "../src/core/infer-events.js";
import { generate } from "../src/core/index.js";
import type { Json } from "../src/core/ir.js";
import { assembly, foldOnly, multiStackAssembly } from "./helpers.js";
import type { TestResource } from "./helpers.js";
import { relations } from "./relations.js";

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
      "Event source Bucket (AWS::S3::Bucket): NotificationConfiguration.QueueConfigurations.Queue is not in this stack; no relation inferred.",
      "Event source Rule (AWS::Events::Rule): Targets.Arn is not in this stack; no relation inferred.",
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

describe("event pattern inference", () => {
  const detector = (path: string): TestResource => ({
    type: "AWS::GuardDuty::Detector",
    path,
    properties: { Enable: true },
  });
  const hub = (path: string): TestResource => ({ type: "AWS::SecurityHub::Hub", path });
  const rule = (pattern: Json, more: Record<string, Json> = {}): TestResource => ({
    type: "AWS::Events::Rule",
    path: "Findings/Resource",
    properties: { EventPattern: pattern, ...more },
  });
  const findings = { source: ["aws.guardduty"], "detail-type": ["GuardDuty Finding"] };
  const toRule = (from: string, ...evidence: string[]) => ({
    from,
    to: "findings",
    kind: "trigger",
    via: "event-source",
    confidence: "medium",
    evidence,
  });
  const fromDetector = toRule(
    "detector",
    "Detector: AWS::GuardDuty::Detector source aws.guardduty",
    "Findings: AWS::Events::Rule",
  );
  const inferred = (resources: Record<string, TestResource>) => {
    const { model, warnings } = generate(assembly(resources));
    return { relations: relations(model), warnings };
  };

  it.each([
    ["the source in an array", findings],
    ["the source in one string", { source: "aws.guardduty" }],
    ["a prefix filter beside the source", { source: [{ prefix: "aws." }, "aws.guardduty"] }],
    [
      "CloudTrail API calls beside findings in detail-type",
      { ...findings, "detail-type": ["GuardDuty Finding", "AWS API Call via CloudTrail"] },
    ],
  ])(
    "starts a GuardDuty rule at the stack's one detector when its pattern has %s",
    (_, pattern) => {
      expect(
        inferred({ Detector: detector("Detector/Resource"), Findings: rule(pattern) }),
      ).toEqual({
        relations: [fromDetector],
        warnings: [],
      });
    },
  );

  it.each<Json>(["default", { "Fn::Sub": "default" }])(
    "reads the default bus named by its name as the default bus: %j",
    (name) => {
      const { relations } = inferred({
        Detector: detector("Detector/Resource"),
        Findings: rule(findings, { EventBusName: name }),
      });
      expect(relations).toEqual([fromDetector]);
    },
  );

  const defaultBusArn = (partition: Json, region: Json, account: Json): Json => ({
    "Fn::Join": ["", ["arn:", partition, ":events:", region, ":", account, ":event-bus/default"]],
  });
  it.each<[string, Json]>([
    [
      "an ARN joined from pseudo parameters, as CfnRule synthesizes it",
      defaultBusArn({ Ref: "AWS::Partition" }, { Ref: "AWS::Region" }, { Ref: "AWS::AccountId" }),
    ],
    [
      "an ARN substituted from pseudo parameters",
      {
        "Fn::Sub":
          "arn:${AWS::Partition}:events:${AWS::Region}:${AWS::AccountId}:event-bus/default",
      },
    ],
  ])("reads the default bus named by %s as the default bus", (_, name) => {
    const { relations } = inferred({
      Detector: detector("Detector/Resource"),
      Findings: rule(findings, { EventBusName: name }),
    });
    expect(relations).toEqual([fromDetector]);
  });

  const busIn = (region: Json, account: Json) => defaultBusArn("aws", region, account);
  const ownRegion = { Ref: "AWS::Region" };
  const ownAccount = { Ref: "AWS::AccountId" };
  it.each<[string, string, Json, boolean]>([
    ["the stack's own", "123456789012/us-east-1", busIn("us-east-1", "123456789012"), true],
    [
      "the stack's own, in another partition",
      "123456789012/cn-north-1",
      "arn:aws-cn:events:cn-north-1:123456789012:event-bus/default",
      true,
    ],
    ["another account's", "123456789012/us-east-1", busIn("us-east-1", "999999999999"), false],
    ["another region's", "123456789012/us-east-1", busIn("eu-west-1", "123456789012"), false],
    [
      "another account's in the stack's region",
      "123456789012/us-east-1",
      busIn(ownRegion, "999999999999"),
      false,
    ],
    [
      "another region's in the stack's account",
      "123456789012/us-east-1",
      busIn("eu-west-1", ownAccount),
      false,
    ],
    [
      "in a literal region that is the stack's, beside a pseudo account",
      "unknown-account/us-east-1",
      busIn("us-east-1", ownAccount),
      true,
    ],
    [
      "in a literal account that is the stack's, beside a pseudo region",
      "123456789012/unknown-region",
      busIn(ownRegion, "123456789012"),
      true,
    ],
    [
      "in a literal account the stack does not know as its own",
      "unknown-account/us-east-1",
      busIn("us-east-1", "123456789012"),
      false,
    ],
    [
      "in a literal region the stack does not know as its own",
      "123456789012/unknown-region",
      busIn("us-east-1", "123456789012"),
      false,
    ],
    ["with its fields swapped", "123456789012/us-east-1", busIn(ownAccount, ownRegion), false],
  ])("compares the place of a default bus that is %s", (_, environment, name, drawn) => {
    const resources = {
      Detector: detector("Detector/Resource"),
      Findings: rule(findings, { EventBusName: name }),
    };
    const { model, warnings } = generate(
      multiStackAssembly({ S: { environment: `aws://${environment}`, resources } }),
    );
    expect({ relations: relations(model), warnings }).toEqual({
      relations: drawn ? [fromDetector] : [],
      warnings: [],
    });
  });

  it("compares a bus ARN in a nested stack with the place of its parent", () => {
    const drawn = (account: string) =>
      relations(
        generate(
          multiStackAssembly({
            S: {
              environment: "aws://123456789012/us-east-1",
              resources: { Detector: detector("Detector/Resource") },
              nested: {
                Guard: {
                  resources: {
                    Findings: rule(findings, { EventBusName: busIn("us-east-1", account) }),
                  },
                },
              },
            },
          }),
        ).model,
      );
    expect(drawn("123456789012")).toHaveLength(1);
    expect(drawn("999999999999")).toEqual([]);
  });

  it("starts a rule whose source names Security Hub at the stack's one hub", () => {
    const { relations } = inferred({
      Hub: hub("Hub/Resource"),
      Findings: rule({ source: ["aws.securityhub"] }),
    });
    expect(relations).toEqual([
      toRule(
        "hub",
        "Findings: AWS::Events::Rule",
        "Hub: AWS::SecurityHub::Hub source aws.securityhub",
      ),
    ]);
  });

  it("credits every emitter of the one element, from each source the rule names, in one relation", () => {
    const { relations } = inferred({
      Sec: detector("Sec/Resource"),
      Backup: detector("Sec/Backup"),
      Hub: hub("Sec/Hub"),
      Findings: rule({ source: ["aws.securityhub", "aws.guardduty"] }),
    });
    expect(relations).toEqual([
      toRule(
        "sec",
        "Backup: AWS::GuardDuty::Detector source aws.guardduty",
        "Findings: AWS::Events::Rule",
        "Hub: AWS::SecurityHub::Hub source aws.securityhub",
        "Sec: AWS::GuardDuty::Detector source aws.guardduty",
      ),
    ]);
  });

  it("starts each rule at the emitter of the source it names", () => {
    const { model } = generate(
      assembly({
        Detector: detector("Detector/Resource"),
        Hub: hub("Hub/Resource"),
        Guard: { ...rule({ source: ["aws.guardduty"] }), path: "Guard/Resource" },
        Both: { ...rule({ source: ["aws.guardduty", "aws.securityhub"] }), path: "Both/Resource" },
      }),
    );
    expect(relations(model).map(({ from, to, evidence }) => [from, to, evidence])).toEqual([
      [
        "detector",
        "both",
        ["Both: AWS::Events::Rule", "Detector: AWS::GuardDuty::Detector source aws.guardduty"],
      ],
      [
        "detector",
        "guard",
        ["Detector: AWS::GuardDuty::Detector source aws.guardduty", "Guard: AWS::Events::Rule"],
      ],
      [
        "hub",
        "both",
        ["Both: AWS::Events::Rule", "Hub: AWS::SecurityHub::Hub source aws.securityhub"],
      ],
    ]);
  });

  it.each<[string, Record<string, TestResource>, Json, Record<string, Json>?]>([
    ["two detectors in two elements", { Other: detector("Other/Resource") }, findings],
    ["a custom event bus", {}, findings, { EventBusName: "audit" }],
    ["a custom event bus by Ref", {}, findings, { EventBusName: { Ref: "Bus" } }],
    [
      "a custom event bus by ARN",
      {},
      findings,
      {
        EventBusName: {
          "Fn::Sub": "arn:aws:events:${AWS::Region}:${AWS::AccountId}:event-bus/audit",
        },
      },
    ],
    [
      "a bus ARN of another service",
      {},
      findings,
      {
        EventBusName: {
          "Fn::Sub": "arn:aws:sns:${AWS::Region}:${AWS::AccountId}:event-bus/default",
        },
      },
    ],
    [
      "a default bus ARN with text before it",
      {},
      findings,
      {
        EventBusName: {
          "Fn::Sub": "x-arn:aws:events:${AWS::Region}:${AWS::AccountId}:event-bus/default",
        },
      },
    ],
    [
      "a default bus ARN with an empty partition",
      {},
      findings,
      {
        EventBusName: {
          "Fn::Sub": "arn::events:${AWS::Region}:${AWS::AccountId}:event-bus/default",
        },
      },
    ],
    [
      "a bus ARN with a resource after default",
      {},
      findings,
      {
        EventBusName: {
          "Fn::Sub": "arn:aws:events:${AWS::Region}:${AWS::AccountId}:event-bus/default-2",
        },
      },
    ],
    [
      "a bus ARN joined from a resource's attribute",
      {},
      findings,
      {
        EventBusName: defaultBusArn(
          "aws",
          { Ref: "AWS::Region" },
          { "Fn::GetAtt": ["Bus", "Name"] },
        ),
      },
    ],
    [
      "only CloudTrail API calls",
      {},
      { ...findings, "detail-type": ["AWS API Call via CloudTrail"] },
    ],
    [
      "only CloudTrail API calls in one string",
      {},
      { ...findings, "detail-type": "AWS API Call via CloudTrail" },
    ],
    ["a source with no emitter type", {}, { source: ["aws.health", "aws.config", "aws.ec2"] }],
    ["a prefix filter alone", {}, { source: [{ prefix: "aws.guardduty" }] }],
    ["no source", {}, { "detail-type": ["GuardDuty Finding"] }],
    ["a pattern that is not an object", {}, "aws.guardduty"],
  ])("draws no relation and warns of nothing for %s", (_, more, pattern, props = {}) => {
    expect(
      inferred({
        Detector: detector("Detector/Resource"),
        ...more,
        Findings: rule(pattern, props),
      }),
    ).toEqual({ relations: [], warnings: [] });
  });

  it("draws nothing to a rule without a pattern, or from a detector no rule names", () => {
    expect(
      inferred({
        Detector: detector("Detector/Resource"),
        Findings: {
          type: "AWS::Events::Rule",
          path: "Findings/Resource",
          properties: { ScheduleExpression: "rate(1 hour)" },
        },
        Hub: hub("Hub/Resource"),
        Health: { ...rule({ source: ["aws.health"] }), path: "Health/Resource" },
      }),
    ).toEqual({ relations: [], warnings: [] });
  });

  it("leaves a rule that its detector's element holds without a relation to itself", () => {
    expect(
      inferred({
        Detector: detector("Detector/Resource"),
        Findings: { ...rule(findings), path: "Detector/Findings/Resource" },
      }),
    ).toEqual({ relations: [], warnings: [] });
  });

  it("counts no detector that CDK's internals hold", () => {
    const internal = { Internal: detector("AWS679f53fac002430cb0da5b7982bd2287/Detector") };
    expect(inferred({ ...internal, Findings: rule(findings) }).relations).toEqual([]);
    expect(
      inferred({ ...internal, Detector: detector("Detector/Resource"), Findings: rule(findings) })
        .relations,
    ).toEqual([fromDetector]);
  });

  it.each([
    ["the detector", { Detector: detector("Detector/Resource") }, { Findings: rule(findings) }, 1],
    ["the rule", { Findings: rule(findings) }, { Detector: detector("Detector/Resource") }, 1],
    [
      "one of two detectors",
      { Detector: detector("Detector/Resource") },
      { Findings: rule(findings), Other: detector("Other/Resource") },
      0,
    ],
  ])("draws the same model when %s sits in a nested stack", (_, inner, outer, drawn) => {
    const flat = generate(
      assembly({
        ...outer,
        ...Object.fromEntries(
          Object.entries(inner).map(([id, each]) => [id, { ...each, path: `Guard/${each.path}` }]),
        ),
      }),
    );
    const nested = generate(
      multiStackAssembly({ S: { resources: outer, nested: { Guard: { resources: inner } } } }),
    );
    expect(relations(flat.model)).toHaveLength(drawn);
    expect(nested).toEqual(flat);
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
