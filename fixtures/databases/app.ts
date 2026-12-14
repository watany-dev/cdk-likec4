import { Stack } from "aws-cdk-lib";
import type { App } from "aws-cdk-lib";
import { ClusterParameterGroup, DatabaseCluster } from "aws-cdk-lib/aws-docdb";
import { InstanceClass, InstanceSize, InstanceType, SubnetType, Vpc } from "aws-cdk-lib/aws-ec2";
import type { IVpc } from "aws-cdk-lib/aws-ec2";
import {
  CfnDBCluster,
  CfnDBClusterParameterGroup,
  CfnDBInstance,
  CfnDBParameterGroup,
  CfnDBSubnetGroup,
} from "aws-cdk-lib/aws-neptune";
import {
  DatabaseInstance,
  DatabaseInstanceEngine,
  MysqlEngineVersion,
  OptionGroup,
} from "aws-cdk-lib/aws-rds";
import { Construct } from "constructs";

const vpcSubnets = { subnetType: SubnetType.PRIVATE_ISOLATED };

/**
 * Neptune has no L2 in aws-cdk-lib. The L1 below writes what `@aws-cdk/aws-neptune-alpha`'s
 * `DatabaseCluster` writes: the cluster and its instances name the parameter groups by `Ref`.
 */
function graph(
  scope: Construct,
  id: string,
  vpc: IVpc,
  groups: { readonly cluster?: CfnDBClusterParameterGroup; readonly instance: CfnDBParameterGroup },
): void {
  const at = new Construct(scope, id);
  const subnets = new CfnDBSubnetGroup(at, "Subnets", {
    dbSubnetGroupDescription: `Subnets for ${id}`,
    subnetIds: vpc.isolatedSubnets.map((subnet) => subnet.subnetId),
  });
  const cluster = new CfnDBCluster(at, "Resource", {
    dbSubnetGroupName: subnets.ref,
    engineVersion: "1.3.0.0",
    storageEncrypted: true,
    ...(groups.cluster === undefined ? {} : { dbClusterParameterGroupName: groups.cluster.ref }),
  });
  new CfnDBInstance(at, "Instance1", {
    dbClusterIdentifier: cluster.ref,
    dbInstanceClass: "db.r5.large",
    dbParameterGroupName: groups.instance.ref,
  });
}

export function defineApp(app: App): void {
  const stack = new Stack(app, "Databases");
  // aws-cdk-lib's Vpc class is not assignable to IVpc under exactOptionalPropertyTypes.
  const vpc = new Vpc(stack, "Vpc", {
    maxAzs: 2,
    natGateways: 0,
    subnetConfiguration: [{ name: "Isolated", subnetType: SubnetType.PRIVATE_ISOLATED }],
  }) as unknown as IVpc;

  const cluster = new CfnDBClusterParameterGroup(stack, "GraphClusterParams", {
    family: "neptune1.3",
    description: "Cluster parameter group for the graph cluster",
    parameters: { neptune_enable_audit_log: "1" },
  });
  const instance = new CfnDBParameterGroup(stack, "GraphInstanceParams", {
    family: "neptune1.3",
    description: "Instance parameter group for both graph clusters",
    parameters: { neptune_query_timeout: "120000" },
  });
  graph(stack, "Graph", vpc, { cluster, instance });
  graph(stack, "GraphReplica", vpc, { instance });

  new DatabaseCluster(stack, "Documents", {
    masterUser: { username: "docdbadmin" },
    engineVersion: "5.0.0",
    instanceType: InstanceType.of(InstanceClass.R5, InstanceSize.LARGE),
    vpc,
    vpcSubnets,
    parameterGroup: new ClusterParameterGroup(stack, "DocumentParams", {
      family: "docdb5.0",
      parameters: { audit_logs: "enabled" },
    }),
  });

  const engine = DatabaseInstanceEngine.mysql({ version: MysqlEngineVersion.VER_8_0 });
  new DatabaseInstance(stack, "Orders", {
    engine,
    vpc,
    vpcSubnets,
    instanceType: InstanceType.of(InstanceClass.T3, InstanceSize.MICRO),
    storageEncrypted: true,
    optionGroup: new OptionGroup(stack, "AuditOptions", {
      engine,
      configurations: [{ name: "MARIADB_AUDIT_PLUGIN" }],
    }),
  });
}
