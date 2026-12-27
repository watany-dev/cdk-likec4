import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vite-plus/test";
import type { Json } from "../src/core/ir.js";
import { generate } from "../src/core/index.js";
import { PART_RULES } from "../src/core/registry.js";
import {
  assembly,
  attachOnly,
  multiStackAssembly,
  nestedStackId,
  stagedAssembly,
} from "./helpers.js";
import type { TestResource } from "./helpers.js";
import { relations } from "./relations.js";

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
        kind: "network",
        cfnTypes: ["AWS::EC2::NetworkAcl", "AWS::EC2::NetworkAclEntry", "AWS::EC2::VPC"],
      },
    ]);
  });

  describe("a VPC endpoint beside its VPC", () => {
    const vpc = { Vpc: at("AWS::EC2::VPC", "Vpc/Resource") };
    const groupId = (id: string): Json => ({ "Fn::GetAtt": [id, "GroupId"] });
    const endpoint = (path: string, properties: Record<string, Json> = {}) =>
      at("AWS::EC2::VPCEndpoint", `${path}/Resource`, { VpcId: ref("Vpc"), ...properties });

    it("folds into the VPC, with the security group that CDK makes in its construct", () => {
      expect(
        run({
          ...vpc,
          S3: endpoint("S3", { VpcEndpointType: "Gateway" }),
          Logs: endpoint("Logs", { SecurityGroupIds: [groupId("LogsSg")] }),
          LogsSg: at("AWS::EC2::SecurityGroup", "Logs/SecurityGroup/Resource", {
            VpcId: ref("Vpc"),
          }),
          LogsIn: at("AWS::EC2::SecurityGroupIngress", "Logs/SecurityGroup/from App", {
            GroupId: groupId("LogsSg"),
          }),
          LogsOut: at("AWS::EC2::SecurityGroupEgress", "Logs/SecurityGroup/to App", {
            GroupId: groupId("LogsSg"),
          }),
        }),
      ).toEqual({
        elements: [
          {
            path: "Vpc",
            kind: "network",
            cfnTypes: [
              "AWS::EC2::SecurityGroup",
              "AWS::EC2::SecurityGroupEgress",
              "AWS::EC2::SecurityGroupIngress",
              "AWS::EC2::VPC",
              "AWS::EC2::VPCEndpoint",
            ],
          },
        ],
        absorbedBy: {
          Vpc: "Vpc",
          S3: "Vpc",
          Logs: "Vpc",
          LogsSg: "Vpc",
          LogsIn: "Vpc",
          LogsOut: "Vpc",
        },
      });
    });

    it("brings a security group that only endpoints use, and uses one that a function uses too", () => {
      const sg = { SecurityGroupIds: [groupId("Sg")] };
      const shared = {
        ...vpc,
        Sg: at("AWS::EC2::SecurityGroup", "Sg/Resource", { VpcId: ref("Vpc") }),
        Logs: endpoint("Logs", sg),
        Ecr: endpoint("Ecr", sg),
      };
      const alone = attachOnly(assembly(shared));
      expect(Object.fromEntries(alone.after.absorbedBy)).toEqual({
        Vpc: "Vpc",
        Sg: "Vpc",
        Logs: "Vpc",
        Ecr: "Vpc",
      });
      expect(alone.uses).toEqual([]);

      const withFunction = attachOnly(
        assembly({ ...shared, Fn: at("AWS::Lambda::Function", "Fn/Resource", { VpcConfig: sg }) }),
      );
      expect(withFunction.after.elements.map(({ path }) => path)).toEqual(["Fn", "Sg", "Vpc"]);
      expect(withFunction.uses.map(({ from, to, evidence }) => ({ from, to, evidence }))).toEqual([
        { from: "Fn", to: "Sg", evidence: ["Fn: AWS::Lambda::Function"] },
        {
          from: "Vpc",
          to: "Sg",
          evidence: ["Ecr: AWS::EC2::VPCEndpoint", "Logs: AWS::EC2::VPCEndpoint"],
        },
      ]);
    });

    it("stays when its construct also holds another resource, or its VpcId names no VPC of the stack", () => {
      const beside = (own: TestResource, other: Record<string, TestResource> = {}) =>
        paths({ ...vpc, Logs: own, ...other });
      expect(
        beside(endpoint("Logs"), { Fn: at("AWS::Lambda::Function", "Logs/Extra/Handler") }),
      ).toEqual(["Logs", "Vpc"]);
      for (const vpcId of ["vpc-1", { "Fn::ImportValue": "vpc" }])
        expect(beside(endpoint("Logs", { VpcId: vpcId }))).toEqual(["Logs", "Vpc"]);
    });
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

  it("draws an alias that names two keys → each key, and ignores what it names outside every element", () => {
    const { uses } = attachOnly(
      assembly({
        A: at("AWS::KMS::Key", "A/Resource"),
        B: at("AWS::KMS::Key", "B/Resource"),
        Role: at("AWS::IAM::Role", "Role/Resource"),
        Alias: at("AWS::KMS::Alias", "Alias/Resource", {
          TargetKeyId: {
            "Fn::If": ["Prod", arn("A"), { "Fn::If": ["Dev", arn("B"), arn("Role")] }],
          },
        }),
      }),
    );
    expect(uses.map(({ from, to, evidence }) => ({ from, to, evidence }))).toEqual([
      { from: "Alias", to: "A", evidence: ["Alias: AWS::KMS::Alias"] },
      { from: "Alias", to: "B", evidence: ["Alias: AWS::KMS::Alias"] },
    ]);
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
    ).toEqual({ Odd: "Svc", Sg: "Svc", Svc: "Svc" });
  });

  it("keeps accessories that would fold into each other", () => {
    const result = run({
      A: at("AWS::EC2::SecurityGroup", "A/Resource", { SecurityGroups: [ref("B")] }),
      B: at("AWS::EC2::SecurityGroup", "B/Resource", { SecurityGroups: [ref("A")] }),
    });
    expect(result.absorbedBy).toEqual({ A: "A", B: "B" });
    expect(result.elements.map((element) => element.path)).toEqual(["A", "B"]);
    const tail = run({
      A: at("AWS::EC2::SecurityGroup", "A/Resource"),
      B: at("AWS::EC2::SecurityGroup", "B/Resource", { SecurityGroups: [ref("A"), ref("C")] }),
      C: at("AWS::EC2::SecurityGroup", "C/Resource", { SecurityGroups: [ref("B")] }),
    });
    expect(tail.absorbedBy).toEqual({ A: "A", B: "B", C: "C" });
    const inward = run({
      X: at("AWS::EC2::SecurityGroup", "X/Resource", { SecurityGroups: [ref("U"), ref("V")] }),
      U: at("AWS::EC2::SecurityGroup", "U/Resource", { SecurityGroups: [ref("X")] }),
      V: at("AWS::EC2::SecurityGroup", "V/Resource", { SecurityGroups: [ref("X")] }),
    });
    expect(inward.absorbedBy).toEqual({ U: "X", V: "X", X: "X" });
  });
});

describe("attach: Auto Scaling", () => {
  const asg = (properties: Record<string, Json>) =>
    at("AWS::AutoScaling::AutoScalingGroup", "Web/ASG", properties);
  const group = at("AWS::EC2::SecurityGroup", "Web/InstanceSecurityGroup/Resource");

  it("folds the launch configuration, its own security group and the scaling policy into the group", () => {
    const result = run({
      Asg: asg({ LaunchConfigurationName: ref("Config") }),
      Config: at("AWS::AutoScaling::LaunchConfiguration", "Web/LaunchConfig", {
        SecurityGroups: [{ "Fn::GetAtt": ["Sg", "GroupId"] }],
      }),
      Policy: at("AWS::AutoScaling::ScalingPolicy", "Web/ScalingPolicyCpu/Resource", {
        AutoScalingGroupName: ref("Asg"),
      }),
      Sg: group,
    });
    expect(result.elements).toEqual([
      {
        path: "Web/ASG",
        kind: "instance",
        cfnTypes: [
          "AWS::AutoScaling::AutoScalingGroup",
          "AWS::AutoScaling::LaunchConfiguration",
          "AWS::AutoScaling::ScalingPolicy",
          "AWS::EC2::SecurityGroup",
        ],
      },
    ]);
  });

  it("folds a launch template that one group uses, and keeps one that two groups share", () => {
    const template = (id: string) => ({
      LaunchTemplateId: ref(id),
      Version: { "Fn::GetAtt": [id, "LatestVersionNumber"] },
    });
    const own = at("AWS::EC2::LaunchTemplate", "Web/LaunchTemplate/Resource", {
      LaunchTemplateData: { SecurityGroupIds: [{ "Fn::GetAtt": ["Sg", "GroupId"] }] },
    });
    expect(
      run({ Asg: asg({ LaunchTemplate: template("Lt") }), Lt: own, Sg: group }).absorbedBy,
    ).toEqual({ Asg: "Web/ASG", Lt: "Web/ASG", Sg: "Web/ASG" });

    const { after, uses } = attachOnly(
      assembly({
        A: at("AWS::AutoScaling::AutoScalingGroup", "A/ASG", { LaunchTemplate: template("Lt") }),
        B: at("AWS::AutoScaling::AutoScalingGroup", "B/ASG", {
          MixedInstancesPolicy: {
            LaunchTemplate: { LaunchTemplateSpecification: template("Lt") },
          },
        }),
        Lt: at("AWS::EC2::LaunchTemplate", "Lt/Resource"),
      }),
    );
    expect(after.elements.map((element) => element.path)).toEqual(["A/ASG", "B/ASG", "Lt"]);
    expect(
      run({
        Vm: at("AWS::EC2::Instance", "Vm/Resource", {
          LaunchTemplate: { LaunchTemplateName: { "Fn::GetAtt": ["Lt", "LaunchTemplateName"] } },
        }),
        Lt: at("AWS::EC2::LaunchTemplate", "Lt/Resource"),
      }).absorbedBy,
    ).toEqual({ Lt: "Vm", Vm: "Vm" });
    expect(
      run({
        Asg: asg({
          LaunchTemplate: {
            LaunchTemplateId: "lt-0123",
            Version: { "Fn::GetAtt": ["Lt", "LatestVersionNumber"] },
          },
        }),
        Lt: at("AWS::EC2::LaunchTemplate", "Lt/Resource"),
      }).absorbedBy,
    ).toEqual({ Asg: "Web/ASG", Lt: "Web/ASG" });
    expect(
      run({
        Asg: asg({ LaunchTemplate: { LaunchTemplateId: ref("Lt"), Version: "1" } }),
        Lt: at("AWS::EC2::LaunchTemplate", "Lt/Resource"),
      }).absorbedBy,
    ).toEqual({ Asg: "Web/ASG", Lt: "Web/ASG" });
    expect(uses.map(({ from, to, evidence }) => ({ from, to, evidence }))).toEqual([
      { from: "A/ASG", to: "Lt", evidence: ["A: AWS::AutoScaling::AutoScalingGroup"] },
      { from: "B/ASG", to: "Lt", evidence: ["B: AWS::AutoScaling::AutoScalingGroup"] },
    ]);
  });
});

describe("attach: key pairs", () => {
  const key = at("AWS::EC2::KeyPair", "Key/Resource");
  const instance = (path: string) => at("AWS::EC2::Instance", path, { KeyName: ref("Key") });
  const template = at("AWS::EC2::LaunchTemplate", "Lt/Resource", {
    LaunchTemplateData: { KeyName: ref("Key") },
  });
  const asg = (path: string) =>
    at("AWS::AutoScaling::AutoScalingGroup", path, {
      LaunchTemplate: { LaunchTemplateId: ref("Lt") },
    });

  it("folds a key pair into the one instance that uses it", () => {
    expect(run({ Key: key, Vm: instance("Vm/Resource") }).absorbedBy).toEqual({
      Key: "Vm",
      Vm: "Vm",
    });
  });

  it("folds a key pair into the group that uses it through a launch template or configuration", () => {
    expect(run({ Key: key, Lt: template, Asg: asg("Web/ASG") }).absorbedBy).toEqual({
      Key: "Web/ASG",
      Lt: "Web/ASG",
      Asg: "Web/ASG",
    });
    expect(
      run({
        Key: key,
        Config: at("AWS::AutoScaling::LaunchConfiguration", "Web/LaunchConfig", {
          KeyName: ref("Key"),
        }),
        Asg: at("AWS::AutoScaling::AutoScalingGroup", "Web/ASG", {
          LaunchConfigurationName: ref("Config"),
        }),
      }).absorbedBy,
    ).toEqual({ Key: "Web/ASG", Config: "Web/ASG", Asg: "Web/ASG" });
  });

  it("keeps a key pair inside the launch template or configuration that two groups share", () => {
    const { absorbedBy } = run({ Key: key, Lt: template, A: asg("A/ASG"), B: asg("B/ASG") });
    expect(absorbedBy).toEqual({ Key: "Lt", Lt: "Lt", A: "A/ASG", B: "B/ASG" });
    const configured = (path: string) =>
      at("AWS::AutoScaling::AutoScalingGroup", path, { LaunchConfigurationName: ref("Config") });
    expect(
      run({
        Key: key,
        Config: at("AWS::AutoScaling::LaunchConfiguration", "Config", { KeyName: ref("Key") }),
        A: configured("A/ASG"),
        B: configured("B/ASG"),
      }).absorbedBy,
    ).toEqual({ Key: "Config", Config: "Config", A: "A/ASG", B: "B/ASG" });
  });

  it("keeps a key pair that two instances share, and each uses it", () => {
    const { after, uses } = attachOnly(
      assembly({ Key: key, A: instance("A/Resource"), B: instance("B/Resource") }),
    );
    expect(after.elements.find((element) => element.path === "Key")).toMatchObject({
      kind: "resource",
      icon: "aws:ec2",
    });
    expect(uses.map(({ from, to, evidence }) => ({ from, to, evidence }))).toEqual([
      { from: "A", to: "Key", evidence: ["A: AWS::EC2::Instance"] },
      { from: "B", to: "Key", evidence: ["B: AWS::EC2::Instance"] },
    ]);
  });

  it.each([
    ["AWS::EKS::Nodegroup", { RemoteAccess: { Ec2SshKey: ref("Key") } }],
    ["AWS::Batch::ComputeEnvironment", { ComputeResources: { Ec2KeyPair: ref("Key") } }],
    ["AWS::EMR::Cluster", { Instances: { Ec2KeyName: ref("Key") } }],
    ["AWS::ImageBuilder::InfrastructureConfiguration", { KeyPair: ref("Key") }],
  ])("keeps a key pair that an instance shares with %s", (type, properties) => {
    const { after, uses } = attachOnly(
      assembly({ Key: key, Other: at(type, "Other", properties), Vm: instance("Vm/Resource") }),
    );
    expect(after.absorbedBy.get("Key")).toBe("Key");
    expect(uses.map(({ from, to }) => `${from} -> ${to}`)).toEqual(["Other -> Key", "Vm -> Key"]);
  });
});

describe("attach: shared security groups", () => {
  const instance = (path: string) =>
    at("AWS::EC2::Instance", path, { SecurityGroupIds: [{ "Fn::GetAtt": ["Sg", "GroupId"] }] });

  it("keeps a group that two elements use, and each user uses it", () => {
    const { after, uses } = attachOnly(
      assembly({
        Sg: at("AWS::EC2::SecurityGroup", "AppSg/Resource"),
        Web0: instance("Web0/Resource"),
        Web1: instance("Web1/Resource"),
      }),
    );
    expect(after.elements.find((element) => element.path === "AppSg")).toMatchObject({
      kind: "security",
      icon: "bootstrap:shield-lock",
    });
    expect(uses).toEqual([
      {
        from: "Web0",
        to: "AppSg",
        kind: "uses",
        via: "ref",
        confidence: "high",
        evidence: ["Web0: AWS::EC2::Instance"],
      },
      {
        from: "Web1",
        to: "AppSg",
        kind: "uses",
        via: "ref",
        confidence: "high",
        evidence: ["Web1: AWS::EC2::Instance"],
      },
    ]);
  });

  it("draws the user an accessory folded into, and nothing for a group that folds", () => {
    const { uses } = attachOnly(
      assembly({
        Sg: at("AWS::EC2::SecurityGroup", "AppSg/Resource"),
        Web: instance("Web/Resource"),
        Asg: at("AWS::AutoScaling::AutoScalingGroup", "Fleet/ASG", {
          LaunchConfigurationName: ref("Config"),
        }),
        Config: at("AWS::AutoScaling::LaunchConfiguration", "Fleet/LaunchConfig", {
          SecurityGroups: [ref("Sg")],
        }),
      }),
    );
    expect(uses.map(({ from, to, evidence }) => ({ from, to, evidence }))).toEqual([
      {
        from: "Fleet/ASG",
        to: "AppSg",
        evidence: ["Config: AWS::AutoScaling::LaunchConfiguration"],
      },
      { from: "Web", to: "AppSg", evidence: ["Web: AWS::EC2::Instance"] },
    ]);
    expect(
      attachOnly(
        assembly({
          Sg: at("AWS::EC2::SecurityGroup", "AppSg/Resource"),
          Web: instance("Web/Resource"),
        }),
      ).uses,
    ).toEqual([]);
  });

  it("lists the evidence of a user and what folds into it from a nested stack in sorted order", () => {
    const groupId: Json = { "Fn::GetAtt": ["Sg", "GroupId"] };
    const { model } = generate(
      multiStackAssembly({
        S: {
          resources: {
            Sg: at("AWS::EC2::SecurityGroup", "AppSg/Resource"),
            Web: instance("Web/Resource"),
            Vm: at("AWS::EC2::Instance", "Vm/Resource", {
              SecurityGroupIds: [groupId],
              LaunchTemplate: {
                LaunchTemplateId: { "Fn::GetAtt": [nestedStackId("Inner"), "Outputs.Lt"] },
              },
            }),
          },
          nested: {
            Inner: {
              parameters: { SgId: groupId },
              resources: {
                Lt: at("AWS::EC2::LaunchTemplate", "Template/Resource", {
                  LaunchTemplateData: { SecurityGroupIds: [ref("SgId")] },
                }),
              },
              outputs: { Lt: { Value: ref("Lt") } },
            },
          },
        },
      }),
    );
    expect(model).toContain(
      "        evidence 'Lt: AWS::EC2::LaunchTemplate'\n        evidence 'Vm: AWS::EC2::Instance'\n",
    );
  });

  it("draws nothing from a user that folds into the group it uses", () => {
    const { after, uses } = attachOnly(
      assembly({
        Sg: at("AWS::EC2::SecurityGroup", "AppSg/Resource", { SecurityGroups: [ref("Inner")] }),
        Inner: at("AWS::EC2::SecurityGroup", "InnerSg/Resource", { SecurityGroups: [ref("Sg")] }),
        Web: instance("Web/Resource"),
      }),
    );
    expect(after.absorbedBy.get("Inner")).toBe("AppSg");
    expect(uses.map(({ from, to }) => `${from} -> ${to}`)).toEqual(["Web -> AppSg"]);
  });

  it("folds a group whose users all end up in one element", () => {
    const result = run({
      Sg: at("AWS::EC2::SecurityGroup", "AppSg/Resource"),
      Vm: at("AWS::EC2::Instance", "Vm/Resource", {
        SecurityGroupIds: [ref("Sg")],
        LaunchTemplate: { LaunchTemplateId: ref("Lt") },
      }),
      Lt: at("AWS::EC2::LaunchTemplate", "Lt/Resource", {
        LaunchTemplateData: { SecurityGroupIds: [ref("Sg")] },
      }),
    });
    expect(result.absorbedBy).toEqual({ Lt: "Vm", Sg: "Vm", Vm: "Vm" });
  });

  it("names the target that passes a group to an ECS task as the evidence", () => {
    const { uses } = attachOnly(
      assembly({
        Sg: at("AWS::EC2::SecurityGroup", "AppSg/Resource"),
        Web: instance("Web/Resource"),
        Task: at("AWS::ECS::TaskDefinition", "Task/Resource"),
        Rule: at("AWS::Events::Rule", "Nightly/Resource", {
          Targets: [
            {
              EcsParameters: {
                TaskDefinitionArn: ref("Task"),
                NetworkConfiguration: {
                  AwsVpcConfiguration: { SecurityGroups: [ref("Sg")] },
                },
              },
            },
          ],
        }),
      }),
    );
    expect(uses.map(({ from, to, evidence }) => ({ from, to, evidence }))).toEqual([
      // The rule runs a task definition that no service owns, so the task stays and is drawn.
      { from: "Nightly", to: "Task", evidence: ["Rule: AWS::Events::Rule"] },
      { from: "Task", to: "AppSg", evidence: ["Rule: AWS::Events::Rule"] },
      { from: "Web", to: "AppSg", evidence: ["Web: AWS::EC2::Instance"] },
    ]);
  });

  it("lets a user's uses win over a security group rule in the same direction", () => {
    const fn = (path: string, groups: string[]) =>
      at("AWS::Lambda::Function", path, { VpcConfig: { SecurityGroupIds: groups.map(ref) } });
    const drawn = relations(
      generate(
        assembly({
          Shared: at("AWS::EC2::SecurityGroup", "Shared/Resource"),
          Own: at("AWS::EC2::SecurityGroup", "Own/Resource"),
          Ingress: at("AWS::EC2::SecurityGroupIngress", "Shared/from Own", {
            GroupId: ref("Shared"),
            SourceSecurityGroupId: ref("Own"),
          }),
          A: fn("A/Resource", ["Own", "Shared"]),
          B: fn("B/Resource", ["Shared"]),
        }),
      ).model,
    );
    expect(drawn.map(({ from, kind, to }) => `${from} -[${kind}]-> ${to}`)).toEqual([
      "a -[uses]-> shared",
      "b -[uses]-> shared",
    ]);
  });

  it("draws nothing for an unused group or one that only ingress rules name", () => {
    const { after, uses } = attachOnly(
      assembly({
        Sg: at("AWS::EC2::SecurityGroup", "AppSg/Resource"),
        Other: at("AWS::EC2::SecurityGroup", "OtherSg/Resource"),
        Rule: at("AWS::EC2::SecurityGroupIngress", "AppSg/from Other", {
          GroupId: ref("Sg"),
          SourceSecurityGroupId: ref("Other"),
        }),
      }),
    );
    expect(after.elements.map((element) => element.path)).toEqual(["AppSg", "OtherSg"]);
    expect(uses).toEqual([]);
  });
});

describe("attach: accessories across a nested stack", () => {
  const sameAsPlain = (
    parent: Record<string, TestResource>,
    nested: Record<string, TestResource>,
    parameters: Record<string, Json>,
    outputs: Record<string, Json>,
    plainNested: Record<string, TestResource>,
  ) => {
    const viaNested = generate(
      multiStackAssembly({
        S: {
          resources: parent,
          nested: {
            N: {
              parameters,
              outputs: Object.fromEntries(
                Object.entries(outputs).map(([name, value]) => [name, { Value: value }]),
              ),
              resources: nested,
            },
          },
        },
      }),
    );
    const plain = generate(assembly({ ...parent, ...plainNested }));
    expect(viaNested).toEqual(plain);
    return plain.model;
  };

  it("folds a subscription in the parent into the topic a nested stack outputs, as without the nested stack", () => {
    const model = sameAsPlain(
      {
        Sub: at("AWS::SNS::Subscription", "Sub/Resource", {
          TopicArn: { "Fn::GetAtt": [nestedStackId("N"), "Outputs.TopicArn"] },
        }),
      },
      { Topic: at("AWS::SNS::Topic", "Topic/Resource") },
      {},
      { TopicArn: ref("Topic") },
      {
        Sub: at("AWS::SNS::Subscription", "Sub/Resource", { TopicArn: ref("Topic") }),
        Topic: at("AWS::SNS::Topic", "N/Topic/Resource"),
      },
    );
    expect(model).not.toContain(" sub = ");
  });

  it("keeps a security group that a function in a nested stack also uses, as without the nested stack", () => {
    const fn = (path: string, group: Json) =>
      at("AWS::Lambda::Function", path, { VpcConfig: { SecurityGroupIds: [group] } });
    const groupId = { "Fn::GetAtt": ["Sg", "GroupId"] };
    const model = sameAsPlain(
      {
        Sg: at("AWS::EC2::SecurityGroup", "Sg/Resource"),
        A: fn("A/Resource", groupId),
      },
      { B: fn("B/Resource", ref("SgId")) },
      { SgId: groupId },
      {},
      {
        Sg: at("AWS::EC2::SecurityGroup", "Sg/Resource"),
        A: fn("A/Resource", groupId),
        B: fn("N/B/Resource", groupId),
      },
    );
    expect(model).toContain("sg = security");
  });
});

describe("attach: parts that name their parent by id", () => {
  const fn = (path: string) => at("AWS::Lambda::Function", path);
  const api = (path: string) => at("AWS::ApiGatewayV2::Api", path);
  const apiId = (id: string) => ({ ApiId: ref(id) });

  it("folds L1 routes, integrations, a stage and a deployment beside the API into it", () => {
    const result = run({
      Api: api("Api"),
      Fn: fn("Handler/Resource"),
      Integration: at("AWS::ApiGatewayV2::Integration", "Integration", {
        ...apiId("Api"),
        IntegrationUri: arn("Fn"),
      }),
      Route: at("AWS::ApiGatewayV2::Route", "Route", {
        ...apiId("Api"),
        Target: { "Fn::Join": ["", ["integrations/", ref("Integration")]] },
      }),
      Deployment: at("AWS::ApiGatewayV2::Deployment", "Deployment", apiId("Api")),
      Stage: at("AWS::ApiGatewayV2::Stage", "Stage", {
        ...apiId("Api"),
        DeploymentId: ref("Deployment"),
      }),
    });
    expect(result.elements.map(({ path, cfnTypes }) => ({ path, cfnTypes }))).toEqual([
      {
        path: "Api",
        cfnTypes: [
          "AWS::ApiGatewayV2::Api",
          "AWS::ApiGatewayV2::Deployment",
          "AWS::ApiGatewayV2::Integration",
          "AWS::ApiGatewayV2::Route",
          "AWS::ApiGatewayV2::Stage",
        ],
      },
      { path: "Handler", cfnTypes: ["AWS::Lambda::Function"] },
    ]);
  });

  it("keeps the API's route to the function an integration names", () => {
    const drawn = relations(
      generate(
        assembly({
          Api: api("Api"),
          Fn: fn("Handler/Resource"),
          Integration: at("AWS::ApiGatewayV2::Integration", "Integration", {
            ...apiId("Api"),
            IntegrationUri: arn("Fn"),
          }),
        }),
      ).model,
    );
    expect(drawn.map(({ from, kind, to }) => `${from} -[${kind}]-> ${to}`)).toEqual([
      "api -[route]-> handler",
    ]);
  });

  it("folds REST API and AppSync parts into the parent their id property names", () => {
    expect(
      paths({
        Rest: at("AWS::ApiGateway::RestApi", "Rest/Resource"),
        Auth: at("AWS::ApiGateway::Authorizer", "Auth", { RestApiId: ref("Rest") }),
        Gql: at("AWS::AppSync::GraphQLApi", "Gql/Resource"),
        Resolver: at("AWS::AppSync::Resolver", "Resolver/Resource", {
          ApiId: { "Fn::GetAtt": ["Gql", "ApiId"] },
        }),
        Events: at("AWS::AppSync::Api", "Events/Resource"),
        Channel: at("AWS::AppSync::ChannelNamespace", "Channel/Resource", {
          ApiId: { "Fn::GetAtt": ["Events", "ApiId"] },
        }),
      }),
    ).toEqual(["Events", "Gql", "Rest"]);
  });

  it("keeps a part whose id names no parent of its parent type, or a parent in another service", () => {
    expect(
      paths({
        Rest: at("AWS::ApiGateway::RestApi", "Rest/Resource"),
        Http: api("Http"),
        WrongParent: at("AWS::ApiGatewayV2::Route", "WrongParent", { ApiId: ref("Rest") }),
        OtherKey: at("AWS::ApiGatewayV2::Route", "OtherKey", { RestApiId: ref("Http") }),
        Imported: at("AWS::ApiGatewayV2::Route", "Imported", { ApiId: "abc123" }),
      }),
    ).toEqual(["Http", "Imported", "OtherKey", "Rest", "WrongParent"]);
  });

  it("keeps a part whose construct also holds a resource that is no part", () => {
    expect(
      paths({
        Api: api("Api"),
        Route: at("AWS::ApiGatewayV2::Route", "Chat/Resource", apiId("Api")),
        Fn: fn("Chat/Handler/Resource"),
        Role: at("AWS::IAM::Role", "Chat/Handler/ServiceRole/Resource"),
      }),
    ).toEqual(["Api", "Chat"]);
    expect(
      paths({
        Api: api("Api"),
        Route: at("AWS::ApiGatewayV2::Route", "Chat/Resource", apiId("Api")),
        Role: at("AWS::IAM::Role", "Chat/Role/Resource"),
      }),
    ).toEqual(["Api"]);
  });

  it("folds a stage together with the domain mapping CDK puts under the stage's construct", () => {
    expect(
      run({
        Api: api("Api"),
        Domain: at("AWS::ApiGatewayV2::DomainName", "Domain/Resource"),
        Stage: at("AWS::ApiGatewayV2::Stage", "Stage/Resource", apiId("Api")),
        Mapping: at("AWS::ApiGatewayV2::ApiMapping", "Stage/Mapping/Resource", {
          ...apiId("Api"),
          DomainName: ref("Domain"),
          Stage: ref("Stage"),
        }),
      }).elements.map(({ path, cfnTypes }) => ({ path, cfnTypes })),
    ).toEqual([
      {
        path: "Api",
        cfnTypes: [
          "AWS::ApiGatewayV2::Api",
          "AWS::ApiGatewayV2::ApiMapping",
          "AWS::ApiGatewayV2::Stage",
        ],
      },
      { path: "Domain", cfnTypes: ["AWS::ApiGatewayV2::DomainName"] },
    ]);
  });

  it("folds parts that reach their parent through a nested stack's parameters or outputs, as in one template", () => {
    const route = (properties: Record<string, Json>) =>
      at("AWS::ApiGatewayV2::Route", "Route/Resource", properties);
    const plain = generate(
      assembly({
        Api: api("Api/Resource"),
        Route: at("AWS::ApiGatewayV2::Route", "Routes/Route/Resource", apiId("Api")),
      }),
    );
    const viaParameter = generate(
      multiStackAssembly({
        S: {
          resources: { Api: api("Api/Resource") },
          nested: {
            Routes: {
              parameters: { ApiIdParam: ref("Api") },
              resources: { Route: route({ ApiId: ref("ApiIdParam") }) },
            },
          },
        },
      }),
    );
    const viaOutput = generate(
      multiStackAssembly({
        S: {
          resources: {
            Route: at("AWS::ApiGatewayV2::Route", "Route/Resource", {
              ApiId: { "Fn::GetAtt": [nestedStackId("Apis"), "Outputs.ApiId"] },
            }),
          },
          nested: {
            Apis: {
              outputs: { ApiId: { Value: ref("Api") } },
              resources: { Api: api("Api/Resource") },
            },
          },
        },
      }),
    );
    expect(viaParameter.model).toContain(
      "cfnTypes 'AWS::ApiGatewayV2::Api, AWS::ApiGatewayV2::Route'",
    );
    expect(viaParameter.model).not.toContain("routesRoute");
    expect(viaOutput.model).toContain(
      "cfnTypes 'AWS::ApiGatewayV2::Api, AWS::ApiGatewayV2::Route'",
    );
    expect(viaOutput.model).not.toContain(" route = ");
    expect(plain.model).not.toContain("routesRoute");
  });

  it("passes a nested stack's parameter on only when its value names exactly one element", () => {
    const nestedRoute = (value: Json) =>
      generate(
        multiStackAssembly({
          S: {
            resources: { Api: api("Api/Resource"), Other: api("Other/Resource") },
            nested: {
              Routes: {
                parameters: { ApiIdParam: value },
                resources: {
                  Route: at("AWS::ApiGatewayV2::Route", "Route/Resource", {
                    ApiId: ref("ApiIdParam"),
                  }),
                },
              },
            },
          },
        }),
      ).model;
    expect(nestedRoute({ "Fn::Join": [":", [ref("AWS::Region"), ref("Api")]] })).not.toContain(
      "routesRoute",
    );
    expect(nestedRoute({ "Fn::Join": [":", [ref("Api"), ref("Other")]] })).toContain("routesRoute");
  });

  it("follows an output up through two nested stacks", () => {
    const { model } = generate(
      multiStackAssembly({
        S: {
          resources: {
            Route: at("AWS::ApiGatewayV2::Route", "Route/Resource", {
              ApiId: { "Fn::GetAtt": [nestedStackId("Mid"), "Outputs.ApiId"] },
            }),
          },
          nested: {
            Mid: {
              outputs: {
                ApiId: { Value: { "Fn::GetAtt": [nestedStackId("Leaf"), "Outputs.ApiId"] } },
              },
              resources: {},
              nested: {
                Leaf: {
                  outputs: { ApiId: { Value: ref("Api") } },
                  resources: { Api: api("Api/Resource") },
                },
              },
            },
          },
        },
      }),
    );
    expect(model).toContain("cfnTypes 'AWS::ApiGatewayV2::Api, AWS::ApiGatewayV2::Route'");
  });

  it("keeps types that join two parents or whose parent id is optional", () => {
    expect(
      paths({
        Api: api("Api"),
        Domain: at("AWS::ApiGatewayV2::DomainName", "Domain/Resource"),
        Mapping: at("AWS::ApiGatewayV2::ApiMapping", "Mapping/Resource", {
          ...apiId("Api"),
          DomainName: ref("Domain"),
        }),
        Rest: at("AWS::ApiGateway::RestApi", "Rest/Resource"),
        BasePath: at("AWS::ApiGateway::BasePathMapping", "BasePath/Resource", {
          RestApiId: ref("Rest"),
          DomainName: "example.com",
        }),
        Plan: at("AWS::ApiGateway::UsagePlan", "Plan/Resource", {
          ApiStages: [{ ApiId: ref("Rest"), Stage: "prod" }],
        }),
      }),
    ).toEqual(["Api", "BasePath", "Domain", "Mapping", "Plan", "Rest"]);
  });
});

describe("attach: Bedrock, Kendra and Cognito parts", () => {
  const att = (id: string, attribute: string): Json => ({ "Fn::GetAtt": [id, attribute] });

  it("folds an agent alias, a data source, a Kendra data source and a user pool group, each beside its parent, into the parent", () => {
    expect(
      paths({
        Agent: at("AWS::Bedrock::Agent", "Agent/Resource", {
          AgentKnowledgeBases: [{ KnowledgeBaseId: att("Kb", "KnowledgeBaseId") }],
        }),
        Alias: at("AWS::Bedrock::AgentAlias", "AgentAlias", { AgentId: att("Agent", "AgentId") }),
        Kb: at("AWS::Bedrock::KnowledgeBase", "KnowledgeBase/Resource"),
        KbSource: at("AWS::Bedrock::DataSource", "DataSource", {
          KnowledgeBaseId: att("Kb", "KnowledgeBaseId"),
        }),
        Index: at("AWS::Kendra::Index", "Index/Resource"),
        IndexSource: at("AWS::Kendra::DataSource", "WebCrawler", { IndexId: att("Index", "Id") }),
        Pool: at("AWS::Cognito::UserPool", "Auth/UserPool/Resource"),
        Group: at("AWS::Cognito::UserPoolGroup", "Auth/AdminGroup", { UserPoolId: ref("Pool") }),
      }),
    ).toEqual(["Agent", "Auth/UserPool", "Index", "KnowledgeBase"]);
  });

  it("keeps an agent that names a knowledge base in a list item, as it is not a part of the knowledge base", () => {
    expect(
      paths({
        Agent: at("AWS::Bedrock::Agent", "Agent", {
          AgentKnowledgeBases: [{ KnowledgeBaseId: att("Kb", "KnowledgeBaseId") }],
        }),
        Kb: at("AWS::Bedrock::KnowledgeBase", "KnowledgeBase"),
      }),
    ).toEqual(["Agent", "KnowledgeBase"]);
  });
});

describe("attach: FSx parts", () => {
  const ontap = (property: string, id: string) => ({ OntapConfiguration: { [property]: ref(id) } });

  it("folds a storage VM, its volume and the volume's access point into the file system, each beside it", () => {
    const result = run({
      Fs: at("AWS::FSx::FileSystem", "Storage/FileSystem"),
      Svm: at("AWS::FSx::StorageVirtualMachine", "Storage/StorageVirtualMachine", {
        FileSystemId: ref("Fs"),
      }),
      Volume: at("AWS::FSx::Volume", "Storage/Volume", ontap("StorageVirtualMachineId", "Svm")),
      Attachment: at(
        "AWS::FSx::S3AccessPointAttachment",
        "AccessPoint/Attachment",
        ontap("VolumeId", "Volume"),
      ),
    });
    expect(result.elements).toEqual([
      {
        path: "Storage/FileSystem",
        kind: "filesystem",
        cfnTypes: [
          "AWS::FSx::FileSystem",
          "AWS::FSx::S3AccessPointAttachment",
          "AWS::FSx::StorageVirtualMachine",
          "AWS::FSx::Volume",
        ],
      },
    ]);
  });

  it("keeps a part whose construct also holds a part of another service", () => {
    expect(
      paths({
        Svm: at("AWS::FSx::StorageVirtualMachine", "Svm", { FileSystemId: "fs-0123456789abcdef0" }),
        Volume: at("AWS::FSx::Volume", "Volume/Resource", ontap("StorageVirtualMachineId", "Svm")),
        Api: at("AWS::ApiGatewayV2::Api", "Api"),
        Route: at("AWS::ApiGatewayV2::Route", "Volume/Route", { ApiId: ref("Api") }),
      }),
    ).toEqual(["Api", "Svm", "Volume"]);
  });

  it("keeps an element whose parts name parents in two file systems, and follows a part named inside another part's construct", () => {
    const twoSystems = {
      Fs1: at("AWS::FSx::FileSystem", "Fs1"),
      Fs2: at("AWS::FSx::FileSystem", "Fs2"),
      Svm2: at("AWS::FSx::StorageVirtualMachine", "Svm2", { FileSystemId: ref("Fs2") }),
    };
    expect(
      run({
        ...twoSystems,
        Svm1: at("AWS::FSx::StorageVirtualMachine", "Svm1/Resource", { FileSystemId: ref("Fs1") }),
        Volume: at("AWS::FSx::Volume", "Svm1/Volume", ontap("StorageVirtualMachineId", "Svm2")),
      }).absorbedBy,
    ).toEqual({ Fs1: "Fs1", Fs2: "Fs2", Svm1: "Svm1", Svm2: "Fs2", Volume: "Svm1" });
    expect(
      run({
        Fs: at("AWS::FSx::FileSystem", "Fs"),
        Svm: at("AWS::FSx::StorageVirtualMachine", "Svm/Resource", { FileSystemId: ref("Fs") }),
        Volume: at("AWS::FSx::Volume", "Svm/Volume", ontap("StorageVirtualMachineId", "Svm")),
        Attachment: at(
          "AWS::FSx::S3AccessPointAttachment",
          "Attachment",
          ontap("VolumeId", "Volume"),
        ),
      }).absorbedBy,
    ).toEqual({ Attachment: "Fs", Fs: "Fs", Svm: "Fs", Volume: "Fs" });
  });

  it("folds a volume into its storage VM when the storage VM stays", () => {
    expect(
      run({
        Svm: at("AWS::FSx::StorageVirtualMachine", "Svm", { FileSystemId: "fs-0123456789abcdef0" }),
        Volume: at("AWS::FSx::Volume", "Volume", ontap("StorageVirtualMachineId", "Svm")),
      }).absorbedBy,
    ).toEqual({ Svm: "Svm", Volume: "Svm" });
  });

  it("keeps a volume whose construct also holds its access point when the access point names another volume", () => {
    expect(
      paths({
        Svm: at("AWS::FSx::StorageVirtualMachine", "Svm", { FileSystemId: "fs-0123456789abcdef0" }),
        Volume: at("AWS::FSx::Volume", "Volume/Resource", ontap("StorageVirtualMachineId", "Svm")),
        Other: at("AWS::FSx::Volume", "Other", ontap("StorageVirtualMachineId", "Svm")),
        Attachment: at(
          "AWS::FSx::S3AccessPointAttachment",
          "Volume/Attachment",
          ontap("VolumeId", "Other"),
        ),
      }),
    ).toEqual(["Svm"]);
  });
});

describe("attach: OpenZFS volumes and snapshots", () => {
  const rootVolume = { "Fn::GetAtt": ["Fs", "RootVolumeId"] };
  const child = (path: string, parent: Json) =>
    at("AWS::FSx::Volume", path, {
      VolumeType: "OPENZFS",
      OpenZFSConfiguration: { ParentVolumeId: parent },
    });

  it("folds volumes at every depth under the root volume, and their snapshots, into the file system", () => {
    expect(
      run({
        Fs: at("AWS::FSx::FileSystem", "Fs/Resource", { FileSystemType: "OPENZFS" }),
        Home: child("Home", rootVolume),
        Users: child("Users", ref("Home")),
        Alice: child("Alice", { "Fn::GetAtt": ["Users", "VolumeId"] }),
        RootSnapshot: at("AWS::FSx::Snapshot", "RootSnapshot", { VolumeId: rootVolume }),
        AliceSnapshot: at("AWS::FSx::Snapshot", "AliceSnapshot", { VolumeId: ref("Alice") }),
      }).absorbedBy,
    ).toEqual({
      Alice: "Fs",
      AliceSnapshot: "Fs",
      Fs: "Fs",
      Home: "Fs",
      RootSnapshot: "Fs",
      Users: "Fs",
    });
  });

  it("keeps a volume whose parent another stack exports, and folds its children into it", () => {
    expect(
      run({
        Home: child("Home", { "Fn::ImportValue": "Storage:RootVolumeId" }),
        Users: child("Users", ref("Home")),
        Snapshot: at("AWS::FSx::Snapshot", "Snapshot", { VolumeId: ref("Users") }),
      }).absorbedBy,
    ).toEqual({ Home: "Home", Snapshot: "Home", Users: "Home" });
  });
});

describe("attach: accessories that one owner names", () => {
  const cluster = (path: string, group: string) =>
    at("AWS::RDS::DBCluster", path, { DBClusterParameterGroupName: ref(group) });

  it("folds a parameter group into the one cluster or instance that names it, and keeps a shared one", () => {
    expect(
      run({
        Group: at("AWS::RDS::DBClusterParameterGroup", "Group/Resource"),
        Db: cluster("Db/Resource", "Group"),
        Writer: at("AWS::RDS::DBInstance", "Db/Writer/Resource", {
          DBParameterGroupName: ref("InstanceGroup"),
        }),
        InstanceGroup: at("AWS::RDS::DBParameterGroup", "InstanceGroup/Resource"),
        Single: at("AWS::RDS::DBInstance", "Single/Resource", {
          DBParameterGroupName: ref("SingleGroup"),
        }),
        SingleGroup: at("AWS::RDS::DBParameterGroup", "SingleGroup/Resource"),
      }).absorbedBy,
    ).toEqual({
      Db: "Db",
      Group: "Db",
      InstanceGroup: "Db",
      Single: "Single",
      SingleGroup: "Single",
      Writer: "Db",
    });
    expect(
      run({
        Upgrade: at("AWS::RDS::DBParameterGroup", "Upgrade/Resource"),
        Db: at("AWS::RDS::DBCluster", "Db/Resource", {
          DBInstanceParameterGroupName: ref("Upgrade"),
        }),
      }).absorbedBy,
    ).toEqual({ Db: "Db", Upgrade: "Db" });
    expect(
      paths({
        Group: at("AWS::RDS::DBClusterParameterGroup", "Group/Resource"),
        A: cluster("A/Resource", "Group"),
        B: cluster("B/Resource", "Group"),
      }),
    ).toEqual(["A", "B", "Group"]);
  });

  it("folds Neptune and DocumentDB parameter groups and an RDS option group into their one database, and keeps a shared one", () => {
    expect(
      run({
        ClusterGroup: at("AWS::Neptune::DBClusterParameterGroup", "ClusterGroup"),
        InstanceGroup: at("AWS::Neptune::DBParameterGroup", "InstanceGroup"),
        Graph: at("AWS::Neptune::DBCluster", "Graph/Resource", {
          DBClusterParameterGroupName: ref("ClusterGroup"),
        }),
        GraphInstance: at("AWS::Neptune::DBInstance", "Graph/Instance1", {
          DBClusterIdentifier: ref("Graph"),
          DBParameterGroupName: ref("InstanceGroup"),
        }),
        DocGroup: at("AWS::DocDB::DBClusterParameterGroup", "DocGroup"),
        Docs: at("AWS::DocDB::DBCluster", "Docs/Resource", {
          DBClusterParameterGroupName: ref("DocGroup"),
        }),
        Options: at("AWS::RDS::OptionGroup", "Options/Resource"),
        Orders: at("AWS::RDS::DBInstance", "Orders/Resource", { OptionGroupName: ref("Options") }),
      }).absorbedBy,
    ).toEqual({
      ClusterGroup: "Graph",
      DocGroup: "Docs",
      Docs: "Docs",
      Graph: "Graph",
      GraphInstance: "Graph",
      InstanceGroup: "Graph",
      Options: "Orders",
      Orders: "Orders",
    });
    expect(
      paths({
        Upgrade: at("AWS::Neptune::DBParameterGroup", "Upgrade"),
        A: at("AWS::Neptune::DBCluster", "A", { DBInstanceParameterGroupName: ref("Upgrade") }),
        B: at("AWS::Neptune::DBInstance", "B", { DBParameterGroupName: ref("Upgrade") }),
        Options: at("AWS::RDS::OptionGroup", "Options"),
        C: at("AWS::RDS::DBInstance", "C", { OptionGroupName: ref("Options") }),
        D: at("AWS::RDS::DBInstance", "D", { OptionGroupName: ref("Options") }),
      }),
    ).toEqual(["A", "B", "C", "D", "Options", "Upgrade"]);
  });

  it("keeps a group that a database of another service names by the same property", () => {
    expect(
      paths({
        Group: at("AWS::DocDB::DBClusterParameterGroup", "Group"),
        Graph: at("AWS::Neptune::DBCluster", "Graph", {
          DBClusterParameterGroupName: ref("Group"),
        }),
      }),
    ).toEqual(["Graph", "Group"]);
  });

  const cdn = (path: string, behavior: Record<string, Json>, origin: Record<string, Json> = {}) =>
    at("AWS::CloudFront::Distribution", path, {
      DistributionConfig: { DefaultCacheBehavior: behavior, Origins: [origin] },
    });
  const arnStatement = (type: string, id: string): Json => ({ [type]: { Arn: arn(id) } });
  const waf = (type: "WebACL" | "RuleGroup", path: string, ...statements: Json[]) =>
    at(`AWS::WAFv2::${type}`, path, { Rules: statements.map((Statement) => ({ Statement })) });

  it("folds each CloudFront setting into the one distribution that names it, through a function or key group too", () => {
    const resources = {
      Site: cdn(
        "Site/Resource",
        {
          FunctionAssociations: [{ FunctionARN: { "Fn::GetAtt": ["Rewrite", "FunctionARN"] } }],
          ResponseHeadersPolicyId: ref("Headers"),
          CachePolicyId: ref("Cache"),
          OriginRequestPolicyId: ref("Request"),
          TrustedKeyGroups: [ref("Signers")],
        },
        { OriginAccessControlId: { "Fn::GetAtt": ["Oac", "Id"] } },
      ),
      Rewrite: at("AWS::CloudFront::Function", "Rewrite/Resource", {
        FunctionConfig: { KeyValueStoreAssociations: [{ KeyValueStoreARN: arn("Routes") }] },
      }),
      Routes: at("AWS::CloudFront::KeyValueStore", "Routes/Resource"),
      Headers: at("AWS::CloudFront::ResponseHeadersPolicy", "Headers/Resource"),
      Cache: at("AWS::CloudFront::CachePolicy", "Cache/Resource"),
      Request: at("AWS::CloudFront::OriginRequestPolicy", "Request/Resource"),
      Oac: at("AWS::CloudFront::OriginAccessControl", "Oac/Resource"),
      Signers: at("AWS::CloudFront::KeyGroup", "Signers/Resource", {
        KeyGroupConfig: { Items: [ref("Signer")] },
      }),
      Signer: at("AWS::CloudFront::PublicKey", "Signer/Resource"),
    };
    expect(new Set(Object.values(run(resources).absorbedBy))).toEqual(new Set(["Site"]));
  });

  it("keeps a CloudFront setting that two distributions share, and each uses it", () => {
    const { after, uses } = attachOnly(
      assembly({
        A: cdn("A/Resource", { ResponseHeadersPolicyId: ref("Headers") }),
        B: at("AWS::CloudFront::Distribution", "B/Resource", {
          DistributionConfig: {
            CacheBehaviors: [
              { ResponseHeadersPolicyId: ref("Headers"), TrustedKeyGroups: [ref("Signers")] },
            ],
          },
        }),
        C: cdn("C/Resource", { TrustedKeyGroups: [ref("Signers")] }),
        Headers: at("AWS::CloudFront::ResponseHeadersPolicy", "Headers/Resource"),
        Signers: at("AWS::CloudFront::KeyGroup", "Signers/Resource", {
          KeyGroupConfig: { Items: [ref("Signer")] },
        }),
        Signer: at("AWS::CloudFront::PublicKey", "Signer/Resource"),
      }),
    );
    expect(after.elements.map(({ path }) => path)).toEqual(["A", "B", "C", "Headers", "Signers"]);
    expect(after.absorbedBy.get("Signer")).toBe("Signers");
    expect(uses.map(({ from, to, evidence }) => ({ from, to, evidence }))).toEqual([
      { from: "A", to: "Headers", evidence: ["A: AWS::CloudFront::Distribution"] },
      { from: "B", to: "Headers", evidence: ["B: AWS::CloudFront::Distribution"] },
      { from: "B", to: "Signers", evidence: ["B: AWS::CloudFront::Distribution"] },
      { from: "C", to: "Signers", evidence: ["C: AWS::CloudFront::Distribution"] },
    ]);
  });

  it("folds a key value store into the function that two distributions share, and keeps one that two functions share", () => {
    const site = (path: string, functionId: string) =>
      cdn(path, {
        FunctionAssociations: [{ FunctionARN: { "Fn::GetAtt": [functionId, "FunctionARN"] } }],
      });
    const edgeFunction = (path: string) =>
      at("AWS::CloudFront::Function", path, {
        FunctionConfig: { KeyValueStoreAssociations: [{ KeyValueStoreARN: arn("Routes") }] },
      });
    const Routes = at("AWS::CloudFront::KeyValueStore", "Routes/Resource");
    const draw = (resources: Record<string, TestResource>) => {
      const { after, uses } = attachOnly(assembly(resources));
      return {
        absorbedBy: Object.fromEntries(after.absorbedBy),
        uses: uses.map(({ from, to, evidence }) => ({ from, to, evidence })),
      };
    };
    expect(
      draw({
        A: site("A/Resource", "Rewrite"),
        B: site("B/Resource", "Rewrite"),
        Rewrite: edgeFunction("Rewrite/Resource"),
        Routes,
      }),
    ).toEqual({
      absorbedBy: { A: "A", B: "B", Rewrite: "Rewrite", Routes: "Rewrite" },
      uses: [
        { from: "A", to: "Rewrite", evidence: ["A: AWS::CloudFront::Distribution"] },
        { from: "B", to: "Rewrite", evidence: ["B: AWS::CloudFront::Distribution"] },
      ],
    });
    // Each function folds into its distribution, so the arrows start there.
    expect(
      draw({
        A: site("A/Resource", "OnA"),
        B: site("B/Resource", "OnB"),
        OnA: edgeFunction("OnA/Resource"),
        OnB: edgeFunction("OnB/Resource"),
        Routes,
      }),
    ).toEqual({
      absorbedBy: { A: "A", B: "B", OnA: "A", OnB: "B", Routes: "Routes" },
      uses: [
        { from: "A", to: "Routes", evidence: ["OnA: AWS::CloudFront::Function"] },
        { from: "B", to: "Routes", evidence: ["OnB: AWS::CloudFront::Function"] },
      ],
    });
  });

  it("keeps a public key that a field-level encryption profile also names", () => {
    expect(
      paths({
        Site: cdn("Site/Resource", { TrustedKeyGroups: [ref("Signers")] }),
        Signers: at("AWS::CloudFront::KeyGroup", "Signers/Resource", {
          KeyGroupConfig: { Items: [ref("Key")] },
        }),
        Key: at("AWS::CloudFront::PublicKey", "Key/Resource"),
        Profile: at("AWS::CloudFront::FieldLevelEncryptionProfile", "Profile", {
          FieldLevelEncryptionProfileConfig: {
            EncryptionEntities: { Items: [{ PublicKeyId: ref("Key") }] },
          },
        }),
      }),
    ).toEqual(["Key", "Profile", "Site"]);
  });

  it("folds WAF sets and rule groups into the one web ACL whose statements name them at any depth, and keeps shared ones", () => {
    const ips = arnStatement("IPSetReferenceStatement", "Ips");
    const sets = {
      Ips: at("AWS::WAFv2::IPSet", "Ips"),
      Bots: at("AWS::WAFv2::RegexPatternSet", "Bots"),
      Rules: waf("RuleGroup", "Rules", arnStatement("RegexPatternSetReferenceStatement", "Bots")),
      Acl: waf(
        "WebACL",
        "Acl",
        { AndStatement: { Statements: [{ NotStatement: { Statement: ips } }] } },
        arnStatement("RuleGroupReferenceStatement", "Rules"),
      ),
    };
    expect(run(sets).absorbedBy).toEqual({ Acl: "Acl", Bots: "Acl", Ips: "Acl", Rules: "Acl" });
    expect(paths({ ...sets, Other: waf("WebACL", "Other", ips) })).toEqual(["Acl", "Ips", "Other"]);
    expect(
      paths({
        ...sets,
        Other: waf("WebACL", "Other", arnStatement("RuleGroupReferenceStatement", "Rules")),
      }),
    ).toEqual(["Acl", "Other", "Rules"]);
  });

  it("draws an arrow from each web ACL to an IP set or rule group they share, and keeps a CloudFront or WAF setting that nothing names", () => {
    const office = arnStatement("IPSetReferenceStatement", "Office");
    const common = arnStatement("RuleGroupReferenceStatement", "Common");
    const { after, uses } = attachOnly(
      assembly({
        A: waf("WebACL", "A", office, common),
        B: waf("WebACL", "B", { NotStatement: { Statement: office } }, common),
        Office: at("AWS::WAFv2::IPSet", "Office"),
        Common: waf("RuleGroup", "Common", arnStatement("IPSetReferenceStatement", "Blocked")),
        Blocked: at("AWS::WAFv2::IPSet", "Blocked"),
        Unused: at("AWS::WAFv2::RegexPatternSet", "Unused"),
        UnusedCache: at("AWS::CloudFront::CachePolicy", "UnusedCache"),
      }),
    );
    expect(Object.fromEntries(after.absorbedBy)).toEqual({
      A: "A",
      B: "B",
      Blocked: "Common",
      Common: "Common",
      Office: "Office",
      Unused: "Unused",
      UnusedCache: "UnusedCache",
    });
    expect(
      uses.map(({ from, to, evidence }) => `${from} -> ${to} ${evidence.join()}`).sort(),
    ).toEqual([
      "A -> Common A: AWS::WAFv2::WebACL",
      "A -> Office A: AWS::WAFv2::WebACL",
      "B -> Common B: AWS::WAFv2::WebACL",
      "B -> Office B: AWS::WAFv2::WebACL",
    ]);
  });

  it("does not count another type's `Arn` or `Items` as a user of a WAF set or public key", () => {
    expect(
      paths({
        Ips: at("AWS::WAFv2::IPSet", "Ips"),
        Acl: waf("WebACL", "Acl", arnStatement("IPSetReferenceStatement", "Ips")),
        Key: at("AWS::CloudFront::PublicKey", "Key"),
        Signers: at("AWS::CloudFront::KeyGroup", "Signers", {
          KeyGroupConfig: { Items: [ref("Key")] },
        }),
        Rule: at("AWS::Events::Rule", "Rule", {
          Targets: [{ Arn: arn("Ips"), Items: ref("Key") }],
        }),
      }),
    ).toEqual(["Acl", "Rule", "Signers"]);
  });

  it("keeps a CloudFront or WAF setting whose construct also holds another resource", () => {
    expect(
      run({
        Acl: waf("WebACL", "Acl", arnStatement("IPSetReferenceStatement", "Ips")),
        Ips: at("AWS::WAFv2::IPSet", "Ips/Resource"),
        Updater: at("AWS::Lambda::Function", "Ips/Updater/Resource"),
        Site: cdn("Site", { ResponseHeadersPolicyId: ref("Headers") }),
        Headers: at("AWS::CloudFront::ResponseHeadersPolicy", "Headers/Resource"),
        Table: at("AWS::DynamoDB::Table", "Headers/Table/Resource"),
      }).elements.map(({ path }) => path),
    ).toEqual(["Acl", "Headers", "Ips", "Site"]);
    // A setting of the other service would vanish into the wrong owner.
    expect(
      paths({
        Acl: waf("WebACL", "Acl", arnStatement("IPSetReferenceStatement", "Ips")),
        Ips: at("AWS::WAFv2::IPSet", "Ips/Resource"),
        Headers: at("AWS::CloudFront::ResponseHeadersPolicy", "Ips/Headers/Resource"),
      }),
    ).toEqual(["Acl", "Ips"]);
  });

  const lb = (path: string) => at("AWS::ElasticLoadBalancingV2::LoadBalancer", path);
  const tg = (path: string) => at("AWS::ElasticLoadBalancingV2::TargetGroup", path);
  const listener = (path: string, lbId: string, ...groups: string[]) =>
    at("AWS::ElasticLoadBalancingV2::Listener", path, {
      LoadBalancerArn: ref(lbId),
      DefaultActions: [
        {
          Type: "forward",
          ForwardConfig: { TargetGroups: groups.map((g) => ({ TargetGroupArn: ref(g) })) },
        },
      ],
    });

  it("folds a target group beside the load balancer into it when only its listeners forward to it", () => {
    const result = run({
      Lb: lb("Lb/Resource"),
      Http: listener("Lb/Http/Resource", "Lb", "Tg"),
      Https: listener("Lb/Https/Resource", "Lb", "Tg"),
      Tg: tg("Tg/Resource"),
      Service: at("AWS::ECS::Service", "Service/Resource", {
        LoadBalancers: [{ TargetGroupArn: ref("Tg"), ContainerPort: 80 }],
      }),
    });
    expect(result.absorbedBy).toEqual({
      Http: "Lb",
      Https: "Lb",
      Lb: "Lb",
      Service: "Service",
      Tg: "Lb",
    });
  });

  it("folds a target group that a listener rule of the load balancer forwards to", () => {
    expect(
      run({
        Lb: lb("Lb/Resource"),
        Rule: at("AWS::ElasticLoadBalancingV2::ListenerRule", "Lb/Listener/Rule/Resource", {
          Actions: [{ Type: "forward", TargetGroupArn: ref("Tg") }],
        }),
        Tg: tg("Tg/Resource"),
      }).absorbedBy,
    ).toEqual({ Lb: "Lb", Rule: "Lb", Tg: "Lb" });
  });

  it("keeps a target group that CodeDeploy swaps, that two load balancers forward to, or that no listener names", () => {
    const deploymentGroup = at("AWS::CodeDeploy::DeploymentGroup", "Deploy/Resource", {
      LoadBalancerInfo: {
        TargetGroupPairInfoList: [
          {
            TargetGroups: [
              { Name: { "Fn::GetAtt": ["Blue", "TargetGroupName"] } },
              { Name: { "Fn::GetAtt": ["Green", "TargetGroupName"] } },
            ],
          },
        ],
      },
    });
    expect(
      paths({
        Lb: lb("Lb/Resource"),
        Prod: listener("Lb/Prod/Resource", "Lb", "Blue"),
        Blue: tg("Blue/Resource"),
        Green: tg("Green/Resource"),
        Deploy: deploymentGroup,
      }),
    ).toEqual(["Blue", "Deploy", "Green", "Lb"]);
    expect(
      paths({
        A: lb("A/Resource"),
        B: lb("B/Resource"),
        OnA: listener("A/Listener/Resource", "A", "Tg"),
        OnB: listener("B/Listener/Resource", "B", "Tg"),
        Tg: tg("Tg/Resource"),
        Lone: tg("Lone/Resource"),
        Asg: at("AWS::AutoScaling::AutoScalingGroup", "Asg/Resource", {
          TargetGroupARNs: [ref("Lone")],
        }),
      }),
    ).toEqual(["A", "Asg", "B", "Lone", "Tg"]);
  });
});

describe("attach: owners in another stack or a traffic swap", () => {
  const exported = (id: string, attribute?: string): Json => ({
    Value: attribute === undefined ? ref(id) : { "Fn::GetAtt": [id, attribute] },
    Export: { Name: `A:${id}${attribute ?? ""}` },
  });
  const imported = (id: string, attribute?: string): Json => ({
    "Fn::ImportValue": `A:${id}${attribute ?? ""}`,
  });
  const elementsOf = (model: string) =>
    [...new Set([...model.matchAll(/cdkPath '([^']+)'/g)].map((match) => match[1] as string))].sort(
      (a, b) => a.localeCompare(b),
    );
  const lbStack = (more: Record<string, TestResource> = {}) => ({
    Lb: at("AWS::ElasticLoadBalancingV2::LoadBalancer", "Lb/Resource"),
    Listener: at("AWS::ElasticLoadBalancingV2::Listener", "Lb/Listener/Resource", {
      LoadBalancerArn: ref("Lb"),
      DefaultActions: [{ Type: "forward", TargetGroupArn: ref("Tg") }],
    }),
    Tg: at("AWS::ElasticLoadBalancingV2::TargetGroup", "Tg/Resource"),
    ...more,
  });

  it("keeps a target group that a listener in another stack also forwards to, and folds one that only a service there registers", () => {
    const draw = (b: Record<string, TestResource>) =>
      elementsOf(
        generate(
          multiStackAssembly({
            A: { resources: lbStack(), outputs: { TgArn: exported("Tg") } },
            B: { resources: b },
          }),
        ).model,
      );
    expect(
      draw({
        Other: at("AWS::ElasticLoadBalancingV2::LoadBalancer", "Other/Resource"),
        OtherListener: at("AWS::ElasticLoadBalancingV2::Listener", "Other/Listener/Resource", {
          LoadBalancerArn: ref("Other"),
          DefaultActions: [{ Type: "forward", TargetGroupArn: imported("Tg") }],
        }),
      }),
    ).toEqual(["A", "A/Lb", "A/Tg", "B", "B/Other"]);
    expect(
      draw({
        Service: at("AWS::ECS::Service", "Service/Resource", {
          LoadBalancers: [{ TargetGroupArn: imported("Tg"), ContainerPort: 80 }],
        }),
      }),
    ).toEqual(["A", "A/Lb", "B", "B/Service"]);
  });

  it("counts an import as a user only where it resolves to exactly one export, nearest Stage first", () => {
    const importer = {
      resources: {
        Other: at("AWS::ElasticLoadBalancingV2::LoadBalancer", "Other/Resource"),
        Listener: at("AWS::ElasticLoadBalancingV2::Listener", "Other/Listener/Resource", {
          LoadBalancerArn: ref("Other"),
          DefaultActions: [{ Type: "fixed-response" }],
        }),
        Rule: at("AWS::ElasticLoadBalancingV2::ListenerRule", "Other/Rule/Resource", {
          ListenerArn: ref("Listener"),
          Actions: [{ Type: "forward", TargetGroupArn: imported("Tg") }],
        }),
      },
    };
    const owner = { resources: lbStack(), outputs: { TgArn: exported("Tg") } };
    const twice = generate(multiStackAssembly({ A: owner, B: importer, C: owner }));
    expect(twice.warnings.join("\n")).toContain("is not in this stack");
    expect(elementsOf(twice.model)).toEqual(["A", "A/Lb", "B", "B/Other", "C", "C/Lb"]);
    const staged = generate(stagedAssembly({ P: { A: owner, B: importer }, "": { C: owner } }));
    // P, P/A and P/B are the deployment model's Stage and stacks.
    expect(elementsOf(staged.model)).toEqual([
      "A",
      "A/Lb",
      "A/Tg",
      "B",
      "B/Other",
      "C",
      "C/Lb",
      "P",
      "P/A",
      "P/B",
    ]);
  });

  it("keeps a target group that CodeDeploy in another stack swaps", () => {
    const { model } = generate(
      multiStackAssembly({
        A: { resources: lbStack(), outputs: { TgName: exported("Tg", "TargetGroupName") } },
        B: {
          resources: {
            Deploy: at("AWS::CodeDeploy::DeploymentGroup", "Deploy/Resource", {
              LoadBalancerInfo: {
                TargetGroupPairInfoList: [
                  { TargetGroups: [{ Name: imported("Tg", "TargetGroupName") }] },
                ],
              },
            }),
          },
        },
      }),
    );
    expect(elementsOf(model)).toEqual(["A", "A/Lb", "A/Tg", "B", "B/Deploy"]);
  });

  it("keeps a parameter group that a cluster in another stack also names", () => {
    const { model } = generate(
      multiStackAssembly({
        A: {
          resources: {
            Group: at("AWS::RDS::DBClusterParameterGroup", "Group/Resource"),
            Db: at("AWS::RDS::DBCluster", "Db/Resource", {
              DBClusterParameterGroupName: ref("Group"),
            }),
          },
          outputs: { Group: exported("Group") },
        },
        B: {
          resources: {
            Db: at("AWS::RDS::DBCluster", "Db/Resource", {
              DBClusterParameterGroupName: imported("Group"),
            }),
          },
        },
      }),
    );
    expect(elementsOf(model)).toEqual(["A", "A/Db", "A/Group", "B", "B/Db"]);
    const description = generate(
      multiStackAssembly({
        A: {
          resources: {
            Group: at("AWS::RDS::DBClusterParameterGroup", "Group/Resource"),
            Db: at("AWS::RDS::DBCluster", "Db/Resource", {
              DBClusterParameterGroupName: ref("Group"),
            }),
          },
          outputs: { Group: exported("Group") },
        },
        B: {
          resources: {
            Db: at("AWS::RDS::DBCluster", "Db/Resource", { Description: imported("Group") }),
          },
        },
      }),
    );
    expect(elementsOf(description.model)).toEqual(["A", "A/Db", "B", "B/Db"]);
  });

  it("keeps an IP set that a web ACL in another stack also names", () => {
    const acl = (value: Json) =>
      at("AWS::WAFv2::WebACL", "Acl", {
        Rules: [{ Statement: { IPSetReferenceStatement: { Arn: value } } }],
      });
    const draw = (value: Json) =>
      elementsOf(
        generate(
          multiStackAssembly({
            A: {
              resources: { Ips: at("AWS::WAFv2::IPSet", "Ips"), Acl: acl(arn("Ips")) },
              outputs: { Ips: exported("Ips", "Arn") },
            },
            B: { resources: { Acl: acl(value) } },
          }),
        ).model,
      );
    expect(draw(imported("Ips", "Arn"))).toEqual(["A", "A/Acl", "A/Ips", "B", "B/Acl"]);
    expect(draw("arn:aws:wafv2:us-east-1:123456789012:global/ipset/x/y")).toEqual([
      "A",
      "A/Acl",
      "B",
      "B/Acl",
    ]);
  });

  it("keeps both target groups of an ECS service's blue/green pair", () => {
    expect(
      paths(
        lbStack({
          Rule: at("AWS::ElasticLoadBalancingV2::ListenerRule", "Lb/Listener/Rule/Resource", {
            Actions: [
              {
                Type: "forward",
                ForwardConfig: {
                  TargetGroups: [{ TargetGroupArn: ref("Tg") }, { TargetGroupArn: ref("Green") }],
                },
              },
            ],
          }),
          Green: at("AWS::ElasticLoadBalancingV2::TargetGroup", "Green/Resource"),
          Solo: at("AWS::ElasticLoadBalancingV2::TargetGroup", "Solo/Resource"),
          SoloRule: at("AWS::ElasticLoadBalancingV2::ListenerRule", "Lb/Listener/Solo/Resource", {
            Actions: [{ Type: "forward", TargetGroupArn: ref("Solo") }],
          }),
          Sg: at("AWS::EC2::SecurityGroup", "Sg/Resource"),
          Service: at("AWS::ECS::Service", "Service/Resource", {
            NetworkConfiguration: { AwsvpcConfiguration: { SecurityGroups: [ref("Sg")] } },
            LoadBalancers: [
              {
                TargetGroupArn: ref("Tg"),
                AdvancedConfiguration: { AlternateTargetGroupArn: ref("Green") },
              },
              {
                TargetGroupArn: ref("Sg"),
                AdvancedConfiguration: { AlternateTargetGroupArn: ref("Sg") },
              },
            ],
          }),
        }),
      ),
    ).toEqual(["Green", "Lb", "Service", "Tg"]);
  });
});

describe("PART_RULES", () => {
  const cdkL1Source = (module: string) => {
    const root = dirname(fileURLToPath(import.meta.resolve("aws-cdk-lib/package.json")));
    return readFileSync(join(root, `aws-${module}/lib/${module}.generated.js`), "utf8");
  };
  const cdkL1TypesRequiring = (module: string, property: string) => {
    const lower = property.charAt(0).toLowerCase() + property.slice(1);
    const source = cdkL1Source(module);
    const validators = new Map(
      source
        .split("function ")
        .slice(1)
        .map((body) => [body.slice(0, body.indexOf("(")), body] as const),
    );
    // Required inside a configuration block, as FSx's `OntapConfiguration.VolumeId`, but not
    // inside a list item, as the knowledge bases a Bedrock agent uses.
    const requiresInBlock = (name: string, seen: ReadonlySet<string>): boolean => {
      const body = validators.get(name) ?? "";
      return (
        body.includes(`propertyValidator("${lower}",cdk().requiredValidator)`) ||
        [...body.matchAll(/propertyValidator\("\w+",(Cfn\w+PropertyValidator)\)/g)].some(
          ([, block]) =>
            !seen.has(block as string) &&
            requiresInBlock(block as string, new Set([...seen, block as string])),
        )
      );
    };
    return source
      .split('CFN_RESOURCE_TYPE_NAME="')
      .slice(1)
      .filter(
        (part) =>
          part.includes(`requireProperty(props,"${lower}"`) ||
          [...part.matchAll(/function (Cfn\w+PropsValidator)\(/g)].some(([, props]) =>
            requiresInBlock(props as string, new Set()),
          ),
      )
      .map((part) => part.slice(0, part.indexOf('"')));
  };

  it("lists as parts exactly the types of the parent's service whose parent id CloudFormation requires, less domain mappings", () => {
    for (const { parentId, parents, parts, domainMappings } of PART_RULES) {
      const modules = new Set(parents.map((type) => (type.split("::")[1] as string).toLowerCase()));
      const requiring = [...modules].flatMap((module) => cdkL1TypesRequiring(module, parentId));
      expect(parts.filter((type) => domainMappings.includes(type))).toEqual([]);
      const declared = [...modules].flatMap((module) =>
        cdkL1Source(module)
          .split('CFN_RESOURCE_TYPE_NAME="')
          .slice(1)
          .map((part) => part.slice(0, part.indexOf('"'))),
      );
      expect(domainMappings.filter((type) => !declared.includes(type))).toEqual([]);
      expect(parts.filter((type) => !requiring.includes(type))).toEqual([]);
      expect(
        requiring.filter((type) => !parts.includes(type) && !domainMappings.includes(type)),
      ).toEqual([]);
    }
  });
});
