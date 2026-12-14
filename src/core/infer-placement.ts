import type { CfnResource, Template } from "./assembly.js";
import { dig } from "./infer-ends.js";
import { referencedIds } from "./infer-iam.js";
import type { ConstructPath, Json } from "./ir.js";

/**
 * How a subnet reaches the internet, from the routes of its route table: `public` through an
 * internet gateway, `private` through anything else (a NAT gateway, a transit gateway), `isolated`
 * with no default route.
 */
export type Tier = "public" | "private" | "isolated";

export const TIERS: readonly Tier[] = ["public", "private", "isolated"];

/**
 * Properties that place a resource in subnets. A reference to a subnet anywhere else (an SSM
 * parameter's value, an output, an environment variable) only passes the subnet's id along.
 */
export const SUBNETS: Readonly<Record<string, readonly string[]>> = {
  "AWS::AutoScaling::AutoScalingGroup": ["VPCZoneIdentifier"],
  "AWS::Batch::ComputeEnvironment": ["ComputeResources.Subnets"],
  "AWS::CodeBuild::Project": ["VpcConfig.Subnets"],
  "AWS::DocDB::DBSubnetGroup": ["SubnetIds"],
  "AWS::EC2::Instance": ["SubnetId", "NetworkInterfaces.SubnetId"],
  "AWS::EC2::NatGateway": ["SubnetId"],
  "AWS::EC2::NetworkInterface": ["SubnetId"],
  "AWS::EC2::VPCEndpoint": ["SubnetIds"],
  "AWS::ECS::Service": ["NetworkConfiguration.AwsvpcConfiguration.Subnets"],
  "AWS::EFS::MountTarget": ["SubnetId"],
  "AWS::EKS::Cluster": ["ResourcesVpcConfig.SubnetIds"],
  "AWS::EKS::Nodegroup": ["Subnets"],
  "AWS::ElastiCache::SubnetGroup": ["SubnetIds"],
  "AWS::ElasticLoadBalancingV2::LoadBalancer": ["Subnets", "SubnetMappings.SubnetId"],
  "AWS::FSx::FileSystem": ["SubnetIds"],
  "AWS::Lambda::Function": ["VpcConfig.SubnetIds"],
  "AWS::MSK::Cluster": ["BrokerNodeGroupInfo.ClientSubnets"],
  "AWS::Neptune::DBSubnetGroup": ["SubnetIds"],
  "AWS::OpenSearchService::Domain": ["VPCOptions.SubnetIds"],
  "AWS::RDS::DBSubnetGroup": ["SubnetIds"],
  "AWS::Redshift::ClusterSubnetGroup": ["SubnetIds"],
  "AWS::Route53Resolver::ResolverEndpoint": ["IpAddresses.SubnetId"],
};

/** Properties that place a resource in a VPC without naming subnets. */
export const VPCS: Readonly<Record<string, readonly string[]>> = {
  "AWS::EC2::SecurityGroup": ["VpcId"],
  "AWS::EC2::VPCEndpoint": ["VpcId"],
  "AWS::ElasticLoadBalancingV2::TargetGroup": ["VpcId"],
};

const valuesAt = (resource: CfnResource, paths: readonly string[]): Json[] =>
  paths.flatMap((path) => dig(resource.properties, path.split(".")));

/**
 * One resource's place: the elements that hold the VPCs and the subnets that its placing properties
 * name. `vpcs` is undefined when one of those references names no element (a literal subnet id, an
 * import that does not resolve), so the VPC is not known for certain. `subnets` is undefined for
 * the resource of the VPC itself: its element, with NAT gateways in public subnets, spans the VPC.
 */
export interface Placed {
  readonly element: ConstructPath;
  readonly vpcs: readonly ConstructPath[] | undefined;
  readonly subnets: readonly ConstructPath[] | undefined;
}

/**
 * Where the resources of one template are, by the element that holds each. Each map resolves a
 * reference only to a resource of its kind: `elements` to the element that holds any resource,
 * `subnets` to a subnet itself, `subnetVpcs` to the element that holds a subnet, `vpcs` to the
 * element that holds a VPC. Resources with no placing property are left out.
 */
export function inferPlacement(
  template: Template,
  elements: ReadonlyMap<string, ConstructPath>,
  subnets: ReadonlyMap<string, ConstructPath>,
  subnetVpcs: ReadonlyMap<string, ConstructPath>,
  vpcs: ReadonlyMap<string, ConstructPath>,
): Placed[] {
  return template.resources.flatMap((resource): Placed[] => {
    const element = elements.get(resource.logicalId);
    if (element === undefined) return [];
    if (resource.type === "AWS::EC2::VPC")
      return [{ element, vpcs: [element], subnets: undefined }];
    const subnetValues = valuesAt(resource, SUBNETS[resource.type] ?? []);
    const vpcValues = valuesAt(resource, VPCS[resource.type] ?? []);
    if (subnetValues.length + vpcValues.length === 0) return [];
    // A literal id, of a subnet or VPC that no stack makes, names a VPC outside the assembly.
    const vpcsOf = (value: Json, by: ReadonlyMap<string, ConstructPath>) => {
      const ids = referencedIds(value);
      return ids.length === 0 ? [undefined] : ids.map((id) => by.get(id));
    };
    const named = [
      ...subnetValues.flatMap((value) => vpcsOf(value, subnetVpcs)),
      ...vpcValues.flatMap((value) => vpcsOf(value, vpcs)),
    ];
    const subnetIds = referencedIds(subnetValues);
    return [
      {
        element,
        vpcs: named.includes(undefined) ? undefined : (named as ConstructPath[]),
        subnets: subnetIds.flatMap((id) => [subnets.get(id) ?? []].flat()),
      },
    ];
  });
}

const DEFAULT_ROUTES = new Set(["0.0.0.0/0", "::/0"]);

/** The tier of each subnet of one template, by full construct path. */
export function subnetTiers(
  template: Template,
  paths: ReadonlyMap<string, ConstructPath>,
): Map<ConstructPath, Tier> {
  const typeOf = new Map(template.resources.map(({ logicalId, type }) => [logicalId, type]));
  const named = (value: Json | undefined) => referencedIds(value)[0] ?? "";
  const tableTiers = new Map<string, Tier>();
  for (const { type, properties } of template.resources) {
    const destination = properties.DestinationCidrBlock ?? properties.DestinationIpv6CidrBlock;
    if (type !== "AWS::EC2::Route" || !DEFAULT_ROUTES.has(destination as string)) continue;
    const table = named(properties.RouteTableId);
    const viaInternet = typeOf.get(named(properties.GatewayId)) === "AWS::EC2::InternetGateway";
    // A table with routes to both an internet gateway and anything else is public.
    if (viaInternet || !tableTiers.has(table))
      tableTiers.set(table, viaInternet ? "public" : "private");
  }
  const tiers = new Map<ConstructPath, Tier>();
  for (const { logicalId, type } of template.resources)
    if (type === "AWS::EC2::Subnet") tiers.set(paths.get(logicalId) as ConstructPath, "isolated");
  for (const { type, properties } of template.resources) {
    const subnet = named(properties.SubnetId);
    if (
      type !== "AWS::EC2::SubnetRouteTableAssociation" ||
      typeOf.get(subnet) !== "AWS::EC2::Subnet"
    )
      continue;
    const tier = tableTiers.get(named(properties.RouteTableId));
    if (tier !== undefined) tiers.set(paths.get(subnet) as ConstructPath, tier);
  }
  return tiers;
}
