import { describe, expect, it } from "vite-plus/test";
import { generate } from "../src/core/index.js";
import type { Json } from "../src/core/ir.js";
import { allow, att, drawn, out, ref, res } from "./drawn.js";
import { assembly, multiStackAssembly, stagedAssembly } from "./helpers.js";

describe("a nested stack draws what the same resources draw in its parent (INV-22)", () => {
  it("a role and the function that uses it may be in different templates", () => {
    const fn = (Role: Json) => res("AWS::Lambda::Function", "Fn/Resource", { Role });
    const role = res("AWS::IAM::Role", "Role/Resource", {
      Policies: [{ PolicyName: "in", PolicyDocument: allow("s3:GetObject", att("Bucket")) }],
    });
    const bucket = res("AWS::S3::Bucket", "Bucket/Resource");
    const flat = assembly({
      Bucket: bucket,
      Role: role,
      Fn: { ...fn(att("Role")), path: "N1/Fn/Resource" },
    });
    const nested = multiStackAssembly({
      S: {
        resources: { Bucket: bucket, Role: role },
        nested: {
          N1: { parameters: { RoleArn: att("Role") }, resources: { Fn: fn(ref("RoleArn")) } },
        },
      },
    });
    expect(drawn(flat).relations).toEqual(["n1Fn -[read]-> bucket | Role/in: s3:GetObject"]);
    expect(drawn(nested)).toEqual(drawn(flat));
  });

  it("a policy of a role that nothing uses gives no warning from a nested stack either", () => {
    const role = res("AWS::IAM::Role", "Role/Resource");
    const bucket = res("AWS::S3::Bucket", "Bucket/Resource");
    const policy = (role: Json, bucket: Json) => ({
      Roles: [role],
      PolicyDocument: allow("s3:GetObject", bucket),
    });
    const flat = assembly({
      Bucket: bucket,
      Role: role,
      Pol: res("AWS::IAM::Policy", "N1/Pol/Resource", policy(ref("Role"), att("Bucket"))),
    });
    const nested = multiStackAssembly({
      S: {
        resources: { Bucket: bucket, Role: role },
        nested: {
          N1: {
            parameters: { RoleName: ref("Role"), BucketArn: att("Bucket") },
            resources: {
              Pol: res(
                "AWS::IAM::Policy",
                "Pol/Resource",
                policy(ref("RoleName"), ref("BucketArn")),
              ),
            },
          },
        },
      },
    });
    expect(drawn(flat).warnings).toEqual([]);
    expect(drawn(nested)).toEqual(drawn(flat));
  });

  it("a role may name a managed policy of the parent stack", () => {
    const table = res("AWS::DynamoDB::Table", "Table/Resource");
    const managed = res("AWS::IAM::ManagedPolicy", "Managed/Resource", {
      PolicyDocument: allow("dynamodb:PutItem", att("Table")),
    });
    const role = (policy: Json) => ({ ManagedPolicyArns: [policy] });
    const flat = assembly({
      Table: table,
      Managed: managed,
      Role: res("AWS::IAM::Role", "N1/Fn/ServiceRole/Resource", role(ref("Managed"))),
      Fn: res("AWS::Lambda::Function", "N1/Fn/Resource", { Role: att("Role") }),
    });
    const nested = multiStackAssembly({
      S: {
        resources: { Table: table, Managed: managed },
        nested: {
          N1: {
            parameters: { PolicyArn: ref("Managed") },
            resources: {
              Role: res("AWS::IAM::Role", "Fn/ServiceRole/Resource", role(ref("PolicyArn"))),
              Fn: res("AWS::Lambda::Function", "Fn/Resource", { Role: att("Role") }),
            },
          },
        },
      },
    });
    expect(drawn(flat).relations).toEqual(["n1Fn -[write]-> table | Managed: dynamodb:PutItem"]);
    expect(drawn(nested)).toEqual(drawn(flat));
  });

  it("a poller's grants stay evidence of the trigger when the mapping is in a nested stack", () => {
    const common = {
      Queue: res("AWS::SQS::Queue", "Queue/Resource"),
      Role: res("AWS::IAM::Role", "Fn/ServiceRole/Resource", {
        Policies: [
          {
            PolicyName: "poll",
            PolicyDocument: allow(["sqs:ReceiveMessage", "sqs:DeleteMessage"], att("Queue")),
          },
        ],
      }),
      Fn: res("AWS::Lambda::Function", "Fn/Resource", { Role: att("Role") }),
    };
    const esm = (queue: Json, fn: Json) => ({ EventSourceArn: queue, FunctionName: fn });
    const flat = assembly({
      ...common,
      Esm: res("AWS::Lambda::EventSourceMapping", "N1/Esm/Resource", esm(att("Queue"), ref("Fn"))),
    });
    const nested = multiStackAssembly({
      S: {
        resources: common,
        nested: {
          N1: {
            parameters: { Q: att("Queue"), F: ref("Fn") },
            resources: {
              Esm: res("AWS::Lambda::EventSourceMapping", "Esm/Resource", esm(ref("Q"), ref("F"))),
            },
          },
        },
      },
    });
    expect(drawn(flat).relations).toEqual([
      "queue -[trigger]-> fn | Esm: AWS::Lambda::EventSourceMapping | Role/poll: sqs:DeleteMessage, sqs:ReceiveMessage",
    ]);
    expect(drawn(nested)).toEqual(drawn(flat));
  });

  it("a project in a nested stack that reads the artifact store draws no arrow into the pipeline", () => {
    const common = {
      Pipe: res("AWS::CodePipeline::Pipeline", "Pipe/Resource", {
        ArtifactStore: { Type: "S3", Location: ref("Store") },
      }),
      Store: res("AWS::S3::Bucket", "Pipe/ArtifactsBucket/Resource"),
    };
    const project = (path: string, store: Json) => ({
      Role: res("AWS::IAM::Role", `${path}/Role/Resource`, {
        Policies: [{ PolicyName: "in", PolicyDocument: allow("s3:GetObject", store) }],
      }),
      Proj: res("AWS::CodeBuild::Project", `${path}/Resource`, { ServiceRole: att("Role") }),
    });
    const flat = assembly({ ...common, ...project("N1/Proj", att("Store")) });
    const nested = multiStackAssembly({
      S: {
        resources: common,
        nested: {
          N1: {
            parameters: { StoreArn: att("Store") },
            resources: project("Proj", ref("StoreArn")),
          },
        },
      },
    });
    expect(drawn(flat).relations).toEqual([]);
    expect(drawn(nested)).toEqual(drawn(flat));
  });

  it("a pipeline deploys through a deployment group of a nested stack", () => {
    const pipe = (group: Json) =>
      res("AWS::CodePipeline::Pipeline", "Pipe/Resource", {
        Stages: [
          {
            Actions: [
              {
                ActionTypeId: { Category: "Deploy", Provider: "CodeDeployToECS" },
                Configuration: { DeploymentGroupName: group },
              },
            ],
          },
        ],
      });
    const group = (path: string) => ({
      Dg: res("AWS::CodeDeploy::DeploymentGroup", `${path}Dg/Resource`, {
        ECSServices: [{ ServiceName: att("Svc", "Name") }],
      }),
      Svc: res("AWS::ECS::Service", `${path}Svc/Resource`),
    });
    const flat = assembly({ Pipe: pipe(ref("Dg")), ...group("N1/") });
    const nested = multiStackAssembly({
      S: {
        resources: { Pipe: pipe(out("N1", "Dg")) },
        nested: { N1: { resources: group(""), outputs: { Dg: { Value: ref("Dg") } } } },
      },
    });
    expect(drawn(flat).relations).toContain(
      "pipe -[deploy]-> n1Svc | Dg: AWS::CodeDeploy::DeploymentGroup ECSServices.ServiceName | Pipe: AWS::CodePipeline::Pipeline CodeDeployToECS DeploymentGroupName",
    );
    expect(drawn(nested).relations).toEqual(drawn(flat).relations);
  });

  it("a rule's task settings belong to a task definition of a nested stack", () => {
    const rule = (task: Json) =>
      res("AWS::Events::Rule", "Rule/Resource", {
        Targets: [
          {
            Arn: "arn:aws:ecs:us-east-1:111111111111:cluster/c",
            EcsParameters: {
              TaskDefinitionArn: task,
              NetworkConfiguration: {
                AwsVpcConfiguration: { SecurityGroups: [att("Sg", "GroupId")] },
              },
            },
          },
        ],
      });
    const sg = res("AWS::EC2::SecurityGroup", "Sg/Resource");
    const flat = assembly({
      Rule: rule(ref("Task")),
      Sg: sg,
      Task: res("AWS::ECS::TaskDefinition", "N1/Task/Resource"),
    });
    const nested = multiStackAssembly({
      S: {
        resources: { Rule: rule(out("N1", "Task")), Sg: sg },
        nested: {
          N1: {
            resources: { Task: res("AWS::ECS::TaskDefinition", "Task/Resource") },
            outputs: { Task: { Value: ref("Task") } },
          },
        },
      },
    });
    expect(generate(nested).model).toBe(generate(flat).model);
  });

  it("a load balancer is drawn in the subnet and VPC that a nested stack outputs", () => {
    const network = (path: string) => ({
      Vpc: res("AWS::EC2::VPC", `${path}Vpc/Resource`),
      Sn: res("AWS::EC2::Subnet", `${path}Vpc/Sn/Subnet`, { VpcId: ref("Vpc") }),
    });
    const lb = (subnet: Json) =>
      res("AWS::ElasticLoadBalancingV2::LoadBalancer", "Lb/Resource", { Subnets: [subnet] });
    const flat = assembly({ ...network("N1/"), Lb: lb(ref("Sn")) });
    const nested = multiStackAssembly({
      S: {
        resources: { Lb: lb(out("N1", "Sn")) },
        nested: { N1: { resources: network(""), outputs: { Sn: { Value: ref("Sn") } } } },
      },
    });
    const views = (input: Parameters<typeof generate>[0]) => {
      const { model } = generate(input);
      return model.slice(model.indexOf("\nviews {"));
    };
    expect(views(nested)).toBe(views(flat));
  });

  it("a default route in a nested stack still makes the parent's subnet private", () => {
    const network = {
      Vpc: res("AWS::EC2::VPC", "Vpc/Resource"),
      Sn: res("AWS::EC2::Subnet", "Vpc/Sn/Subnet", { VpcId: ref("Vpc") }),
      Rt: res("AWS::EC2::RouteTable", "Vpc/Sn/RouteTable", { VpcId: ref("Vpc") }),
      Rta: res("AWS::EC2::SubnetRouteTableAssociation", "Vpc/Sn/RouteTableAssociation", {
        RouteTableId: ref("Rt"),
        SubnetId: ref("Sn"),
      }),
      Lb: res("AWS::ElasticLoadBalancingV2::LoadBalancer", "Lb/Resource", { Subnets: [ref("Sn")] }),
    };
    const route = (path: string, table: Json) =>
      res("AWS::EC2::Route", path, {
        RouteTableId: table,
        DestinationCidrBlock: "0.0.0.0/0",
        TransitGatewayId: "tgw-1",
      });
    const flat = assembly({ ...network, Route: route("N1/Route", ref("Rt")) });
    const nested = multiStackAssembly({
      S: {
        resources: network,
        nested: {
          N1: {
            parameters: { Table: ref("Rt") },
            resources: { Route: route("Route", ref("Table")) },
          },
        },
      },
    });
    const frames = (input: Parameters<typeof generate>[0]) => [
      ...new Set(generate(input).model.match(/Public|Private|Isolated/gi)),
    ];
    expect(frames(nested)).toEqual(frames(flat));
  });

  it("a CloudFront function that another stack uses too stays a box when a nested stack holds it", () => {
    const cdn = (fn: Json) =>
      res("AWS::CloudFront::Distribution", "Cdn/Resource", {
        DistributionConfig: {
          DefaultCacheBehavior: { FunctionAssociations: [{ FunctionARN: fn }] },
        },
      });
    const other = { resources: { Cdn2: cdn({ "Fn::ImportValue": "FnArn" }) } };
    const exported = (Value: Json) => ({ E: { Value, Export: { Name: "FnArn" } } });
    const arn = att("Cff", "FunctionARN");
    const flat = multiStackAssembly({
      S: {
        resources: { Cff: res("AWS::CloudFront::Function", "N1/Cff/Resource"), Cdn: cdn(arn) },
        outputs: exported(arn),
      },
      T: other,
    });
    const nested = multiStackAssembly({
      S: {
        resources: { Cdn: cdn(out("N1", "FnArn")) },
        outputs: exported(out("N1", "FnArn")),
        nested: {
          N1: {
            resources: { Cff: res("AWS::CloudFront::Function", "Cff/Resource") },
            outputs: { FnArn: { Value: arn } },
          },
        },
      },
      T: other,
    });
    expect(drawn(nested)).toEqual(drawn(flat));
  });

  it("a CloudFront function that a sibling nested stack imports from the same stack stays a box", () => {
    const cdn = (path: string, fn: Json) =>
      res("AWS::CloudFront::Distribution", path, {
        DistributionConfig: {
          DefaultCacheBehavior: { FunctionAssociations: [{ FunctionARN: fn }] },
        },
      });
    const { model } = generate(
      multiStackAssembly({
        S: {
          resources: {},
          nested: {
            N1: {
              resources: {
                Edge: res("AWS::CloudFront::Function", "Edge/Resource"),
                Cdn: cdn("Cdn/Resource", att("Edge", "FunctionARN")),
              },
              outputs: { E: { Value: att("Edge", "FunctionARN"), Export: { Name: "EdgeArn" } } },
            },
            N2: { resources: { Cdn: cdn("Cdn/Resource", { "Fn::ImportValue": "EdgeArn" }) } },
          },
        },
      }),
    );
    expect(model).toMatch(/ n1Edge = /);
    expect(model).toMatch(/n1Cdn -\[uses\]-> n1Edge \{/);
  });
});

describe("a relation is that of the union of the Stages and nested stacks (INV-21, INV-22)", () => {
  it("one Stage grants by Ref and the other by name: the relation is that of the union", () => {
    const common = {
      Bucket: res("AWS::S3::Bucket", "Bucket/Resource", { BucketName: "named-bucket" }),
      Role: res("AWS::IAM::Role", "Fn/ServiceRole/Resource"),
      Fn: res("AWS::Lambda::Function", "Fn/Resource", { Role: att("Role") }),
    };
    const policy = (path: string, action: string, target: Json) =>
      res("AWS::IAM::Policy", path, {
        Roles: [ref("Role")],
        PolicyDocument: allow(action, target),
      });
    const byRef = { Reader: policy("Reader/Resource", "s3:GetObject", att("Bucket")) };
    const byName = {
      Writer: policy("Writer/Resource", "s3:PutObject", {
        "Fn::Sub": "arn:${AWS::Partition}:s3:::named-bucket/*",
      }),
    };
    const union = assembly({ ...common, ...byRef, ...byName });
    const staged = stagedAssembly({
      Dev: { S: { resources: { ...common, ...byRef } } },
      Prod: { S: { resources: { ...common, ...byName } } },
    });
    expect(drawn(union).relations).toEqual([
      "fn -[readwrite]-> bucket | Bucket: AWS::S3::Bucket BucketName named-bucket | Reader: s3:GetObject | Writer: s3:PutObject",
    ]);
    expect(drawn(staged)).toEqual(drawn(union));
  });

  it("evidence is in the same order with Stages as without", () => {
    const resources = {
      Pipe: res("AWS::CodePipeline::Pipeline", "Pipe/Resource", {
        Stages: [
          {
            Actions: [
              {
                ActionTypeId: { Category: "Deploy", Provider: "CodeDeployToECS" },
                Configuration: { DeploymentGroupName: ref("Dg") },
              },
            ],
          },
        ],
      }),
      Dg: res("AWS::CodeDeploy::DeploymentGroup", "Dg/Resource", {
        ECSServices: [{ ServiceName: att("Svc", "Name") }],
      }),
      Svc: res("AWS::ECS::Service", "Svc/Resource"),
    };
    const staged = stagedAssembly({ Dev: { S: { resources } }, Prod: { S: { resources } } });
    expect(drawn(staged).relations).toEqual(drawn(assembly(resources)).relations);
  });
  it("evidence order does not depend on which template holds a mapping", () => {
    const common = {
      Queue: res("AWS::SQS::Queue", "Queue/Resource"),
      Fn: res("AWS::Lambda::Function", "Fn/Resource"),
    };
    const topic = (id: string) =>
      res("AWS::SNS::Subscription", id, {
        TopicArn: ref("Topic"),
        Protocol: "sqs",
        Endpoint: att("Queue"),
      });
    const base = { ...common, Topic: res("AWS::SNS::Topic", "Topic/Resource") };
    const flat = assembly({ ...base, A: topic("A"), A1: topic("N1/A1") });
    const nested = multiStackAssembly({
      S: {
        resources: { ...base, A: topic("A") },
        nested: {
          N1: {
            parameters: { T: ref("Topic"), Q: att("Queue") },
            resources: {
              A1: res("AWS::SNS::Subscription", "A1", {
                TopicArn: ref("T"),
                Protocol: "sqs",
                Endpoint: ref("Q"),
              }),
            },
          },
        },
      },
    });
    expect(drawn(nested)).toEqual(drawn(flat));
  });
});
