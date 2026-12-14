import { describe, expect, it } from "vite-plus/test";
import { BUILD_THE_ARN, NAME_THE_RESOURCE } from "../src/core/infer-iam.js";
import {
  classify,
  importKey,
  inferIam,
  kindFor,
  outputKey,
  referencedIds,
} from "../src/core/infer-iam.js";
import { generate } from "../src/core/index.js";
import type { Json } from "../src/core/ir.js";
import { assembly, foldOnly } from "./helpers.js";
import type { TestResource } from "./helpers.js";

const arn = (id: string): Json => ({ "Fn::GetAtt": [id, "Arn"] });
const fn = (path: string, role = "FnRole"): TestResource => ({
  type: "AWS::Lambda::Function",
  path,
  properties: { Role: arn(role) },
});
const role = (path: string): TestResource => ({ type: "AWS::IAM::Role", path });
const policy = (
  path: string,
  statements: Json,
  roles: Json = [{ Ref: "FnRole" }],
): TestResource => ({
  type: "AWS::IAM::Policy",
  path,
  properties: { PolicyDocument: { Statement: statements, Version: "2012-10-17" }, Roles: roles },
});
const allow = (Action: Json, Resource: Json): Json => ({ Effect: "Allow", Action, Resource });

function base(statements: Json): Record<string, TestResource> {
  return {
    Fn: fn("Fn/Resource"),
    FnRole: role("Fn/ServiceRole/Resource"),
    FnPolicy: policy("Fn/ServiceRole/DefaultPolicy/Resource", statements),
    Table: { type: "AWS::DynamoDB::Table", path: "Table/Resource" },
    Bucket: { type: "AWS::S3::Bucket", path: "Bucket/Resource" },
    Topic: { type: "AWS::SNS::Topic", path: "Topic/Resource" },
  };
}

function infer(resources: Record<string, TestResource>) {
  const { template, absorbedBy } = foldOnly(assembly(resources));
  return inferIam(template, absorbedBy);
}

describe("IAM action classification", () => {
  it.each([
    ["dynamodb:GetItem", ["read"]],
    ["s3:GetObject*", ["read"]],
    ["s3:List*", ["read"]],
    ["dynamodb:Query", ["read"]],
    ["dynamodb:Scan", ["read"]],
    ["sqs:ReceiveMessage", ["read"]],
    ["dynamodb:PutItem", ["write"]],
    ["dynamodb:UpdateItem", ["write"]],
    ["s3:DeleteObject*", ["write"]],
    ["sqs:SendMessage", ["write"]],
    ["sns:Publish", ["publish"]],
    ["events:PutEvents", ["publish"]],
    ["lambda:InvokeFunction", ["invoke"]],
    ["states:StartExecution", ["invoke"]],
    ["S3:getobject", ["read"]],
    ["*", ["read", "write"]],
    ["s3:*", ["read", "write"]],
    ["kms:Decrypt", []],
    ["kms:Describe*", []],
    ["dynamodb:DescribeTable", []],
    ["sqs:GetQueueUrl", []],
    ["sqs:GetQueueAttributes", []],
    ["s3:GetBucketLocation", []],
    ["dynamodb:BatchGetItem", []],
    ["dynamodb:QueryX", []],
    ["s3:Abort*", []],
    ["lambda:InvokeFunctionUrl", []],
  ])("%s → %j", (action, classes) => {
    expect(classify(action)).toEqual(classes);
  });
  it.each([
    [["dynamodb:GetItem", "dynamodb:PutItem"], "readwrite"],
    [["s3:*"], "readwrite"],
    [["dynamodb:GetItem", "kms:Decrypt"], "read"],
    [["sqs:SendMessage"], "write"],
    [["sns:Publish", "sns:GetTopicAttributes"], "publish"],
    [["lambda:InvokeFunction", "lambda:GetFunction", "sns:Publish"], "invoke"],
    [["kms:Decrypt", "kms:GenerateDataKey*"], "uses"],
    [
      ["kms:Decrypt*", "kms:Describe*", "kms:Encrypt*", "kms:GenerateDataKey*", "kms:ReEncrypt*"],
      "uses",
    ],
    [["dynamodb:DescribeTable", "dynamodb:PutItem", "dynamodb:DeleteItem"], "write"],
    [["sqs:GetQueueAttributes", "sqs:GetQueueUrl", "sqs:SendMessage"], "write"],
    [["s3:GetBucketLocation", "s3:PutObject"], "write"],
    [["dynamodb:DescribeTable", "dynamodb:GetItem"], "read"],
    [[], "uses"],
  ])("%j → %s", (actions, kind) => {
    expect(kindFor(actions)).toBe(kind);
  });
});

describe("referencedIds", () => {
  it("adds the outputKey of a stack output read with either Fn::GetAtt form", () => {
    expect(referencedIds({ "Fn::GetAtt": ["N", "Outputs.QArn"] })).toEqual([
      "N",
      outputKey("N", "QArn"),
    ]);
    expect(referencedIds({ "Fn::GetAtt": "N.Outputs.QArn" })).toEqual(["N", "N.Outputs.QArn"]);
    expect(referencedIds({ "Fn::GetAtt": ["N", "OutputsX"] })).toEqual(["N"]);
  });
  it("reads Ref, both Fn::GetAtt forms, Fn::Join and Fn::Sub", () => {
    expect(referencedIds({ Ref: "A" })).toEqual(["A"]);
    expect(referencedIds({ "Fn::GetAtt": ["B", "Arn"] })).toEqual(["B"]);
    expect(referencedIds({ "Fn::GetAtt": "C.Arn" })).toEqual(["C"]);
    expect(referencedIds({ "Fn::GetAtt": "C" })).toEqual(["C"]);
    // A crossRegionReferences reader attribute is its SSM path, read as an import of that name.
    expect(referencedIds({ "Fn::GetAtt": ["Reader", "/cdk/exports/E/x"] })).toEqual([
      importKey("/cdk/exports/E/x"),
    ]);
    expect(referencedIds({ "Fn::GetAtt": ["R", "cdk/exports/E/x"] })).toEqual(["R"]);
    expect(referencedIds({ "Fn::GetAtt": ["R", 1] })).toEqual(["R"]);
    expect(referencedIds({ "Fn::Join": ["", [{ "Fn::GetAtt": ["D", "Arn"] }, "/*"]] })).toEqual([
      "D",
    ]);
    expect(
      referencedIds({ "Fn::Sub": "arn:${AWS::Partition}:x:${E}/${F.Arn}/${!Literal}" }),
    ).toEqual(["AWS::Partition", "E", "F"]);
    expect(referencedIds({ "Fn::Sub": ["${G}/${Local}", { Local: { Ref: "H" } }] })).toEqual([
      "G",
      "H",
    ]);
    expect(referencedIds({ "Fn::Sub": [1, []] })).toEqual([]);
    expect(referencedIds({ "Fn::Select": [0, [{ Ref: "I" }]], Ref: 3, "Fn::GetAtt": [1] })).toEqual(
      ["I"],
    );
    expect(referencedIds(["*", 1, null, true])).toEqual([]);
    expect(referencedIds(undefined)).toEqual([]);
  });
  it("names a literal Fn::ImportValue by a key no logical id can equal, and reads inside a computed one", () => {
    expect(referencedIds({ "Fn::ImportValue": "Data:Arn" })).toEqual([importKey("Data:Arn")]);
    expect(importKey("Data:Arn")).not.toMatch(/^[A-Za-z0-9]+$/);
    expect(importKey("A")).not.toBe(importKey("B"));
    expect(referencedIds({ "Fn::ImportValue": { "Fn::Sub": "${Env}-arn" } })).toEqual(["Env"]);
  });
});

describe("IAM policy inference", () => {
  it("draws principal → target with kind, via, confidence and evidence", () => {
    expect(
      infer(base([allow(["dynamodb:PutItem", "dynamodb:DescribeTable"], [arn("Table")])])),
    ).toEqual({
      triggers: [],
      cdkPipelines: [],
      unspecificWarnings: [],
      edges: [
        {
          from: "Fn",
          to: "Table",
          kind: "write",
          via: "iam",
          confidence: "high",
          evidence: ["FnPolicy: dynamodb:DescribeTable, dynamodb:PutItem"],
        },
      ],
      warnings: [],
    });
  });
  it("resolves Join and Sub resources and merges every grant on the same pair into one edge", () => {
    const resources = base([
      allow("s3:GetObject*", [arn("Bucket"), { "Fn::Join": ["", [arn("Bucket"), "/*"]] }]),
      allow(["sns:Publish"], { Ref: "Topic" }),
    ]);
    resources.Second = policy(
      "Fn/Extra/Resource",
      allow("s3:PutObject", { "Fn::Sub": "${Bucket.Arn}/*" }),
    );
    const { edges, warnings } = infer(resources);
    expect(warnings).toEqual([]);
    expect(edges.map((e) => [e.from, e.to, e.kind, e.evidence])).toEqual([
      ["Fn", "Bucket", "readwrite", ["FnPolicy: s3:GetObject*", "Second: s3:PutObject"]],
      ["Fn", "Topic", "publish", ["FnPolicy: sns:Publish"]],
    ]);
  });
  it("orders edges by principal, then target, and each edge's evidence by policy", () => {
    const resources = base([allow("sns:Publish", [{ Ref: "Topic" }, { Ref: "Table" }])]);
    resources.FnPolicy = policy(
      "Fn/ServiceRole/DefaultPolicy/Resource",
      allow("sns:Publish", [{ Ref: "Topic" }, arn("Table")]),
      [{ Ref: "OtherRole" }, { Ref: "FnRole" }],
    );
    resources.FnRole = {
      ...role("Fn/ServiceRole/Resource"),
      properties: {
        Policies: [
          {
            PolicyName: "Zeta",
            PolicyDocument: { Statement: [allow("sns:Publish", { Ref: "Topic" })] },
          },
          {
            PolicyName: "Alpha",
            PolicyDocument: { Statement: [allow("sns:Publish", { Ref: "Topic" })] },
          },
        ],
      },
    };
    resources.Other = fn("Other/Resource", "OtherRole");
    resources.OtherRole = role("Other/ServiceRole/Resource");
    expect(infer(resources).edges.map((e) => [e.from, e.to, e.evidence])).toEqual([
      ["Fn", "Table", ["FnPolicy: sns:Publish"]],
      [
        "Fn",
        "Topic",
        ["FnPolicy: sns:Publish", "FnRole/Alpha: sns:Publish", "FnRole/Zeta: sns:Publish"],
      ],
      ["Other", "Table", ["FnPolicy: sns:Publish"]],
      ["Other", "Topic", ["FnPolicy: sns:Publish"]],
    ]);
  });
  it("turns the grant a function polls its event source with into a trigger with high confidence", () => {
    const resources = base([allow(["sqs:ReceiveMessage", "sqs:DeleteMessage"], arn("Queue"))]);
    resources.Queue = { type: "AWS::SQS::Queue", path: "Queue/Resource" };
    resources.Mapping = {
      type: "AWS::Lambda::EventSourceMapping",
      path: "Fn/SqsEventSource/Resource",
      properties: { FunctionName: { Ref: "Fn" }, EventSourceArn: arn("Queue") },
    };
    expect(infer(resources)).toMatchObject({
      edges: [],
      triggers: [
        {
          from: "Queue",
          to: "Fn",
          kind: "trigger",
          via: "event-source",
          confidence: "high",
          evidence: ["FnPolicy: sqs:DeleteMessage, sqs:ReceiveMessage"],
        },
      ],
    });
  });
  it("draws invoke between functions and uses for unclassified actions", () => {
    const resources = base([
      allow("lambda:InvokeFunction", [arn("Other"), { "Fn::Join": ["", [arn("Other"), ":*"]] }]),
      allow(["kms:Decrypt"], arn("Key")),
    ]);
    resources.Other = fn("Other/Resource", "OtherRole");
    resources.OtherRole = role("Other/ServiceRole/Resource");
    resources.Key = { type: "AWS::KMS::Key", path: "Key/Resource" };
    expect(infer(resources).edges.map((e) => [e.from, e.to, e.kind])).toEqual([
      ["Fn", "Key", "uses"],
      ["Fn", "Other", "invoke"],
    ]);
  });
  it('warns and draws nothing for Resource "*" or resources outside the stack', () => {
    expect(
      infer(
        base([
          allow(["xray:PutTraceSegments", "xray:PutTelemetryRecords"], "*"),
          allow(["xray:PutTraceSegments", "s3:GetObject"], "*"),
          allow("s3:GetObject", ["arn:aws:s3:::elsewhere/*", { Ref: "BootstrapVersion" }]),
        ]),
      ),
    ).toEqual({
      triggers: [],
      cdkPipelines: [],
      unspecificWarnings: [
        'IAM policy FnPolicy: Resource "*" for xray:PutTraceSegments, xray:PutTelemetryRecords; ' +
          'no relation inferred. If the statement is for a resource in this stack, name that resource in Resource instead of "*".',
      ],
      edges: [],
      warnings: [
        'IAM policy FnPolicy: Resource "*" for xray:PutTraceSegments, s3:GetObject; ' +
          'no relation inferred. If the statement is for a resource in this stack, name that resource in Resource instead of "*".',
        'IAM policy FnPolicy: resource "arn:aws:s3:::elsewhere/*" is not in this stack; no relation inferred. ' +
          "If it is in this stack, build the ARN from the resource (Ref or Fn::GetAtt, such as a construct's ARN attribute), or fix the name so that it matches the resource.",
        `IAM policy FnPolicy: resource {"Ref":"BootstrapVersion"} is not in this stack; no relation inferred. ${BUILD_THE_ARN}`,
      ],
    });
  });
  it("drops self-edges, Deny, empty and auxiliary-only targets silently", () => {
    const resources = base([
      allow(["logs:PutLogEvents"], arn("Logs")),
      { Effect: "Deny", Action: "s3:*", Resource: arn("Bucket") },
      { Action: "s3:GetObject", Resource: arn("Bucket") },
      allow([], arn("Bucket")),
      allow("iam:PassRole", arn("Loose")),
      "not a statement",
    ]);
    resources.Logs = { type: "AWS::Logs::LogGroup", path: "Fn/LogGroup/Resource" };
    resources.Loose = role("Loose/Resource");
    expect(infer(resources)).toEqual({
      edges: [],
      triggers: [],
      warnings: [],
      cdkPipelines: [],
      unspecificWarnings: [],
    });
  });
  it("warns about NotAction and NotResource statements", () => {
    const { edges, warnings } = infer(
      base([
        { Effect: "Allow", NotAction: "s3:DeleteObject", Resource: arn("Bucket") },
        { Effect: "Allow", Action: "s3:GetObject", NotResource: arn("Bucket") },
      ]),
    );
    expect(edges).toEqual([]);
    expect(warnings).toEqual([
      "IAM policy FnPolicy: NotAction/NotResource statements are not inferred.",
      "IAM policy FnPolicy: NotAction/NotResource statements are not inferred.",
    ]);
  });
  it("draws nothing and warns nothing for an Allow statement without actions or resources", () => {
    expect(
      infer(
        base([
          { Effect: "Allow", Resource: "*" },
          { Effect: "Allow", Action: "dynamodb:GetItem" },
          allow([], "*"),
          allow([], "arn:aws:s3:::elsewhere/*"),
        ]),
      ),
    ).toEqual({ edges: [], triggers: [], warnings: [], cdkPipelines: [], unspecificWarnings: [] });
  });
  it("skips null statements and actions that are not text", () => {
    const writes = { "Fn::If": ["Writes", "dynamodb:PutItem", { Ref: "AWS::NoValue" }] };
    const { edges, warnings } = infer(
      base([null, allow(["dynamodb:GetItem", writes], arn("Table"))]),
    );
    expect(edges.map((e) => [e.from, e.to, e.kind, e.evidence])).toEqual([
      ["Fn", "Table", "read", ["FnPolicy: dynamodb:GetItem"]],
    ]);
    expect(warnings).toEqual([]);
  });
  it("takes no principal from a resource that no element holds", () => {
    const setup = (roleId: string): TestResource => ({
      type: "Custom::Setup",
      path: "Setup/Default",
      properties: {
        ServiceToken: "arn:aws:lambda:us-east-1:1:function:setup",
        RoleArn: arn(roleId),
      },
    });
    const shared = base([allow("dynamodb:GetItem", arn("Table"))]);
    shared.Setup = setup("FnRole");
    expect(infer(shared).edges.map((e) => [e.from, e.to])).toEqual([["Fn", "Table"]]);
    expect(
      infer({
        SetupRole: role("SetupRole/Resource"),
        SetupPolicy: policy(
          "SetupRole/DefaultPolicy/Resource",
          [allow("dynamodb:GetItem", arn("Table"))],
          [{ Ref: "SetupRole" }],
        ),
        Setup: setup("SetupRole"),
        Table: { type: "AWS::DynamoDB::Table", path: "Table/Resource" },
      }),
    ).toEqual({
      edges: [],
      triggers: [],
      warnings: [
        "IAM policy SetupPolicy: no element in this stack uses its roles; no relation inferred.",
      ],
      cdkPipelines: [],
      unspecificWarnings: [],
    });
  });
  it("accepts a single statement object", () => {
    expect(infer(base(allow("dynamodb:GetItem", arn("Table")))).edges.map((e) => e.kind)).toEqual([
      "read",
    ]);
  });
  it("draws one edge per resource that uses the role, via Role or TaskRoleArn", () => {
    const resources = base([allow("dynamodb:GetItem", arn("Table"))]);
    resources.Twin = fn("Twin/Resource");
    resources.Task = {
      type: "AWS::ECS::TaskDefinition",
      path: "Web/TaskDef/Resource",
      properties: { TaskRoleArn: arn("FnRole"), ExecutionRoleArn: arn("ExecRole") },
    };
    resources.ExecRole = role("Web/TaskDef/ExecutionRole/Resource");
    resources.Profile = {
      type: "AWS::EC2::LaunchTemplate",
      path: "Profile/Resource",
      properties: { Roles: [{ Ref: "FnRole" }], RoleName: { Ref: "FnRole" } },
    };
    resources.Reader = {
      type: "AWS::Lambda::Function",
      path: "Reader/Resource",
      properties: { Role: arn("ExecRole"), Environment: { Variables: { ROLE: arn("FnRole") } } },
    };
    expect(infer(resources).edges.map((e) => [e.from, e.to])).toEqual([
      ["Fn", "Table"],
      ["Twin", "Table"],
      ["Web/TaskDef", "Table"],
    ]);
  });
  it("makes an API integration that assumes the role its principal", () => {
    const grant = (id: string) =>
      policy(
        `${id}/DefaultPolicy/Resource`,
        [allow("sqs:SendMessage", arn("Queue"))],
        [{ Ref: id }],
      );
    const resources: Record<string, TestResource> = {
      Queue: { type: "AWS::SQS::Queue", path: "Queue/Resource" },
      Rest: { type: "AWS::ApiGateway::RestApi", path: "Rest/Resource" },
      Post: {
        type: "AWS::ApiGateway::Method",
        path: "Rest/Default/POST/Resource",
        properties: { RestApiId: { Ref: "Rest" }, Integration: { Credentials: arn("RestRole") } },
      },
      RestRole: role("RestRole/Resource"),
      RestRolePolicy: grant("RestRole"),
      Http: { type: "AWS::ApiGatewayV2::Api", path: "Http/Resource" },
      Send: {
        type: "AWS::ApiGatewayV2::Integration",
        path: "Http/Send/Resource",
        properties: { ApiId: { Ref: "Http" }, CredentialsArn: arn("HttpRole") },
      },
      HttpRole: role("HttpRole/Resource"),
      HttpRolePolicy: grant("HttpRole"),
    };
    const { edges, warnings } = infer(resources);
    expect(edges.map((e) => [e.from, e.to, e.kind])).toEqual([
      ["Http", "Queue", "write"],
      ["Rest", "Queue", "write"],
    ]);
    expect(warnings).toEqual([]);
  });
  it("falls back to the element that absorbed the role", () => {
    const resources: Record<string, TestResource> = {
      Job: { type: "AWS::Batch::JobDefinition", path: "Job/Resource" },
      JobRole: role("Job/Role/Resource"),
      JobPolicy: policy(
        "Job/Role/DefaultPolicy/Resource",
        [allow("sqs:SendMessage", arn("Queue"))],
        [{ Ref: "JobRole" }],
      ),
      Queue: { type: "AWS::SQS::Queue", path: "Queue/Resource" },
    };
    expect(infer(resources).edges.map((e) => [e.from, e.to, e.kind])).toEqual([
      ["Job", "Queue", "write"],
    ]);
  });
  it("takes the role a flow log delivers with and the role a Config remediation runs with", () => {
    const remediation = (Parameters: Json): TestResource => ({
      type: "AWS::Config::RemediationConfiguration",
      path: "Remediation/Resource",
      properties: { Parameters },
    });
    const resources = (user: TestResource): Record<string, TestResource> => ({
      User: user,
      FnRole: role("Role/Resource"),
      FnPolicy: policy("Role/DefaultPolicy/Resource", [allow("s3:PutObject", arn("Bucket"))]),
      Bucket: { type: "AWS::S3::Bucket", path: "Bucket/Resource" },
    });
    const drawn = (user: TestResource) =>
      infer(resources(user)).edges.map((e) => [e.from, e.to, e.kind]);
    expect(
      drawn({
        type: "AWS::EC2::FlowLog",
        path: "FlowLog/Resource",
        properties: { DeliverLogsPermissionArn: arn("FnRole") },
      }),
    ).toEqual([["FlowLog", "Bucket", "write"]]);
    expect(
      drawn(remediation({ AutomationAssumeRole: { StaticValue: { Values: [arn("FnRole")] } } })),
    ).toEqual([["Remediation", "Bucket", "write"]]);
    const warning =
      "IAM policy FnPolicy: no element in this stack uses its roles; no relation inferred.";
    for (const Parameters of [
      { GroupId: { StaticValue: { Values: [arn("FnRole")] } } },
      { AutomationAssumeRole: arn("FnRole") },
      { AutomationAssumeRole: { ResourceValue: arn("FnRole") } },
      arn("FnRole"),
    ])
      expect(infer(resources(remediation(Parameters))).warnings).toEqual([warning]);
  });
  it("warns when a resource here refers to the policy's roles but no element uses them", () => {
    const loose = (roles: Json): Record<string, TestResource> => ({
      LooseRole: role("LooseRole/Resource"),
      LoosePolicy: policy(
        "LooseRole/DefaultPolicy/Resource",
        [allow("sqs:SendMessage", arn("Queue"))],
        roles,
      ),
      Queue: { type: "AWS::SQS::Queue", path: "Queue/Resource" },
    });
    const warning =
      "IAM policy LoosePolicy: no element in this stack uses its roles; no relation inferred.";
    const result = (warnings: string[]) => ({
      edges: [],
      warnings,
      triggers: [],
      cdkPipelines: [],
      unspecificWarnings: [],
    });
    const referredTo = loose([{ Ref: "LooseRole" }]);
    referredTo.Param = {
      type: "AWS::SSM::Parameter",
      path: "Param/Resource",
      properties: { Value: arn("LooseRole") },
    };
    expect(infer(referredTo)).toEqual(result([warning]));
    expect(infer(loose(["imported-role-name"]))).toEqual(result([warning]));
    expect(infer(loose([{ Ref: "LooseRole" }, "imported-role-name"]))).toEqual(result([warning]));
    expect(infer(loose([]))).toEqual(result([warning]));
    const exported = assembly(loose([{ Ref: "LooseRole" }]));
    const file = exported.files["S.template.json"] as Record<string, Json>;
    file.Outputs = { RoleArn: { Value: arn("LooseRole") } };
    const { template, absorbedBy } = foldOnly(exported);
    expect(inferIam(template, absorbedBy)).toEqual(result([warning]));
    const noDocument = loose([{ Ref: "LooseRole" }]);
    noDocument.User = fn("User/Resource", "LooseRole");
    noDocument.LoosePolicy = {
      type: "AWS::IAM::Policy",
      path: "LooseRole/DefaultPolicy/Resource",
      properties: { Roles: [{ Ref: "LooseRole" }] },
    };
    expect(infer(noDocument)).toEqual({
      edges: [],
      triggers: [],
      warnings: [],
      cdkPipelines: [],
      unspecificWarnings: [],
    });
  });
  it("does not warn about a policy held only by people and by roles nothing here acts with", () => {
    const group = (path: string, properties: Record<string, Json> = {}): TestResource => ({
      type: "AWS::IAM::Group",
      path,
      properties,
    });
    const managed = (properties: Record<string, Json>): TestResource => ({
      type: "AWS::IAM::ManagedPolicy",
      path: "Admin/Resource",
      properties: {
        ...properties,
        PolicyDocument: { Statement: [allow("sqs:SendMessage", arn("Queue"))] },
      },
    });
    const queue: TestResource = { type: "AWS::SQS::Queue", path: "Queue/Resource" };
    const silent = (resources: Record<string, TestResource>) =>
      expect(infer({ ...resources, Queue: queue }).warnings).toEqual([]);
    silent({
      Ops: group("Ops/Resource", { ManagedPolicyArns: [{ Ref: "Admin" }] }),
      Ec2Role: {
        type: "AWS::IAM::Role",
        path: "Ec2Role/Resource",
        properties: { ManagedPolicyArns: [{ Ref: "Admin" }] },
      },
      Admin: managed({}),
    });
    silent({ Ops: group("Ops/Resource"), Admin: managed({ Groups: [{ Ref: "Ops" }] }) });
    silent({
      Ops: group("Ops/Resource"),
      Members: {
        type: "AWS::IAM::UserToGroupAddition",
        path: "Members/Resource",
        properties: { GroupName: { Ref: "Ops" }, Users: ["someone"] },
      },
      Admin: managed({ Groups: [{ Ref: "Ops" }] }),
    });
    silent({
      Runner: {
        type: "AWS::IAM::Role",
        path: "Runner/Resource",
        properties: {
          Policies: [
            {
              PolicyName: "PassSelf",
              PolicyDocument: { Statement: [allow("iam:PassRole", arn("Runner"))] },
            },
          ],
        },
      },
    });
    silent({
      Dev: { type: "AWS::IAM::User", path: "Dev/Resource" },
      Admin: managed({ Users: [{ Ref: "Dev" }] }),
    });
    silent({
      LooseRole: role("LooseRole/Resource"),
      LoosePolicy: policy(
        "LooseRole/DefaultPolicy/Resource",
        [allow("sqs:SendMessage", arn("Queue"))],
        [{ Ref: "LooseRole" }],
      ),
    });
    expect(
      infer({
        Ops: group("Ops/Resource"),
        Admin: managed({ Groups: [{ Ref: "Ops" }, "imported-group"] }),
        Queue: queue,
      }).warnings,
    ).toEqual(["IAM policy Admin: no element in this stack uses its roles; no relation inferred."]);
  });
  it("reads managed policies attached through Roles or ManagedPolicyArns and inline role policies", () => {
    const resources: Record<string, TestResource> = {
      Fn: fn("Fn/Resource"),
      FnRole: {
        type: "AWS::IAM::Role",
        path: "Fn/ServiceRole/Resource",
        properties: {
          ManagedPolicyArns: [{ Ref: "Attached" }, "arn:aws:iam::aws:policy/ReadOnlyAccess"],
          Policies: [
            {
              PolicyName: "Inline",
              PolicyDocument: { Statement: [allow("sqs:SendMessage", arn("Queue"))] },
            },
            { PolicyDocument: { Statement: [allow("sns:Publish", { Ref: "Topic" })] } },
          ],
        },
      },
      ByRoles: {
        type: "AWS::IAM::ManagedPolicy",
        path: "ByRoles/Resource",
        properties: {
          Roles: [{ Ref: "FnRole" }],
          PolicyDocument: { Statement: [allow("s3:PutObject", arn("Bucket"))] },
        },
      },
      Attached: {
        type: "AWS::IAM::ManagedPolicy",
        path: "Attached/Resource",
        properties: {
          PolicyDocument: { Statement: [allow("dynamodb:GetItem", arn("Table"))] },
        },
      },
      Bucket: { type: "AWS::S3::Bucket", path: "Bucket/Resource" },
      Queue: { type: "AWS::SQS::Queue", path: "Queue/Resource" },
      Table: { type: "AWS::DynamoDB::Table", path: "Table/Resource" },
      Topic: { type: "AWS::SNS::Topic", path: "Topic/Resource" },
    };
    const edge = (to: string, kind: string, evidence: string) => ({
      from: "Fn",
      to,
      kind,
      via: "iam",
      confidence: "high",
      evidence: [evidence],
    });
    expect(infer(resources)).toEqual({
      triggers: [],
      cdkPipelines: [],
      unspecificWarnings: [],
      edges: [
        edge("Bucket", "write", "ByRoles: s3:PutObject"),
        edge("Queue", "write", "FnRole/Inline: sqs:SendMessage"),
        edge("Table", "read", "Attached: dynamodb:GetItem"),
        edge("Topic", "publish", "FnRole/inline: sns:Publish"),
      ],
      warnings: [],
    });
  });
  it("warns about a managed policy that no role in the stack uses", () => {
    expect(
      infer({
        Unused: {
          type: "AWS::IAM::ManagedPolicy",
          path: "Unused/Resource",
          properties: { PolicyDocument: { Statement: [allow("s3:GetObject", arn("Bucket"))] } },
        },
        Bucket: { type: "AWS::S3::Bucket", path: "Bucket/Resource" },
      }).warnings,
    ).toEqual([
      "IAM policy Unused: no element in this stack uses its roles; no relation inferred.",
    ]);
  });
  it("counts only roles' ManagedPolicyArns as attachments, not an IAM user's", () => {
    // The user sits in the function's construct, so the function's element absorbs it.
    const { edges, warnings } = infer({
      Fn: fn("Fn/Resource"),
      FnRole: role("Fn/ServiceRole/Resource"),
      Operator: {
        type: "AWS::IAM::User",
        path: "Fn/Operator/Resource",
        properties: { ManagedPolicyArns: [{ Ref: "ForUser" }] },
      },
      ForUser: {
        type: "AWS::IAM::ManagedPolicy",
        path: "ForUser/Resource",
        properties: { PolicyDocument: { Statement: [allow("s3:GetObject", arn("Bucket"))] } },
      },
      Bucket: { type: "AWS::S3::Bucket", path: "Bucket/Resource" },
    });
    expect(edges).toEqual([]);
    expect(warnings).toEqual([]);
  });
  it("masks account ids in warnings", () => {
    const { warnings } = generate(
      assembly(base([allow("sqs:SendMessage", "arn:aws:sqs:us-east-1:123456789012:ext")])),
    );
    expect(warnings).toEqual([
      `IAM policy FnPolicy: resource "arn:aws:sqs:us-east-1:************:ext" is not in this stack; no relation inferred. ${BUILD_THE_ARN}`,
    ]);
  });
  it("emits inferred relations and sorted, distinct warnings through generate", () => {
    const resources = base([
      allow("dynamodb:PutItem", arn("Table")),
      allow("s3:GetObject", "arn:aws:s3:::a"),
      allow("xray:Put*", "*"),
      allow("xray:Put*", "*"),
    ]);
    const { model, warnings } = generate(assembly(resources));
    expect(warnings).toEqual([
      `IAM policy FnPolicy: Resource "*" for xray:Put*; no relation inferred. ${NAME_THE_RESOURCE}`,
      `IAM policy FnPolicy: resource "arn:aws:s3:::a" is not in this stack; no relation inferred. ${BUILD_THE_ARN}`,
    ]);
    expect(model).toContain("  relationship write {\n");
    expect(model).toContain(
      [
        "    fn -[write]-> table {",
        "      metadata {",
        "        via 'iam'",
        "        confidence 'high'",
        "        evidence 'FnPolicy: dynamodb:PutItem'",
        "      }",
        "    }",
      ].join("\n"),
    );
  });
});
