import type { CfnResource, Template } from "./assembly.js";
import type { Target } from "./cross-stack.js";
import { dig } from "./infer-ends.js";
import { referencedIds } from "./cfn-values.js";
import type { ConstructPath, Json } from "./ir.js";

/**
 * How a subnet reaches the internet, by the default route of its route table: `public` through an
 * internet gateway, `private` through anything else (a NAT gateway, a transit gateway), `isolated`
 * with no default route.
 */
export type Tier = "public" | "private" | "isolated";

/** In the order that a VPC's frame draws them. */
export const TIERS: readonly Tier[] = ["public", "private", "isolated"];

/** Where a module's view draws an element: in a VPC's frame, and there in one tier's frame or none. */
export interface VpcPlace {
  /** Construct path in the logical model of the element that holds the VPC. */
  readonly vpc: ConstructPath;
  /** None for the VPC itself, for subnets of several tiers, and for a `VpcId` alone. */
  readonly tier: Tier | undefined;
}

/**
 * Properties that place a resource in the subnets they name. A reference to a subnet anywhere else
 * (an SSM parameter's value, an output, an environment variable) only passes the subnet's id along.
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

/** Properties that place a resource in the VPC they name, in none of its subnets. */
export const VPCS: Readonly<Record<string, readonly string[]>> = {
  "AWS::EC2::SecurityGroup": ["VpcId"],
  "AWS::EC2::VPCEndpoint": ["VpcId"],
  "AWS::ElasticLoadBalancingV2::TargetGroup": ["VpcId"],
};

/** Resolves a reference to a subnet or a VPC to that resource, not to the element that holds it. */
export const toNetwork: Target = (node) =>
  node.cfnType === "AWS::EC2::Subnet" || node.cfnType === "AWS::EC2::VPC" ? node.id : undefined;

/** One template, with its references resolved twice. */
export interface PlacedTemplate {
  readonly template: Template;
  /** Reference → full construct path of the element that holds the resource it names. */
  readonly elements: ReadonlyMap<string, ConstructPath>;
  /** Reference → full construct path of the subnet or VPC that it names, by `toNetwork`. */
  readonly network: ReadonlyMap<string, ConstructPath>;
}

/** A place in a VPC: the logical construct path of the VPC's element, and the tiers it spans. */
export interface Spot {
  readonly vpc: ConstructPath;
  readonly tiers: ReadonlySet<Tier>;
}

const DEFAULT_ROUTES: ReadonlySet<string> = new Set(["0.0.0.0/0", "::/0"]);

/** The tier of each subnet of one template, by logical id. */
export function subnetTiers(template: Template): Map<string, Tier> {
  const gateways = new Set(
    template.resources
      .filter(({ type }) => type === "AWS::EC2::InternetGateway")
      .map(({ logicalId }) => logicalId),
  );
  const tables = new Map<string, Tier>();
  for (const { type, properties } of template.resources) {
    const destination = properties.DestinationCidrBlock ?? properties.DestinationIpv6CidrBlock;
    if (type !== "AWS::EC2::Route" || !DEFAULT_ROUTES.has(destination as string)) continue;
    const viaInternet = referencedIds(properties.GatewayId).some((id) => gateways.has(id));
    // A table with routes to both an internet gateway and anything else is public.
    for (const table of referencedIds(properties.RouteTableId))
      if (viaInternet || !tables.has(table)) tables.set(table, viaInternet ? "public" : "private");
  }
  const tiers = new Map<string, Tier>(
    template.resources.flatMap(({ logicalId, type }) =>
      type === "AWS::EC2::Subnet" ? [[logicalId, "isolated"] as const] : [],
    ),
  );
  for (const { type, properties } of template.resources)
    if (type === "AWS::EC2::SubnetRouteTableAssociation")
      for (const subnet of referencedIds(properties.SubnetId))
        for (const table of referencedIds(properties.RouteTableId)) {
          const tier = tables.get(table);
          if (tiers.has(subnet) && tier !== undefined) tiers.set(subnet, tier);
        }
  return tiers;
}

/** What `refs` resolves each reference to, looked up in `table`. */
const through = <T>(
  refs: ReadonlyMap<string, ConstructPath>,
  table: ReadonlyMap<ConstructPath, T>,
) => new Map([...refs].map(([ref, path]) => [ref, table.get(path)]));

/**
 * Every VPC and subnet of the assembly, by the full construct path of its resource. A VPC spans all
 * its tiers; a subnet is in the VPC that its `VpcId` names, in its own tier. A subnet whose `VpcId`
 * names no VPC of the assembly is left out.
 */
export function networkTable(
  templates: readonly PlacedTemplate[],
  logical: (path: ConstructPath) => ConstructPath,
): Map<ConstructPath, Spot> {
  const vpcs = new Map<ConstructPath, Spot>(
    templates.flatMap(({ template, elements, network }) =>
      template.resources
        .filter(({ type }) => type === "AWS::EC2::VPC")
        .map(({ logicalId }) => [
          network.get(logicalId) as ConstructPath,
          { vpc: logical(elements.get(logicalId) as ConstructPath), tiers: new Set(TIERS) },
        ]),
    ),
  );
  const table = new Map(vpcs);
  for (const { template, network } of templates) {
    const tiers = subnetTiers(template);
    const vpcOf = through(network, vpcs);
    for (const { logicalId, properties } of template.resources) {
      const tier = tiers.get(logicalId);
      const [spot] = referencedIds(properties.VpcId).map((id) => vpcOf.get(id));
      if (tier !== undefined && spot !== undefined)
        table.set(network.get(logicalId) as ConstructPath, {
          vpc: spot.vpc,
          tiers: new Set([tier]),
        });
    }
  }
  return table;
}

/** What an element's placing references tell together: one spot, or not one VPC for certain. */
type Reach = Spot | "unknown";

const isSpot = (reach: Reach): reach is Spot => reach !== "unknown";

function join(a: Reach, b: Reach): Reach {
  return isSpot(a) && isSpot(b) && a.vpc === b.vpc
    ? { vpc: a.vpc, tiers: new Set([...a.tiers, ...b.tiers]) }
    : "unknown";
}

const valuesAt = (resource: CfnResource, table: Readonly<Record<string, readonly string[]>>) =>
  table[resource.type]?.flatMap((path) => dig(resource.properties, path.split("."))) ?? [];

/** Where one resource is by its placing references: a reach for each subnet or VPC it names. */
function reaches(resource: CfnResource, spots: ReadonlyMap<string, Spot | undefined>): Reach[] {
  // The VPC itself is where its own entry is, across every tier.
  if (resource.type === "AWS::EC2::VPC") return [spots.get(resource.logicalId) as Spot];
  const named = (values: readonly Json[], keep: (spot: Spot) => Spot) =>
    values.flatMap((value): Reach[] => {
      const ids = referencedIds(value);
      // A literal id, of a subnet or VPC that no stack makes, names a VPC outside the assembly.
      if (ids.length === 0) return ["unknown"];
      return ids.map((id) => {
        const spot = spots.get(id);
        return spot === undefined ? "unknown" : keep(spot);
      });
    });
  return [
    ...named(valuesAt(resource, SUBNETS), (spot) => spot),
    // A `VpcId` tells the VPC and no tier, also as `Fn::GetAtt` of a subnet's `VpcId`.
    ...named(valuesAt(resource, VPCS), ({ vpc }) => ({ vpc, tiers: new Set() })),
  ];
}

/**
 * Where a module's view draws each element, by its construct path in the logical model. An element
 * is in a VPC when the placing references of all the resources it holds, in every Stage, name
 * subnets and VPCs of that one VPC, and in a tier when they all name subnets of that tier. Elements
 * with no placing reference, or with one that names nothing of the assembly, are left out.
 */
export function placeInVpcs(
  templates: readonly PlacedTemplate[],
  logical: (path: ConstructPath) => ConstructPath,
): Map<ConstructPath, VpcPlace> {
  const table = networkTable(templates, logical);
  const claims = templates.flatMap(({ template, elements, network }) => {
    const spots = through(network, table);
    return template.resources.flatMap((resource) =>
      reaches(resource, spots).map(
        (reach) => [logical(elements.get(resource.logicalId) as ConstructPath), reach] as const,
      ),
    );
  });
  const reached = new Map<ConstructPath, Reach>();
  for (const [element, reach] of claims)
    reached.set(element, join(reached.get(element) ?? reach, reach));
  return new Map(
    [...reached].flatMap(([element, reach]) =>
      isSpot(reach)
        ? [
            [
              element,
              { vpc: reach.vpc, tier: reach.tiers.size === 1 ? [...reach.tiers][0] : undefined },
            ],
          ]
        : [],
    ),
  );
}
