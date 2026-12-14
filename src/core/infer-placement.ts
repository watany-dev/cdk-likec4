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
const SUBNETS: Readonly<Record<string, readonly string[]>> = {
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
const VPCS: Readonly<Record<string, readonly string[]>> = {
  "AWS::EC2::SecurityGroup": ["VpcId"],
  "AWS::EC2::VPCEndpoint": ["VpcId"],
  "AWS::ElasticLoadBalancingV2::TargetGroup": ["VpcId"],
};

const valuesAt = (resource: CfnResource, paths: readonly string[]): Json[] =>
  paths.flatMap((path) => dig(resource.properties, path.split(".")));

/** One element's place: the elements that hold its VPCs, and the subnets it is in. */
export interface Placed {
  readonly element: ConstructPath;
  readonly vpcs: readonly ConstructPath[];
  readonly subnets: readonly ConstructPath[];
}

/**
 * Where the resources of one template are, by element. `elements` resolves a reference to the
 * element that holds it (a subnet's is its VPC's element), `subnets` to the subnet itself.
 */
export function inferPlacement(
  template: Template,
  elements: ReadonlyMap<string, ConstructPath>,
  subnets: ReadonlyMap<string, ConstructPath>,
  hidden: ReadonlySet<string>,
): Placed[] {
  const placed = new Map<
    ConstructPath,
    { vpcs: Set<ConstructPath>; subnets: Set<ConstructPath>; holdsVpc: boolean }
  >();
  for (const resource of template.resources) {
    const element = elements.get(resource.logicalId);
    if (element === undefined || hidden.has(resource.logicalId)) continue;
    const holdsVpc = resource.type === "AWS::EC2::VPC";
    const subnetIds = referencedIds(valuesAt(resource, SUBNETS[resource.type] ?? []));
    const vpcIds = referencedIds(valuesAt(resource, VPCS[resource.type] ?? []));
    const vpcs = [...subnetIds, ...vpcIds].flatMap((id) => {
      const vpc = elements.get(id);
      return vpc === undefined ? [] : [vpc];
    });
    if (holdsVpc) vpcs.push(element);
    if (vpcs.length === 0) continue;
    const place = placed.get(element) ?? { vpcs: new Set(), subnets: new Set(), holdsVpc };
    if (holdsVpc) place.holdsVpc = true;
    for (const vpc of vpcs) place.vpcs.add(vpc);
    for (const id of subnetIds) {
      const subnet = subnets.get(id);
      if (subnet !== undefined) place.subnets.add(subnet);
    }
    placed.set(element, place);
  }
  return [...placed].map(([element, place]) => ({
    element,
    vpcs: [...place.vpcs].sort(),
    // The VPC's own element, with its NAT gateways in public subnets, spans the VPC.
    subnets: place.holdsVpc ? [] : [...place.subnets].sort(),
  }));
}

const DEFAULT_ROUTES = new Set(["0.0.0.0/0", "::/0"]);

/** The tier of each subnet of one template, by full construct path. */
export function subnetTiers(
  template: Template,
  paths: ReadonlyMap<string, ConstructPath>,
): Map<ConstructPath, Tier> {
  const typeOf = new Map(template.resources.map(({ logicalId, type }) => [logicalId, type]));
  const only = (value: Json | undefined) => {
    const ids = referencedIds(value);
    return ids.length === 1 ? ids[0] : undefined;
  };
  const tableTier = new Map<string, Tier>();
  for (const { type, properties } of template.resources) {
    if (type !== "AWS::EC2::Route") continue;
    const destination = properties.DestinationCidrBlock ?? properties.DestinationIpv6CidrBlock;
    const table = only(properties.RouteTableId);
    if (typeof destination !== "string" || !DEFAULT_ROUTES.has(destination) || table === undefined)
      continue;
    const gateway = only(properties.GatewayId);
    const tier: Tier =
      gateway !== undefined && typeOf.get(gateway) === "AWS::EC2::InternetGateway"
        ? "public"
        : "private";
    // A table with routes to both an internet gateway and anything else is public.
    if (tableTier.get(table) !== "public") tableTier.set(table, tier);
  }
  const tiers = new Map<ConstructPath, Tier>();
  for (const { logicalId, type } of template.resources)
    if (type === "AWS::EC2::Subnet") {
      const path = paths.get(logicalId);
      if (path !== undefined) tiers.set(path, "isolated");
    }
  for (const { type, properties } of template.resources) {
    if (type !== "AWS::EC2::SubnetRouteTableAssociation") continue;
    const subnet = only(properties.SubnetId);
    const table = only(properties.RouteTableId);
    const path = subnet === undefined ? undefined : paths.get(subnet);
    if (path === undefined || table === undefined || !tiers.has(path)) continue;
    tiers.set(path, tableTier.get(table) ?? "isolated");
  }
  return tiers;
}
