import { Stack } from "aws-cdk-lib";
import type { App } from "aws-cdk-lib";
import { CfnAgent, CfnDataSource, CfnGuardrail, CfnKnowledgeBase } from "aws-cdk-lib/aws-bedrock";
import { CfnRuntime } from "aws-cdk-lib/aws-bedrockagentcore";
import {
  Instance,
  InstanceClass,
  InstanceSize,
  InstanceType,
  KeyPair,
  MachineImage,
  SecurityGroup,
  SubnetType,
  Vpc,
} from "aws-cdk-lib/aws-ec2";
import type { IVpc } from "aws-cdk-lib/aws-ec2";
import { Role, ServicePrincipal } from "aws-cdk-lib/aws-iam";
import { CfnIndex } from "aws-cdk-lib/aws-kendra";
import { Code, Function, Runtime } from "aws-cdk-lib/aws-lambda";
import {
  CfnAccessPolicy,
  CfnCollection,
  CfnSecurityPolicy,
} from "aws-cdk-lib/aws-opensearchserverless";
import { CfnResolverEndpoint } from "aws-cdk-lib/aws-route53resolver";
import { Bucket } from "aws-cdk-lib/aws-s3";

/**
 * A Bedrock agent with a guardrail, a tool and a knowledge base over OpenSearch Serverless with the
 * policies its collection needs, an AgentCore runtime, a Kendra index, and a closed network: a
 * resolver endpoint and a bastion with its own key pair.
 */
export function defineApp(app: App): void {
  const stack = new Stack(app, "GenerativeAi");
  const roleFor = (id: string, service: string) =>
    new Role(stack, id, { assumedBy: new ServicePrincipal(service) }).roleArn;

  const documents = new Bucket(stack, "Documents");
  const vectors = new CfnCollection(stack, "Vectors", { name: "vectors", type: "VECTORSEARCH" });
  const knowledgeRoleArn = roleFor("KnowledgeRole", "bedrock.amazonaws.com");
  const collectionRule = { ResourceType: "collection", Resource: ["collection/vectors"] };
  vectors.addResourceDependency(
    new CfnSecurityPolicy(stack, "VectorsEncryption", {
      name: "vectors",
      type: "encryption",
      policy: stack.toJsonString({ Rules: [collectionRule], AWSOwnedKey: true }),
    }),
  );
  new CfnSecurityPolicy(stack, "VectorsNetwork", {
    name: "vectors",
    type: "network",
    policy: stack.toJsonString([{ Rules: [collectionRule], AllowFromPublic: true }]),
  });
  new CfnAccessPolicy(stack, "VectorsAccess", {
    name: "vectors",
    type: "data",
    policy: stack.toJsonString([
      {
        Rules: [
          { ...collectionRule, Permission: ["aoss:DescribeCollectionItems"] },
          {
            ResourceType: "index",
            Resource: ["index/vectors/*"],
            Permission: ["aoss:DescribeIndex", "aoss:ReadDocument", "aoss:WriteDocument"],
          },
        ],
        Principal: [knowledgeRoleArn],
      },
    ]),
  });
  const knowledge = new CfnKnowledgeBase(stack, "Knowledge", {
    name: "knowledge",
    roleArn: knowledgeRoleArn,
    knowledgeBaseConfiguration: {
      type: "VECTOR",
      vectorKnowledgeBaseConfiguration: {
        embeddingModelArn: stack.formatArn({
          service: "bedrock",
          account: "",
          resource: "foundation-model",
          resourceName: "amazon.titan-embed-text-v2:0",
        }),
      },
    },
    storageConfiguration: {
      type: "OPENSEARCH_SERVERLESS",
      opensearchServerlessConfiguration: {
        collectionArn: vectors.attrArn,
        vectorIndexName: "documents",
        fieldMapping: { metadataField: "metadata", textField: "text", vectorField: "vector" },
      },
    },
  });
  new CfnDataSource(stack, "KnowledgeSource", {
    name: "documents",
    knowledgeBaseId: knowledge.attrKnowledgeBaseId,
    dataSourceConfiguration: {
      type: "S3",
      s3Configuration: { bucketArn: documents.bucketArn },
    },
  });

  const guardrail = new CfnGuardrail(stack, "Guardrail", {
    name: "guardrail",
    blockedInputMessaging: "blocked",
    blockedOutputsMessaging: "blocked",
    wordPolicyConfig: { managedWordListsConfig: [{ type: "PROFANITY" }] },
  });
  const tool = new Function(stack, "Tool", {
    runtime: Runtime.NODEJS_22_X,
    handler: "index.handler",
    code: Code.fromInline("exports.handler = async () => ({});"),
  });
  new CfnAgent(stack, "Agent", {
    agentName: "agent",
    agentResourceRoleArn: roleFor("AgentRole", "bedrock.amazonaws.com"),
    foundationModel: "amazon.nova-lite-v1:0",
    instruction: "Answer questions about the documents in the knowledge base.",
    guardrailConfiguration: {
      guardrailIdentifier: guardrail.attrGuardrailId,
      guardrailVersion: "DRAFT",
    },
    knowledgeBases: [
      { knowledgeBaseId: knowledge.attrKnowledgeBaseId, description: "The documents" },
    ],
    actionGroups: [
      {
        actionGroupName: "tool",
        actionGroupExecutor: { lambda: tool.functionArn },
        functionSchema: { functions: [{ name: "run" }] },
      },
    ],
  });
  new CfnRuntime(stack, "Researcher", {
    agentRuntimeName: "researcher",
    agentRuntimeArtifact: {
      containerConfiguration: { containerUri: "public.ecr.aws/docker/library/node:24" },
    },
    networkConfiguration: { networkMode: "PUBLIC" },
    roleArn: roleFor("ResearcherRole", "bedrock-agentcore.amazonaws.com"),
  });
  new CfnIndex(stack, "Search", {
    name: "search",
    edition: "DEVELOPER_EDITION",
    roleArn: roleFor("SearchRole", "kendra.amazonaws.com"),
  });

  // aws-cdk-lib's Vpc class is not assignable to IVpc under exactOptionalPropertyTypes.
  const vpc = new Vpc(stack, "Vpc", {
    maxAzs: 2,
    natGateways: 0,
    subnetConfiguration: [{ name: "Isolated", subnetType: SubnetType.PRIVATE_ISOLATED }],
  }) as unknown as IVpc;
  const resolverSg = new SecurityGroup(stack, "ResolverSg", { vpc });
  new CfnResolverEndpoint(stack, "Resolver", {
    direction: "INBOUND",
    securityGroupIds: [resolverSg.securityGroupId],
    ipAddresses: vpc.isolatedSubnets.map(({ subnetId }) => ({ subnetId })),
  });
  new Instance(stack, "Bastion", {
    vpc,
    vpcSubnets: { subnetType: SubnetType.PRIVATE_ISOLATED },
    instanceType: InstanceType.of(InstanceClass.T3, InstanceSize.MICRO),
    machineImage: MachineImage.latestAmazonLinux2023(),
    keyPair: new KeyPair(stack, "BastionKey"),
  });
}
