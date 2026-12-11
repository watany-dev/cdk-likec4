import { describe, expect, it } from "vite-plus/test";
import { generate } from "../src/core/index.js";
import { inferNetwork } from "../src/core/infer-network.js";
import type { Json } from "../src/core/ir.js";
import { assembly, attachOnly, multiStackAssembly, nestedStackId } from "./helpers.js";
import type { TestResource } from "./helpers.js";

const groupId = (id: string): Json => ({ "Fn::GetAtt": [id, "GroupId"] });
const sg = (path: string, properties?: Record<string, Json>): TestResource => ({
  type: "AWS::EC2::SecurityGroup",
  path,
  ...(properties === undefined ? {} : { properties }),
});
const service = (path: string, group: string): TestResource => ({
  type: "AWS::ECS::Service",
  path,
  properties: {
    NetworkConfiguration: { AwsvpcConfiguration: { SecurityGroups: [groupId(group)] } },
  },
});
const cluster = (path: string, group: string): TestResource => ({
  type: "AWS::RDS::DBCluster",
  path,
  properties: { VpcSecurityGroupIds: [groupId(group)] },
});
const ingress = (path: string, properties: Record<string, Json>): TestResource => ({
  type: "AWS::EC2::SecurityGroupIngress",
  path,
  properties: { IpProtocol: "tcp", FromPort: 5432, ToPort: 5432, ...properties },
});

const app: Record<string, TestResource> = {
  AppSg: sg("App/Sg/Resource"),
  Service: service("App/Service/Resource", "AppSg"),
  DbSg: sg("Db/Sg/Resource"),
  Db: cluster("Db/Cluster/Resource", "DbSg"),
};

function infer(resources: Record<string, TestResource>) {
  const { template, after } = attachOnly(assembly(resources));
  return inferNetwork(template, after.absorbedBy);
}

const connect = (from: string, to: string, ...evidence: string[]) => ({
  from,
  to,
  kind: "connect",
  via: "security-group",
  confidence: "medium",
  evidence,
});

describe("security group inference", () => {
  it("connects the user of an ingress rule's source SG to the user of the SG it opens", () => {
    const { edges, warnings } = infer({
      ...app,
      DbSgFromApp: ingress("Db/Sg/from App", {
        GroupId: groupId("DbSg"),
        SourceSecurityGroupId: groupId("AppSg"),
      }),
    });
    expect(edges).toEqual([
      connect("App/Service", "Db/Cluster", "DbSgFromApp: AWS::EC2::SecurityGroupIngress"),
    ]);
    expect(warnings).toEqual([]);
  });

  it("connects the user of an egress rule's SG to the user of its destination SG", () => {
    const { edges } = infer({
      ...app,
      AppSgToDb: {
        type: "AWS::EC2::SecurityGroupEgress",
        path: "App/Sg/to Db",
        properties: { GroupId: groupId("AppSg"), DestinationSecurityGroupId: groupId("DbSg") },
      },
    });
    expect(edges).toEqual([
      connect("App/Service", "Db/Cluster", "AppSgToDb: AWS::EC2::SecurityGroupEgress"),
    ]);
  });

  it("reads SG sources and destinations written inline in the security group", () => {
    const { edges } = infer({
      ...app,
      DbSg: sg("Db/Sg/Resource", {
        SecurityGroupIngress: [
          { CidrIp: "10.0.0.0/16", IpProtocol: "tcp" },
          { SourceSecurityGroupId: groupId("AppSg"), IpProtocol: "tcp" },
        ],
      }),
      AppSg: sg("App/Sg/Resource", {
        SecurityGroupEgress: [{ DestinationSecurityGroupId: groupId("DbSg"), IpProtocol: "tcp" }],
      }),
    });
    expect(edges).toEqual([
      connect(
        "App/Service",
        "Db/Cluster",
        "AppSg: AWS::EC2::SecurityGroup",
        "DbSg: AWS::EC2::SecurityGroup",
      ),
    ]);
  });

  it("makes nothing from CIDR, prefix list, self or default VPC SG rules", () => {
    const { edges, warnings } = infer({
      ...app,
      Vpc: { type: "AWS::EC2::VPC", path: "Vpc/Resource" },
      Cidr: ingress("Db/Sg/cidr", { GroupId: groupId("DbSg"), CidrIp: "0.0.0.0/0" }),
      List: ingress("Db/Sg/list", { GroupId: groupId("DbSg"), SourcePrefixListId: "pl-1234" }),
      Self: ingress("Db/Sg/self", {
        GroupId: groupId("DbSg"),
        SourceSecurityGroupId: groupId("DbSg"),
      }),
      Default: ingress("Db/Sg/default", {
        GroupId: groupId("DbSg"),
        SourceSecurityGroupId: { "Fn::GetAtt": ["Vpc", "DefaultSecurityGroup"] },
      }),
    });
    expect(edges).toEqual([]);
    expect(warnings).toEqual([]);
  });

  it("ends the relation at a shared SG's own element instead of picking one of its users", () => {
    const { edges } = infer({
      ...app,
      Worker: service("Worker/Service/Resource", "AppSg"),
      DbSgFromApp: ingress("Db/Sg/from App", {
        GroupId: groupId("DbSg"),
        SourceSecurityGroupId: groupId("AppSg"),
      }),
    });
    expect(edges).toEqual([
      connect("App/Sg", "Db/Cluster", "DbSgFromApp: AWS::EC2::SecurityGroupIngress"),
    ]);
  });

  it("ends the relation at the element whose construct holds an SG that another element reuses", () => {
    const { edges } = infer({
      AppSg: sg("App/Service/Sg/Resource"),
      Service: service("App/Service/Resource", "AppSg"),
      Worker: service("Worker/Service/Resource", "AppSg"),
      DbSg: app.DbSg as TestResource,
      Db: app.Db as TestResource,
      DbSgFromApp: ingress("Db/Sg/from App", {
        GroupId: groupId("DbSg"),
        SourceSecurityGroupId: groupId("AppSg"),
      }),
    });
    expect(edges).toEqual([
      connect("App/Service", "Db/Cluster", "DbSgFromApp: AWS::EC2::SecurityGroupIngress"),
    ]);
  });

  it("warns, without the value, about an SG id that is not in this stack", () => {
    const { edges, warnings } = infer({
      ...app,
      Outside: ingress("Db/Sg/outside", {
        GroupId: groupId("DbSg"),
        SourceSecurityGroupId: "sg-0123456789abcdef0",
      }),
    });
    expect(edges).toEqual([]);
    expect(warnings).toEqual([
      "Security group rule Outside (AWS::EC2::SecurityGroupIngress): SourceSecurityGroupId is not in this stack; no relation inferred.",
    ]);
  });

  it("follows an SG imported from another stack to the element that uses it there", () => {
    const { model, warnings } = generate(
      multiStackAssembly({
        Data: {
          resources: { DbSg: app.DbSg as TestResource, Db: app.Db as TestResource },
          outputs: { DbSgId: { Value: groupId("DbSg"), Export: { Name: "Data:DbSg" } } },
        },
        Web: {
          resources: {
            AppSg: app.AppSg as TestResource,
            Service: app.Service as TestResource,
            DbFromApp: ingress("App/Sg/to Db", {
              GroupId: { "Fn::ImportValue": "Data:DbSg" },
              SourceSecurityGroupId: groupId("AppSg"),
            }),
          },
        },
      }),
    );
    expect(model).toContain("  web.appService -[connect]-> data.dbCluster {");
    expect(warnings).toEqual([]);
  });

  it("follows SGs into and out of a nested stack through its parameters and outputs", () => {
    const { model, warnings } = generate(
      multiStackAssembly({
        Api: {
          resources: {
            AppSg: app.AppSg as TestResource,
            Service: app.Service as TestResource,
            AppFromWorker: ingress("App/Sg/from Worker", {
              GroupId: groupId("AppSg"),
              SourceSecurityGroupId: {
                "Fn::GetAtt": [nestedStackId("Data"), "Outputs.WorkerSgId"],
              },
            }),
          },
          nested: {
            Data: {
              parameters: { AppSgId: groupId("AppSg") },
              outputs: { WorkerSgId: { Value: groupId("WorkerSg") } },
              resources: {
                DbSg: app.DbSg as TestResource,
                Db: app.Db as TestResource,
                WorkerSg: sg("WorkerSg/Resource"),
                DbFromApp: ingress("Db/Sg/from App", {
                  GroupId: groupId("DbSg"),
                  SourceSecurityGroupId: { Ref: "AppSgId" },
                }),
              },
            },
          },
        },
      }),
    );
    expect(model).toContain("    appService -[connect]-> dataDbCluster {");
    expect(model).toContain("    dataWorkerSg -[connect]-> appService {");
    expect(warnings).toEqual([]);
  });

  it("draws nothing from a non-SG value that reaches the rule from another template", () => {
    const defaultSg: Json = { "Fn::GetAtt": ["Vpc", "DefaultSecurityGroup"] };
    const vpc: TestResource = { type: "AWS::EC2::VPC", path: "Vpc/Resource" };
    const db = { DbSg: app.DbSg as TestResource, Db: app.Db as TestResource };
    const imported = generate(
      multiStackAssembly({
        Net: {
          resources: { Vpc: vpc },
          outputs: { DefSg: { Value: defaultSg, Export: { Name: "Net:DefSg" } } },
        },
        App: {
          resources: {
            ...db,
            FromDefault: ingress("Db/Sg/from default", {
              GroupId: groupId("DbSg"),
              SourceSecurityGroupId: { "Fn::ImportValue": "Net:DefSg" },
            }),
          },
        },
      }),
    );
    const nested = generate(
      multiStackAssembly({
        Api: {
          resources: {
            Vpc: vpc,
            ...db,
            FromDefault: ingress("Db/Sg/from default", {
              GroupId: groupId("DbSg"),
              SourceSecurityGroupId: {
                "Fn::GetAtt": [nestedStackId("Net"), "Outputs.DefSg"],
              },
            }),
          },
          nested: {
            Net: {
              resources: { Bucket: { type: "AWS::S3::Bucket", path: "Bucket/Resource" } },
              outputs: { DefSg: { Value: { Ref: "Bucket" } } },
            },
            Data: {
              parameters: { DefSgId: defaultSg },
              resources: {
                ...db,
                FromDefault: ingress("Db/Sg/from default", {
                  GroupId: groupId("DbSg"),
                  SourceSecurityGroupId: { Ref: "DefSgId" },
                }),
              },
            },
          },
        },
      }),
    );
    expect(imported.model).not.toContain("-[connect]->");
    expect(nested.model).not.toContain("-[connect]->");
    for (const { warnings } of [imported, nested])
      expect(warnings.join("\n")).toContain(
        "Security group rule FromDefault (AWS::EC2::SecurityGroupIngress): SourceSecurityGroupId is not in this stack",
      );
  });

  it("keeps the evidence of both halves of an egress/ingress pair split across templates", () => {
    const { model } = generate(
      multiStackAssembly({
        Api: {
          resources: {
            AppSg: sg("App/Sg/Resource", {
              SecurityGroupEgress: [
                {
                  DestinationSecurityGroupId: {
                    "Fn::GetAtt": [nestedStackId("Data"), "Outputs.DbSgId"],
                  },
                  IpProtocol: "tcp",
                },
              ],
            }),
            Service: app.Service as TestResource,
          },
          nested: {
            Data: {
              parameters: { AppSgId: groupId("AppSg") },
              outputs: { DbSgId: { Value: groupId("DbSg") } },
              resources: {
                DbSg: app.DbSg as TestResource,
                Db: app.Db as TestResource,
                DbFromApp: ingress("Db/Sg/from App", {
                  GroupId: groupId("DbSg"),
                  SourceSecurityGroupId: { Ref: "AppSgId" },
                }),
              },
            },
          },
        },
      }),
    );
    expect(model).toContain("        evidence 'AppSg: AWS::EC2::SecurityGroup'\n");
    expect(model).toContain("        evidence 'DbFromApp: AWS::EC2::SecurityGroupIngress'\n");
  });

  it("keeps a stronger relation in the same direction instead of the SG one", () => {
    const { model } = generate(
      assembly({
        ...app,
        DbSgFromApp: ingress("Db/Sg/from App", {
          GroupId: groupId("DbSg"),
          SourceSecurityGroupId: groupId("AppSg"),
        }),
        Service: {
          type: "AWS::ECS::Service",
          path: "App/Service/Resource",
          properties: {
            TaskDefinition: { Ref: "Task" },
            NetworkConfiguration: { AwsvpcConfiguration: { SecurityGroups: [groupId("AppSg")] } },
          },
        },
        Role: { type: "AWS::IAM::Role", path: "App/Role/Resource" },
        Task: {
          type: "AWS::ECS::TaskDefinition",
          path: "App/Task/Resource",
          properties: { TaskRoleArn: { "Fn::GetAtt": ["Role", "Arn"] } },
        },
        Policy: {
          type: "AWS::IAM::Policy",
          path: "App/Role/Policy/Resource",
          properties: {
            Roles: [{ Ref: "Role" }],
            PolicyDocument: {
              Statement: [
                { Effect: "Allow", Action: "rds-data:ExecuteStatement", Resource: { Ref: "Db" } },
              ],
            },
          },
        },
      }),
    );
    expect(model).toContain("-[uses]-> dbCluster");
    expect(model).not.toContain("-[connect]->");
  });
});
