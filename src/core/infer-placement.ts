import type { CfnResource, Template } from "./assembly.js";
import { dig, referencedIds } from "./cfn-values.js";
import type { ConstructPath, Json } from "./ir.js";
import { must } from "./must.js";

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

/** One template, with its references resolved twice. */
export interface PlacedTemplate {
  readonly template: Template;
  /** Reference → full construct path of the element that holds the resource it names. */
  readonly elements: ReadonlyMap<string, ConstructPath>;
  /** Reference → full construct path of the resource it names. */
  readonly resources: ReadonlyMap<string, ConstructPath>;
}

/** A place in a VPC: the logical construct path of the VPC's element, and the tiers it spans. */
export interface Spot {
  readonly vpc: ConstructPath;
  readonly tiers: ReadonlySet<Tier>;
}

const DEFAULT_ROUTES: ReadonlySet<Json | undefined> = new Set(["0.0.0.0/0", "::/0"]);

/** The tier of each subnet, by the construct path of its resource, whatever template routes it. */
export function subnetTiers(
  templates: readonly Pick<PlacedTemplate, "template" | "resources">[],
): Map<ConstructPath, Tier> {
  const ofType = (type: string) =>
    templates.flatMap(({ template, resources }) =>
      template.resources
        .filter((resource) => resource.type === type)
        .map(({ logicalId, properties }) => ({
          path: must(resources.get(logicalId)),
          properties,
          named: (property: string) =>
            referencedIds(properties[property]).flatMap((id) => resources.get(id) ?? []),
        })),
    );
  const gateways = new Set(ofType("AWS::EC2::InternetGateway").map(({ path }) => path));
  const tables = new Map<ConstructPath, Tier>();
  for (const { properties, named } of ofType("AWS::EC2::Route")) {
    const destination = properties.DestinationCidrBlock ?? properties.DestinationIpv6CidrBlock;
    if (!DEFAULT_ROUTES.has(destination)) continue;
    const viaInternet = named("GatewayId").some((path) => gateways.has(path));
    // A table with routes to both an internet gateway and anything else is public.
    for (const table of named("RouteTableId"))
      if (viaInternet || !tables.has(table)) tables.set(table, viaInternet ? "public" : "private");
  }
  const tiers = new Map<ConstructPath, Tier>(
    ofType("AWS::EC2::Subnet").map(({ path }) => [path, "isolated"]),
  );
  for (const { named } of ofType("AWS::EC2::SubnetRouteTableAssociation"))
    for (const subnet of named("SubnetId"))
      for (const table of named("RouteTableId")) {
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
    templates.flatMap(({ template, elements, resources }) =>
      template.resources
        .filter(({ type }) => type === "AWS::EC2::VPC")
        .map(({ logicalId }) => [
          must(resources.get(logicalId)),
          { vpc: logical(must(elements.get(logicalId))), tiers: new Set(TIERS) },
        ]),
    ),
  );
  const table = new Map(vpcs);
  const tiers = subnetTiers(templates);
  for (const { template, resources } of templates) {
    const vpcOf = through(resources, vpcs);
    for (const { logicalId, type, properties } of template.resources) {
      if (type !== "AWS::EC2::Subnet") continue;
      const path = must(resources.get(logicalId));
      const [spot] = referencedIds(properties.VpcId).map((id) => vpcOf.get(id));
      if (spot !== undefined)
        table.set(path, { vpc: spot.vpc, tiers: new Set([must(tiers.get(path))]) });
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
  if (resource.type === "AWS::EC2::VPC") return [must(spots.get(resource.logicalId))];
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
  const claims = templates.flatMap(({ template, elements, resources }) => {
    const spots = through(resources, table);
    return template.resources.flatMap((resource) =>
      reaches(resource, spots).map(
        (reach) => [logical(must(elements.get(resource.logicalId))), reach] as const,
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
