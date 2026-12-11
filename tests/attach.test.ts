import { describe, expect, it } from "vite-plus/test";
import type { Json } from "../src/core/ir.js";
import { assembly, attachOnly } from "./helpers.js";
import type { TestResource } from "./helpers.js";

const ref = (id: string): Json => ({ Ref: id });
const arn = (id: string): Json => ({ "Fn::GetAtt": [id, "Arn"] });
const at = (type: string, path: string, properties?: Record<string, Json>): TestResource => ({
  type,
  path,
  ...(properties === undefined ? {} : { properties }),
});

function run(resources: Record<string, TestResource>) {
  const { after: result } = attachOnly(assembly(resources));
  return {
    elements: result.elements.map((e) => ({ path: e.path, kind: e.kind, cfnTypes: e.cfnTypes })),
    absorbedBy: Object.fromEntries(result.absorbedBy),
  };
}

const paths = (resources: Record<string, TestResource>) =>
  run(resources).elements.map((element) => element.path);

describe("attach: accessories", () => {
  const service = (properties: Record<string, Json>) =>
    at("AWS::ECS::Service", "Web/Service/Service", properties);

  it("folds a security group and a task definition into the one service that uses them", () => {
    const result = run({
      Sg: at("AWS::EC2::SecurityGroup", "Web/Service/SecurityGroup/Resource"),
      Ingress: at("AWS::EC2::SecurityGroupIngress", "Web/Service/SecurityGroup/from LB", {
        GroupId: { "Fn::GetAtt": ["Sg", "GroupId"] },
        SourceSecurityGroupId: { "Fn::GetAtt": ["LbSg", "GroupId"] },
      }),
      Lb: at("AWS::ElasticLoadBalancingV2::LoadBalancer", "Web/LB/Resource", {
        SecurityGroups: [{ "Fn::GetAtt": ["LbSg", "GroupId"] }],
      }),
      LbSg: at("AWS::EC2::SecurityGroup", "Web/LB/SecurityGroup/Resource"),
      Egress: at("AWS::EC2::SecurityGroupEgress", "Web/LB/SecurityGroup/to Service", {
        DestinationSecurityGroupId: { "Fn::GetAtt": ["Sg", "GroupId"] },
      }),
      TaskDef: at("AWS::ECS::TaskDefinition", "Web/TaskDef/Resource", {
        TaskRoleArn: arn("TaskRole"),
      }),
      TaskRole: at("AWS::IAM::Role", "Web/TaskDef/TaskRole/Resource"),
      Service: service({
        TaskDefinition: ref("TaskDef"),
        NetworkConfiguration: {
          AwsvpcConfiguration: { SecurityGroups: [{ "Fn::GetAtt": ["Sg", "GroupId"] }] },
        },
      }),
    });
    expect(result).toEqual({
      elements: [
        {
          path: "Web/LB",
          kind: "loadbalancer",
          cfnTypes: [
            "AWS::EC2::SecurityGroup",
            "AWS::EC2::SecurityGroupEgress",
            "AWS::ElasticLoadBalancingV2::LoadBalancer",
          ],
        },
        {
          path: "Web/Service/Service",
          kind: "service",
          cfnTypes: [
            "AWS::EC2::SecurityGroup",
            "AWS::EC2::SecurityGroupIngress",
            "AWS::ECS::Service",
            "AWS::ECS::TaskDefinition",
            "AWS::IAM::Role",
          ],
        },
      ],
      absorbedBy: {
        Egress: "Web/LB",
        Ingress: "Web/Service/Service",
        Lb: "Web/LB",
        LbSg: "Web/LB",
        Service: "Web/Service/Service",
        Sg: "Web/Service/Service",
        TaskDef: "Web/Service/Service",
        TaskRole: "Web/Service/Service",
      },
    });
  });

  it("keeps a security group that two elements use, or that none does", () => {
    const sg = { SecurityGroupIds: [ref("Sg")] };
    expect(
      paths({
        Sg: at("AWS::EC2::SecurityGroup", "Sg/Resource"),
        A: at("AWS::Lambda::Function", "A/Resource", { VpcConfig: sg }),
        B: at("AWS::Lambda::Function", "B/Resource", { VpcConfig: sg }),
      }),
    ).toEqual(["A", "B", "Sg"]);
    expect(paths({ Sg: at("AWS::EC2::SecurityGroup", "Sg/Resource") })).toEqual(["Sg"]);
  });

  it("follows the rule's direction and property name", () => {
    expect(
      paths({
        Sg: at("AWS::EC2::SecurityGroup", "Sg/Resource", { SecurityGroups: [ref("Db")] }),
        Db: at("AWS::RDS::DBCluster", "Db/Resource", { SecurityGroupIngress: [ref("Sg")] }),
      }),
    ).toEqual(["Db", "Sg"]);
    expect(
      paths({
        Sg: at("AWS::EC2::SecurityGroup", "Sg/Resource"),
        Db: at("AWS::RDS::DBCluster", "Db/Resource", { VpcSecurityGroupIds: [ref("Sg")] }),
      }),
    ).toEqual(["Db"]);
    expect(
      paths({
        Topic: at("AWS::SNS::Topic", "Topic/Resource", { TopicArn: ref("Sub") }),
        Sub: at("AWS::SNS::Subscription", "Sub/Resource", { Endpoint: ref("Topic") }),
        TaskDef: at("AWS::ECS::TaskDefinition", "TaskDef/Resource", { TaskDefinition: ref("Svc") }),
        Svc: at("AWS::ECS::Service", "Svc/Resource", { Other: ref("TaskDef") }),
      }),
    ).toEqual(["Sub", "Svc", "TaskDef", "Topic"]);
  });

  it("folds a subscription into its topic, and a network ACL into its VPC", () => {
    expect(
      run({
        Topic: at("AWS::SNS::Topic", "Topic/Resource"),
        Mail: at("AWS::SNS::Subscription", "Mail/Resource", {
          TopicArn: ref("Topic"),
          Endpoint: "ops@example.com",
        }),
        Vpc: at("AWS::EC2::VPC", "Vpc/Resource"),
        Acl: at("AWS::EC2::NetworkAcl", "Acl/Resource", { VpcId: ref("Vpc") }),
        Entry: at("AWS::EC2::NetworkAclEntry", "Acl/Entry/Resource", { NetworkAclId: ref("Acl") }),
      }).elements,
    ).toEqual([
      { path: "Topic", kind: "topic", cfnTypes: ["AWS::SNS::Subscription", "AWS::SNS::Topic"] },
      {
        path: "Vpc",
        kind: "resource",
        cfnTypes: ["AWS::EC2::NetworkAcl", "AWS::EC2::NetworkAclEntry", "AWS::EC2::VPC"],
      },
    ]);
  });

  it("folds a WAF association into the resource it protects, never into the web ACL", () => {
    const association = (resourceArn: Json) =>
      paths({
        Acl: at("AWS::WAFv2::WebACL", "Acl/Resource"),
        Lb: at("AWS::ElasticLoadBalancingV2::LoadBalancer", "Lb/Resource"),
        Api: at("AWS::ApiGateway::RestApi", "Api/Resource"),
        Stage: at("AWS::ApiGateway::Stage", "Api/DeploymentStage.prod/Resource", {
          RestApiId: ref("Api"),
        }),
        Assoc: at("AWS::WAFv2::WebACLAssociation", "Assoc", {
          ResourceArn: resourceArn,
          WebACLArn: arn("Acl"),
        }),
      });
    expect(association(ref("Lb"))).toEqual(["Acl", "Api", "Lb"]);
    const stageArn = {
      "Fn::Join": [
        "",
        ["arn:aws:apigateway:us-east-1::/restapis/", ref("Api"), "/stages/", ref("Stage")],
      ],
    };
    expect(association(stageArn)).toEqual(["Acl", "Api", "Lb"]);
    expect(
      association("arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/x"),
    ).toEqual(["Acl", "Api", "Assoc", "Lb"]);
  });

  it("folds a scalable target into the service it names, never into the cluster", () => {
    expect(
      paths({
        Cluster: at("AWS::ECS::Cluster", "Cluster/Resource"),
        Service: service({ Cluster: ref("Cluster") }),
        Target: at("AWS::ApplicationAutoScaling::ScalableTarget", "Web/Service/Scale/Resource", {
          ResourceId: {
            "Fn::Join": [
              "",
              ["service/", ref("Cluster"), "/", { "Fn::GetAtt": ["Service", "Name"] }],
            ],
          },
        }),
      }),
    ).toEqual(["Cluster", "Web/Service/Service"]);
  });

  it("keeps a security group shared through any property that attaches it", () => {
    expect(
      paths({
        Sg: at("AWS::EC2::SecurityGroup", "Sg/Resource"),
        Fn: at("AWS::Lambda::Function", "Fn/Resource", {
          VpcConfig: { SecurityGroupIds: [ref("Sg")] },
        }),
        Db: at("AWS::RDS::DBInstance", "Db/Resource", { VPCSecurityGroups: [ref("Sg")] }),
      }),
    ).toEqual(["Db", "Fn", "Sg"]);
  });

  it("keeps a task definition that a scheduled rule also runs", () => {
    expect(
      paths({
        TaskDef: at("AWS::ECS::TaskDefinition", "TaskDef/Resource"),
        Svc: at("AWS::ECS::Service", "Svc/Resource", { TaskDefinition: ref("TaskDef") }),
        Nightly: at("AWS::Events::Rule", "Nightly/Resource", {
          Targets: [{ EcsParameters: { TaskDefinitionArn: ref("TaskDef") } }],
        }),
      }),
    ).toEqual(["Nightly", "Svc", "TaskDef"]);
  });

  describe("a target that runs an ECS task", () => {
    const sg = { "Fn::GetAtt": ["Sg", "GroupId"] };
    const runner = (task: Json) => ({
      TaskDefinitionArn: task,
      NetworkConfiguration: { AwsVpcConfiguration: { SecurityGroups: [sg] } },
    });
    const job = (target: TestResource) =>
      run({
        Sg: at("AWS::EC2::SecurityGroup", "JobSg/Resource"),
        TaskDef: at("AWS::ECS::TaskDefinition", "Job/TaskDef/Resource"),
        Run: target,
      }).absorbedBy;

    it("gives its security group to the task definition it runs, which stays beside the rule", () => {
      const rule = at("AWS::Events::Rule", "Job/Rule/Resource", {
        Targets: [{ Arn: arn("Cluster"), EcsParameters: runner(ref("TaskDef")) }],
      });
      expect(job(rule)).toEqual({ Run: "Job/Rule", Sg: "Job/TaskDef", TaskDef: "Job/TaskDef" });
      const schedule = at("AWS::Scheduler::Schedule", "Job/Rule/Resource", {
        Target: { EcsParameters: runner(arn("TaskDef")) },
      });
      expect(job(schedule)).toEqual({
        Run: "Job/Rule",
        Sg: "Job/TaskDef",
        TaskDef: "Job/TaskDef",
      });
    });

    it("counts the target itself when it names no task definition, or more than one", () => {
      const rule = (task: Json) =>
        at("AWS::Events::Rule", "Job/Rule/Resource", {
          Targets: [{ EcsParameters: runner(task) }],
        });
      for (const task of [
        "arn:aws:ecs:us-east-1:111111111111:task-definition/job",
        { "Fn::If": ["Blue", ref("TaskDef"), ref("Other")] },
      ])
        expect(job(rule(task)).Sg).toBe("Job/Rule");
    });
  });

  it("ignores users outside every element and the accessory's own resources", () => {
    expect(
      paths({
        Sg: at("AWS::EC2::SecurityGroup", "Sg/Resource"),
        Self: at("Custom::Tag", "Sg/Tag/Resource", { SecurityGroupIds: [ref("Sg")] }),
        Loose: at("Custom::Thing", "Loose/Resource", { SecurityGroupIds: [ref("Sg")] }),
        Fn: at("AWS::Lambda::Function", "Fn/Resource", {
          VpcConfig: { SecurityGroupIds: [{ "Fn::Sub": "${Sg.GroupId}" }] },
        }),
      }),
    ).toEqual(["Fn"]);
  });

  it("reads the property name inside a condition that wraps an object", () => {
    expect(
      paths({
        Sg: at("AWS::EC2::SecurityGroup", "Sg/Resource"),
        Svc: at("AWS::ECS::Service", "Svc/Resource", {
          NetworkConfiguration: {
            "Fn::If": ["UseVpc", { AwsvpcConfiguration: { SecurityGroups: [ref("Sg")] } }, {}],
          },
        }),
      }),
    ).toEqual(["Svc"]);
  });

  it.each([
    "SecurityGroups",
    "SecurityGroupIds",
    "VpcSecurityGroupIds",
    "VPCSecurityGroups",
    "GroupSet",
    "Groups",
  ])("folds a security group into the one element whose %s names it", (key) => {
    expect(
      paths({
        Sg: at("AWS::EC2::SecurityGroup", "Sg/Resource"),
        User: at("AWS::EC2::Instance", "User/Resource", { Nested: { [key]: [ref("Sg")] } }),
      }),
    ).toEqual(["User"]);
  });

  it.each(["AWS::DynamoDB::Table", "AWS::Lambda::Alias", "AWS::RDS::DBCluster"])(
    "folds a scalable target into a %s it names",
    (type) => {
      expect(
        paths({
          Scaled: at(type, "Scaled/Resource"),
          Target: at("AWS::ApplicationAutoScaling::ScalableTarget", "Target/Resource", {
            ResourceId: { "Fn::Join": ["/", ["x", ref("Scaled")]] },
          }),
        }),
      ).toEqual(["Scaled"]);
    },
  );

  it("folds into another accessory only when that one stays", () => {
    const odd = at("AWS::ECS::TaskDefinition", "Odd/Resource", { SecurityGroups: [ref("Sg")] });
    const sg = at("AWS::EC2::SecurityGroup", "Sg/Resource");
    expect(run({ Sg: sg, Odd: odd }).absorbedBy).toEqual({ Odd: "Odd", Sg: "Odd" });
    expect(
      run({
        Sg: sg,
        Odd: odd,
        Svc: at("AWS::ECS::Service", "Svc/Resource", { TaskDefinition: ref("Odd") }),
      }).absorbedBy,
    ).toEqual({ Odd: "Svc", Sg: "Sg", Svc: "Svc" });
  });
});
