import { join } from "node:path";
import { describe, expect, inject, it } from "vite-plus/test";
import { loadAssembly } from "../src/cli/load.js";
import { nearest } from "../src/core/nearest.js";
import { explainAssembly, explainIndexOf, InputError, parseConfig } from "../src/core/index.js";
import type { Config, GenerateInput } from "../src/core/index.js";
import type { Json } from "../src/core/ir.js";
import { assembly, multiStackAssembly, stagedAssembly } from "./helpers.js";
import type { TestResource } from "./helpers.js";

const arn = (id: string): Json => ({ "Fn::GetAtt": [id, "Arn"] });
const LOG_RETENTION = "LogRetentionaae0aa3c5b4d4f87b02d85b201efdd8a";

const fixture = (name: string) => loadAssembly(join(inject("assemblies"), name));

function failure(input: GenerateInput, args: readonly string[], config?: Config): string {
  try {
    explainAssembly(input, args, config);
  } catch (error) {
    if (error instanceof InputError) return error.message;
    throw error;
  }
  throw new Error(`explain ${args.join(" ")} did not fail`);
}

const policy = (path: string, role: string, action: string, to: string): TestResource => ({
  type: "AWS::IAM::Policy",
  path,
  properties: {
    Roles: [{ Ref: role }],
    PolicyDocument: { Statement: [{ Effect: "Allow", Action: action, Resource: arn(to) }] },
  },
});

const writerAndLogRetention: Record<string, TestResource> = {
  Fn: { type: "AWS::Lambda::Function", path: "Fn/Resource", properties: { Role: arn("FnRole") } },
  FnRole: { type: "AWS::IAM::Role", path: "Fn/ServiceRole/Resource" },
  FnPolicy: policy("Fn/ServiceRole/DefaultPolicy/Resource", "FnRole", "dynamodb:PutItem", "T"),
  FnSg: { type: "AWS::EC2::SecurityGroup", path: "FnSg/Resource" },
  FnVpcFn: {
    type: "AWS::Lambda::Function",
    path: "VpcFn/Resource",
    properties: { VpcConfig: { SecurityGroupIds: [arn("FnSg")] } },
  },
  T: { type: "AWS::DynamoDB::Table", path: "T/Resource" },
  H: {
    type: "AWS::Lambda::Function",
    path: `${LOG_RETENTION}/Resource`,
    properties: { Role: arn("HRole") },
  },
  HRole: { type: "AWS::IAM::Role", path: `${LOG_RETENTION}/ServiceRole/Resource` },
  HGrant: policy("Grant/Resource", "HRole", "dynamodb:GetItem", "T"),
  Loose: { type: "AWS::IAM::Role", path: "Loose/Resource" },
};
const input = assembly(writerAndLogRetention, "S", { [LOG_RETENTION]: "constructs.Construct" });

describe("explain", () => {
  it("shows a relation with its via, confidence, and evidence, and where the evidence is declared", () => {
    const relation = [
      "relation s.fn -[write]-> s.t",
      "  via: iam",
      "  confidence: high",
      "  evidence:",
      "    - FnPolicy: dynamodb:PutItem",
      "      AWS::IAM::Policy at S/Fn/ServiceRole/DefaultPolicy/Resource in S.template.json",
    ];
    expect(explainAssembly(input, ["s.fn", "s.t"])).toEqual(relation);
    expect(explainAssembly(input, ["fn", "t"])).toEqual(relation);
    expect(explainAssembly(input, ["S/Fn", "S/T"])).toEqual(relation);
    expect(explainAssembly(input, ["fn -> t"])).toEqual(relation);
    expect(explainAssembly(input, ["fn -[write]-> t"])).toEqual(relation);
    expect(explainAssembly(input, ["fn->s.t"])).toEqual(relation);
  });

  it("shows an element's resources, the attached ones with the element they came from, and its relations", () => {
    expect(explainAssembly(input, ["s.vpcFn"])).toEqual([
      "element s.vpcFn",
      "  cdkPath: S/VpcFn",
      "  kind: function, from AWS::Lambda::Function",
      "  icon: aws:lambda",
      "  resources (2):",
      "    FnSg AWS::EC2::SecurityGroup at S/FnSg/Resource in S.template.json, folded with S/FnSg (AWS::EC2::SecurityGroup)",
      "    FnVpcFn AWS::Lambda::Function at S/VpcFn/Resource in S.template.json",
      "  relations (0):",
    ]);
    expect(explainAssembly(input, ["s.t"]).slice(-3)).toEqual([
      "    T AWS::DynamoDB::Table at S/T/Resource in S.template.json",
      "  relations (1):",
      "    <-[write]- s.fn (iam, high)",
    ]);
  });

  it("lists an element's resources by construct path, its relations, and no icon line when no icon fits", () => {
    expect(explainAssembly(input, ["s.fn"]).slice(4, 8)).toEqual([
      "  resources (3):",
      "    Fn AWS::Lambda::Function at S/Fn/Resource in S.template.json",
      "    FnPolicy AWS::IAM::Policy at S/Fn/ServiceRole/DefaultPolicy/Resource in S.template.json",
      "    FnRole AWS::IAM::Role at S/Fn/ServiceRole/Resource in S.template.json",
    ]);
    expect(explainAssembly(input, ["s.fn"]).slice(-2)).toEqual([
      "  relations (1):",
      "    -[write]-> s.t (iam, high)",
    ]);
    const plain = assembly({ X: { type: "AWS::Example::Thing", path: "X/Resource" } });
    expect(explainAssembly(plain, ["s.x"])).toEqual([
      "element s.x",
      "  cdkPath: S/X",
      "  kind: resource, from AWS::Example::Thing",
      "  resources (1):",
      "    X AWS::Example::Thing at S/X/Resource in S.template.json",
      "  relations (0):",
    ]);
  });

  it("says which element a resource is drawn in, and which element the fold had put it in", () => {
    expect(explainAssembly(input, ["FnRole"])).toEqual([
      "resource FnRole (AWS::IAM::Role)",
      "  cdkPath: S/Fn/ServiceRole/Resource",
      "  template: S.template.json",
      "  drawn in: s.fn, the element of the construct S/Fn (INV-7)",
    ]);
    expect(explainAssembly(input, ["S/FnSg/Resource"])).toEqual([
      "resource FnSg (AWS::EC2::SecurityGroup)",
      "  cdkPath: S/FnSg/Resource",
      "  template: S.template.json",
      "  drawn in: s.vpcFn, the element of the construct S/VpcFn (INV-7)",
      "  folded: the fold put it in S/FnSg (AWS::EC2::SecurityGroup), which attaches to the one element that uses it (INV-19)",
    ]);
  });

  it("names the file system or load balancer that an FSx part or a target group beside it folds into", () => {
    const folds = assembly({
      Fs: { type: "AWS::FSx::FileSystem", path: "Storage/FileSystem" },
      Svm: {
        type: "AWS::FSx::StorageVirtualMachine",
        path: "Storage/Svm",
        properties: { FileSystemId: { Ref: "Fs" } },
      },
      Volume: {
        type: "AWS::FSx::Volume",
        path: "Storage/Volume",
        properties: { OntapConfiguration: { StorageVirtualMachineId: { Ref: "Svm" } } },
      },
      Lb: { type: "AWS::ElasticLoadBalancingV2::LoadBalancer", path: "Lb/Resource" },
      Listener: {
        type: "AWS::ElasticLoadBalancingV2::Listener",
        path: "Lb/Listener/Resource",
        properties: {
          LoadBalancerArn: { Ref: "Lb" },
          DefaultActions: [{ Type: "forward", TargetGroupArn: { Ref: "Tg" } }],
        },
      },
      Tg: { type: "AWS::ElasticLoadBalancingV2::TargetGroup", path: "Tg/Resource" },
    });
    expect(explainAssembly(folds, ["Volume"])).toEqual([
      "resource Volume (AWS::FSx::Volume)",
      "  cdkPath: S/Storage/Volume",
      "  template: S.template.json",
      "  drawn in: s.storageFileSystem, the element of the construct S/Storage/FileSystem (INV-7)",
      "  folded: the fold put it in S/Storage/Volume (AWS::FSx::Volume), which attaches to the one element that uses it (INV-19, INV-40)",
    ]);
    expect(explainAssembly(folds, ["Tg"])).toEqual([
      "resource Tg (AWS::ElasticLoadBalancingV2::TargetGroup)",
      "  cdkPath: S/Tg/Resource",
      "  template: S.template.json",
      "  drawn in: s.lb, the element of the construct S/Lb (INV-7)",
      "  folded: the fold put it in S/Tg (AWS::ElasticLoadBalancingV2::TargetGroup), which attaches to the one element that uses it (INV-19, INV-44)",
    ]);
  });

  it("names the file system that a nested OpenZFS volume folds into, and the cluster that a Neptune parameter group folds into", () => {
    const folds = assembly({
      Fs: { type: "AWS::FSx::FileSystem", path: "Fs/Resource" },
      Home: {
        type: "AWS::FSx::Volume",
        path: "Home",
        properties: {
          OpenZFSConfiguration: { ParentVolumeId: { "Fn::GetAtt": ["Fs", "RootVolumeId"] } },
        },
      },
      Users: {
        type: "AWS::FSx::Volume",
        path: "Users",
        properties: { OpenZFSConfiguration: { ParentVolumeId: { Ref: "Home" } } },
      },
      Params: { type: "AWS::Neptune::DBClusterParameterGroup", path: "Params" },
      Graph: {
        type: "AWS::Neptune::DBCluster",
        path: "Graph/Resource",
        properties: { DBClusterParameterGroupName: { Ref: "Params" } },
      },
    });
    expect(explainAssembly(folds, ["Users"])).toEqual([
      "resource Users (AWS::FSx::Volume)",
      "  cdkPath: S/Users",
      "  template: S.template.json",
      "  drawn in: s.fs, the element of the construct S/Fs (INV-7)",
      "  folded: the fold put it in S/Users (AWS::FSx::Volume), which attaches to the one element that uses it (INV-19, INV-40)",
    ]);
    expect(explainAssembly(folds, ["Params"])).toEqual([
      "resource Params (AWS::Neptune::DBClusterParameterGroup)",
      "  cdkPath: S/Params",
      "  template: S.template.json",
      "  drawn in: s.graph, the element of the construct S/Graph (INV-7)",
      "  folded: the fold put it in S/Params (AWS::Neptune::DBClusterParameterGroup), which attaches to the one element that uses it (INV-19, INV-44)",
    ]);
  });

  it("says why a resource is hidden or not drawn, and which internal element draws a hidden handler", () => {
    expect(explainAssembly(input, [`S/${LOG_RETENTION}`])).toEqual([
      `element s.${LOG_RETENTION.charAt(0).toLowerCase()}${LOG_RETENTION.slice(1)}`,
      `  cdkPath: S/${LOG_RETENTION}`,
      "  kind: internal, from AWS::Lambda::Function",
      "  icon: aws:lambda",
      "  resources (2):",
      `    H AWS::Lambda::Function at S/${LOG_RETENTION}/Resource in S.template.json`,
      `    HRole AWS::IAM::Role at S/${LOG_RETENTION}/ServiceRole/Resource in S.template.json`,
      "  relations (0):",
    ]);
    expect(explainAssembly(input, [`S/${LOG_RETENTION}/ServiceRole/Resource`])).toEqual([
      "resource HRole (AWS::IAM::Role)",
      `  cdkPath: S/${LOG_RETENTION}/ServiceRole/Resource`,
      "  template: S.template.json",
      `  hidden: below S/${LOG_RETENTION}, a construct that CDK adds for its own handlers (INV-18)`,
      `  drawn in: s.${LOG_RETENTION.charAt(0).toLowerCase()}${LOG_RETENTION.slice(1)}, an internal element that only the internals view draws (INV-42)`,
    ]);
    expect(explainAssembly(input, ["HGrant"]).at(-1)).toBe(
      "  hidden: attached only to hidden roles: HRole (INV-18)",
    );
    expect(explainAssembly(input, ["Loose"]).at(-1)).toBe(
      "  not drawn: an auxiliary type, and no construct above it is an element (INV-7)",
    );
  });

  it("does not draw a Lake Formation permission, and says where it went", () => {
    const grant = (path: string, resource: Json): TestResource => ({
      type: "AWS::LakeFormation::PrincipalPermissions",
      path,
      properties: {
        Permissions: ["ALL"],
        Principal: { DataLakePrincipalIdentifier: arn("CrawlerRole") },
        Resource: resource,
      },
    });
    const lake = assembly({
      Db: {
        type: "AWS::Glue::Database",
        path: "Db/Resource",
        properties: { DatabaseInput: { Name: "db" } },
      },
      Crawler: {
        type: "AWS::Glue::Crawler",
        path: "Crawler/Resource",
        properties: { DatabaseName: "db", Role: arn("CrawlerRole") },
      },
      CrawlerRole: { type: "AWS::IAM::Role", path: "CrawlerRole/Resource" },
      DbGrant: grant("DbGrant", { Database: { Name: "db" } }),
      CrawlerGrant: grant("Crawler/TableGrant", {
        Table: { DatabaseName: "db", TableWildcard: {} },
      }),
    });
    expect(explainAssembly(lake, ["DbGrant"]).at(-1)).toBe(
      "  not drawn: an auxiliary type, and no construct above it is an element (INV-7)",
    );
    expect(explainAssembly(lake, ["CrawlerGrant"]).at(-1)).toBe(
      "  drawn in: s.crawler, the element of the construct S/Crawler (INV-7)",
    );
    expect(() => explainAssembly(lake, ["s.dbGrant"])).toThrow(InputError);
  });

  it("names the hidden users of a role that only hidden resources use, and a layer no handler loads", () => {
    const deploy = "Custom::CDKBucketDeployment8693BB64968944B69AAFB0CC9EB8756C";
    const layered = assembly(
      {
        H: {
          type: "AWS::Lambda::Function",
          path: `${deploy}/Resource`,
          properties: { Role: arn("Shared"), Layers: [{ Ref: "L1" }] },
        },
        Shared: { type: "AWS::IAM::Role", path: "Shared/Resource" },
        L1: { type: "AWS::Lambda::LayerVersion", path: "D1/AwsCliLayer/Resource" },
        L2: { type: "AWS::Lambda::LayerVersion", path: "D2/AwsCliLayer/Resource" },
      },
      "S",
      {
        [deploy]: "aws-cdk-lib.aws_lambda.Function",
        D1: "aws-cdk-lib.aws_s3_deployment.BucketDeployment",
        D2: "aws-cdk-lib.aws_s3_deployment.BucketDeployment",
        "D1/AwsCliLayer": "aws-cdk-lib.lambda_layer_awscli.AwsCliLayer",
        "D2/AwsCliLayer": "aws-cdk-lib.lambda_layer_awscli.AwsCliLayer",
      },
    );
    expect(explainAssembly(layered, ["Shared"]).at(-1)).toBe(
      "  hidden: only hidden resources or hidden nested stacks use it: H (INV-18)",
    );
    expect(explainAssembly(layered, ["L2"]).at(-1)).toBe(
      "  hidden: a layer of a BucketDeployment whose shared handler loads another deployment's layer (INV-18)",
    );
  });

  it("says that a nested stack's resource stands for nothing drawn, and hides an internal nested stack's template", () => {
    const nested = multiStackAssembly({
      S: {
        resources: {},
        nested: {
          N: { resources: { Q: { type: "AWS::SQS::Queue", path: "Q/Resource" } } },
          "@aws-cdk--aws-eks.ClusterResourceProvider": {
            resources: { P: { type: "AWS::Lambda::Function", path: "P/Resource" } },
          },
        },
      },
    });
    expect(explainAssembly(nested, ["NNestedStackResource"])).toEqual([
      "resource NNestedStackResource (AWS::CloudFormation::Stack)",
      "  cdkPath: S/N.NestedStack/N.NestedStackResource",
      "  template: S.template.json",
      "  not drawn: a nested stack; the resources of its template S.template.N.nested.json stand for it",
    ]);
    expect(explainAssembly(nested, ["P"]).slice(-2)).toEqual([
      "  hidden: in the template of the nested stack S/@aws-cdk--aws-eks.ClusterResourceProvider, which is in a construct that CDK adds for its own handlers (INV-18)",
      "  drawn in: s.awsCdkAwsEksClusterResourceProvider, an internal element that only the internals view draws (INV-42)",
    ]);
  });

  it("finds an element of a Stage by its full construct path, and lists each Stage's resource", () => {
    const staged = stagedAssembly({
      Dev: { Api: { resources: { Q: { type: "AWS::SQS::Queue", path: "Q/Resource" } } } },
      Prod: { Api: { resources: { Q: { type: "AWS::SQS::Queue", path: "Q/Resource" } } } },
    });
    expect(explainAssembly(staged, ["Prod/Api/Q"])).toEqual(explainAssembly(staged, ["api.q"]));
    expect(explainAssembly(staged, ["api.q"]).slice(4, 7)).toEqual([
      "  resources (2):",
      "    Q AWS::SQS::Queue at Dev/Api/Q/Resource in assembly-Dev/Api.template.json",
      "    Q AWS::SQS::Queue at Prod/Api/Q/Resource in assembly-Prod/Api.template.json",
    ]);
    expect(explainAssembly(staged, ["Q"]).filter((line) => line.startsWith("  cdkPath"))).toEqual([
      "  cdkPath: Dev/Api/Q/Resource",
      "  cdkPath: Prod/Api/Q/Resource",
    ]);
    const sg: Record<string, TestResource> = {
      Sg: { type: "AWS::EC2::SecurityGroup", path: "Sg/Resource" },
      Fn: {
        type: "AWS::Lambda::Function",
        path: "Fn/Resource",
        properties: { VpcConfig: { SecurityGroupIds: [arn("Sg")] } },
      },
    };
    const attached = stagedAssembly({ Dev: { Api: { resources: sg } } });
    expect(explainAssembly(attached, ["Sg"]).slice(-2)).toEqual([
      "  drawn in: api.fn, the element of the construct Api/Fn (INV-7)",
      "  folded: the fold put it in Api/Sg (AWS::EC2::SecurityGroup), which attaches to the one element that uses it (INV-19)",
    ]);
    expect(explainAssembly(staged, ["Api/Q/Resource"])).toEqual(explainAssembly(staged, ["Q"]));
    expect(explainAssembly(staged, ["Dev/Api"])).toEqual([
      "module api",
      "  cdkPath: Api",
      "  elements (1):",
      "    api.q",
    ]);
  });

  it("fails with near candidates for an id that matches nothing, an ambiguous element, or a missing relation", () => {
    expect(failure(input, ["s.vpcFm"])).toMatch(
      /^No element, module or resource matches "s\.vpcFm"\. Did you mean: S\/VpcFn, s\.vpcFn\?\nFix: /,
    );
    expect(failure(input, ["s.t", "s.fn"])).toMatch(
      /^No relation from s\.t to s\.fn in model\.c4\. Did you mean: s\.fn s\.t\?\nFix: /,
    );
    expect(failure(input, ["s.vpcFn", "s.fn"])).toMatch(
      /^No relation from s\.vpcFn to s\.fn in model\.c4\.\nFix: /,
    );
    expect(failure(input, ["s.fn", "s.vpcFn"])).toMatch(
      /^No relation from s\.fn to s\.vpcFn in model\.c4\. Did you mean: s\.fn s\.t\?\nFix: /,
    );
    expect(failure(input, ["s", "s.fn"])).toMatch(/^No relation from s to s\.fn in model\.c4\./);
    expect(failure(input, ["zzzz"])).toBe(
      'No element, module or resource matches "zzzz".\nFix: Pass an id from model.c4 ' +
        "(<module>.<element>, or the element alone when one module has it), a construct path or a " +
        "logical id; for a relation pass its two ends: explain <from> <to>.",
    );
    expect(failure(input, ["s.fn", "s.nope"])).toMatch(/^No element or module matches "s\.nope"\./);
    const two = multiStackAssembly({
      A: { resources: { Q: { type: "AWS::SQS::Queue", path: "Q/Resource" } } },
      B: { resources: { Q: { type: "AWS::SQS::Queue", path: "Q/Resource" } } },
    });
    expect(explainAssembly(two, ["b"])).toEqual([
      "module b",
      "  cdkPath: B",
      "  elements (1):",
      "    b.q",
    ]);
    expect(explainAssembly(two, ["Q"]).filter((line) => line.startsWith("  cdkPath"))).toEqual([
      "  cdkPath: A/Q/Resource",
      "  cdkPath: B/Q/Resource",
    ]);
    expect(failure(two, ["q"])).toBe(
      '"q" is an element of 2 modules: a.q, b.q.\nFix: Pass the element with its module, <module>.<element>.',
    );
  });

  it("shows only the ends' own resource for evidence whose logical id a nested template repeats", () => {
    const writer = (table: string): Record<string, TestResource> => ({
      Fn: {
        type: "AWS::Lambda::Function",
        path: "Fn/Resource",
        properties: { Role: arn("FnRole") },
      },
      FnRole: { type: "AWS::IAM::Role", path: "Fn/ServiceRole/Resource" },
      FnPolicy: policy("Fn/ServiceRole/DefaultPolicy/Resource", "FnRole", "sqs:SendMessage", table),
      [table]: { type: "AWS::SQS::Queue", path: `${table}/Resource` },
    });
    const twice = multiStackAssembly({
      S: { resources: writer("Q"), nested: { N: { resources: writer("Q2") } } },
    });
    expect(explainAssembly(twice, ["s.fn", "s.q"]).slice(4)).toEqual([
      "    - FnPolicy: sqs:SendMessage",
      "      AWS::IAM::Policy at S/Fn/ServiceRole/DefaultPolicy/Resource in S.template.json",
    ]);
  });

  it("fails when an id names a module and an element of another module", () => {
    const both = multiStackAssembly({
      Db: { resources: { T: { type: "AWS::DynamoDB::Table", path: "T/Resource" } } },
      Web: { resources: { Db: { type: "AWS::S3::Bucket", path: "Db/Resource" } } },
    });
    expect(failure(both, ["db"])).toBe(
      '"db" is a module and an element: db, web.db.\nFix: Pass the element with its module, <module>.<element>, or the module\'s construct path.',
    );
    expect(explainAssembly(both, ["Db"])[0]).toBe("module db");
  });

  it("finds a module by its id when only an element of that module shares the id", () => {
    const named = multiStackAssembly({
      Db: { resources: { T: { type: "AWS::DynamoDB::Table", path: "Db/Resource" } } },
    });
    expect(explainAssembly(named, ["db"])).toEqual([
      "module db",
      "  cdkPath: Db",
      "  elements (1):",
      "    db.db",
    ]);
    expect(explainAssembly(named, ["db.db"])[0]).toBe("element db.db");
    const alsoElsewhere = multiStackAssembly({
      Db: { resources: { T: { type: "AWS::DynamoDB::Table", path: "Db/Resource" } } },
      Web: { resources: { Db: { type: "AWS::S3::Bucket", path: "Db/Resource" } } },
    });
    expect(failure(alsoElsewhere, ["db"])).toMatch(
      /^"db" is a module and an element: db, db\.db, web\.db\./,
    );
  });

  it("masks account IDs in what it prints and finds paths by their masked text", () => {
    const masked = assembly(
      { Q: { type: "AWS::SQS::Queue", path: "Q123456789012/Resource" } },
      "S",
    );
    expect(explainAssembly(masked, ["S/Q************"])[1]).toBe("  cdkPath: S/Q************");
  });

  it("fails when a masked path names modules or elements whose paths differ only in account IDs", () => {
    const queue = { Q: { type: "AWS::SQS::Queue", path: "Q/Resource" } };
    const twins = multiStackAssembly({
      Svc111111111111: { resources: queue },
      Svc222222222222: { resources: queue },
    });
    const config = parseConfig(
      { rename: { Svc111111111111: "one", Svc222222222222: "two" } },
      "cdk-likec4.config.ts",
    );
    const fix =
      "Fix: Pass the id from model.c4, or write the account ID in the path instead of ************.";
    expect(failure(twins, ["Svc************"], config)).toBe(
      '"Svc************" names 2 modules whose paths differ only in account IDs: one, two.\n' + fix,
    );
    expect(failure(twins, ["Svc************/Q"], config)).toBe(
      '"Svc************/Q" names 2 elements whose paths differ only in account IDs: one.q, two.q.\n' +
        fix,
    );
    expect(explainAssembly(twins, ["Svc222222222222"], config)[0]).toBe("module two");
    expect(explainAssembly(twins, ["Svc222222222222/Q"], config)[0]).toBe("element two.q");
  });

  it("ranks candidates that contain the query first, then by edit distance of whole names and tails", () => {
    expect(nearest("seed", ["site.seeds", "site.seedHandler", "site.website"])).toEqual([
      "site.seedHandler",
      "site.seeds",
    ]);
    expect(nearest("app.handlr", ["app.handler", "other.handler", "app.table"])).toEqual([
      "app.handler",
      "other.handler",
    ]);
    expect(nearest("zzzz", ["app.handler"])).toEqual([]);
    expect(nearest("kab", ["jka", "kaz"])).toEqual(["kaz", "jka"]);
    expect(nearest("q", ["q1", "q2", "q3", "q4", "q5", "q6", "q7"])).toEqual([
      "q1",
      "q2",
      "q3",
      "q4",
      "q5",
    ]);
  });

  it("explains the fixtures' custom resources and their handlers", () => {
    const site = fixture("custom-resources");
    expect(explainAssembly(site, ["Seed"])).toEqual([
      "resource Seed (AWS::CloudFormation::CustomResource)",
      "  cdkPath: Site/Seed/Default",
      "  template: Site.template.json",
      "  drawn in: site.seed, an internal element that only the internals view draws (INV-42)",
    ]);
    expect(explainAssembly(site, ["site.seedProvider"]).slice(0, 4)).toEqual([
      "element site.seedProvider",
      "  cdkPath: Site/SeedProvider",
      "  kind: function, from AWS::Lambda::Function",
      "  icon: aws:lambda",
    ]);
  });

  it("names the end of a one-argument relation that matches nothing, and keeps two arguments as the two ends", () => {
    expect(failure(input, ["\nfn -> t"])).toMatch(/^No element or module matches "\\nfn"\./);
    expect(failure(input, ["fn -> t\n"])).toMatch(/^No element or module matches "t\\n"\./);
    for (const query of ["fn ->", "-> t"])
      expect(failure(input, [query])).toMatch(
        new RegExp(`^No element, module or resource matches "${query}"\\.`),
      );
    expect(failure(input, ["fn -> t", "s.fn"])).toMatch(
      /^No element or module matches "fn -> t"\./,
    );
  });

  it("takes an argument that is a whole path as that path, and splits at the arrow whose ends exist", () => {
    const grant = assembly(
      {
        Q: { type: "AWS::SQS::Queue", path: "Orders->Queue/Resource" },
        Fn: { type: "AWS::Lambda::Function", path: "Fn/Resource", properties: { Role: arn("R") } },
        R: { type: "AWS::IAM::Role", path: "Fn/ServiceRole/Resource" },
        P: policy("Fn/ServiceRole/DefaultPolicy/Resource", "R", "sqs:SendMessage", "Q"),
      },
      "S",
    );
    expect(explainAssembly(grant, ["S/Orders->Queue"])).toEqual(
      explainAssembly(grant, ["s.ordersQueue"]),
    );
    const relation = explainAssembly(grant, ["s.fn", "s.ordersQueue"]);
    expect(relation[0]).toBe("relation s.fn -[write]-> s.ordersQueue");
    expect(explainAssembly(grant, ["S/Fn -> S/Orders->Queue"])).toEqual(relation);
    const ends = assembly({ A: { type: "AWS::SQS::Queue", path: "A->/Resource" } }, "S");
    expect(failure(ends, ["S/A-> -> S/A->"])).toMatch(/^No relation/);
    expect(failure(grant, ["S/Orders->Queue -> S/Fn"])).toMatch(/^No relation/);
  });

  it("finds a construct path under the query by its raw or its masked account ID", () => {
    const masked = assembly(
      {
        Q: { type: "AWS::SQS::Queue", path: "Q123456789012/Resource" },
        Fn: {
          type: "AWS::Lambda::Function",
          path: "Fn123456789012/Resource",
          properties: { Role: arn("FnRole") },
        },
        FnRole: { type: "AWS::IAM::Role", path: "Fn123456789012/ServiceRole/Resource" },
      },
      "S",
    );
    expect(explainAssembly(masked, ["S/Q123456789012"])[1]).toBe("  cdkPath: S/Q************");
    const role = explainAssembly(masked, ["S/Fn************/ServiceRole"]);
    expect(role).toEqual([
      "resource FnRole (AWS::IAM::Role)",
      "  cdkPath: S/Fn************/ServiceRole/Resource",
      "  template: S.template.json",
      "  drawn in: s.fn, the element of the construct S/Fn************ (INV-7)",
    ]);
    expect(explainAssembly(masked, ["S/Fn123456789012/ServiceRole"])).toEqual(role);
  });

  it("separates each resource that a query names with one empty line", () => {
    const staged = stagedAssembly({
      Dev: { Api: { resources: { Q: { type: "AWS::SQS::Queue", path: "Q/Resource" } } } },
      Prod: { Api: { resources: { Q: { type: "AWS::SQS::Queue", path: "Q/Resource" } } } },
    });
    expect(explainAssembly(staged, ["Q"])).toEqual([
      "resource Q (AWS::SQS::Queue)",
      "  cdkPath: Dev/Api/Q/Resource",
      "  template: assembly-Dev/Api.template.json",
      "  drawn in: api.q, the element of the construct Api/Q (INV-7)",
      "",
      "resource Q (AWS::SQS::Queue)",
      "  cdkPath: Prod/Api/Q/Resource",
      "  template: assembly-Prod/Api.template.json",
      "  drawn in: api.q, the element of the construct Api/Q (INV-7)",
    ]);
  });

  it("shows a relation to a module, as a pipeline's deploy action draws it", () => {
    const deploy = {
      Name: "Dev",
      Actions: [
        {
          Name: "Prepare",
          ActionTypeId: { Category: "Deploy", Owner: "AWS", Provider: "CloudFormation" },
          Configuration: { TemplatePath: "Out::assembly-Dev/App.template.json" },
        },
      ],
    };
    const piped = stagedAssembly({
      "": {
        Tools: {
          resources: {
            P: {
              type: "AWS::CodePipeline::Pipeline",
              path: "P/Resource",
              properties: { Stages: [deploy] },
            },
          },
        },
      },
      Dev: { App: { resources: { Q: { type: "AWS::SQS::Queue", path: "Q/Resource" } } } },
    });
    expect(explainAssembly(piped, ["tools.p"]).at(-1)).toBe("    -[deploy]-> app (pipeline, high)");
    expect(explainAssembly(piped, ["tools.p", "app"])).toEqual([
      "relation tools.p -[deploy]-> app",
      "  via: pipeline",
      "  confidence: high",
      "  evidence:",
      "    - P: AWS::CodePipeline::Pipeline TemplatePath assembly-Dev/App.template.json",
      "      AWS::CodePipeline::Pipeline at Tools/P/Resource in Tools.template.json",
    ]);
    expect(failure(piped, ["app", "tools.p"])).toMatch(
      /^No relation from app to tools\.p in model\.c4\. Did you mean: tools\.p app\?\nFix: /,
    );
  });

  it("names the evidence's resource even when neither end holds it, and at most five near relations", () => {
    const shared = assembly({
      A: { type: "AWS::Lambda::Function", path: "A/Resource", properties: { Role: arn("ARole") } },
      ARole: { type: "AWS::IAM::Role", path: "A/ServiceRole/Resource" },
      B: { type: "AWS::Lambda::Function", path: "B/Resource", properties: { Role: arn("BRole") } },
      BRole: { type: "AWS::IAM::Role", path: "B/ServiceRole/Resource" },
      Shared: {
        type: "AWS::IAM::Policy",
        path: "Shared/Resource",
        properties: {
          Roles: [{ Ref: "ARole" }, { Ref: "BRole" }],
          PolicyDocument: {
            Statement: [{ Effect: "Allow", Action: "sqs:SendMessage", Resource: arn("Q") }],
          },
        },
      },
      Q: { type: "AWS::SQS::Queue", path: "Q/Resource" },
    });
    expect(explainAssembly(shared, ["s.a", "s.q"]).slice(4)).toEqual([
      "    - Shared: sqs:SendMessage",
      "      AWS::IAM::Policy at S/Shared/Resource in S.template.json",
    ]);
    const queues = [1, 2, 3, 4, 5, 6].map((n) => `Q${n}`);
    const many = assembly({
      Fn: {
        type: "AWS::Lambda::Function",
        path: "Fn/Resource",
        properties: { Role: arn("FnRole") },
      },
      FnRole: { type: "AWS::IAM::Role", path: "Fn/ServiceRole/Resource" },
      FnPolicy: {
        type: "AWS::IAM::Policy",
        path: "Fn/ServiceRole/DefaultPolicy/Resource",
        properties: {
          Roles: [{ Ref: "FnRole" }],
          PolicyDocument: {
            Statement: queues.map((q) => ({
              Effect: "Allow",
              Action: "sqs:SendMessage",
              Resource: arn(q),
            })),
          },
        },
      },
      ...Object.fromEntries(
        queues.map((q): [string, TestResource] => [
          q,
          { type: "AWS::SQS::Queue", path: `${q}/Resource` },
        ]),
      ),
    });
    expect(failure(many, ["s.fn", "s.fn"])).toMatch(
      /^No relation from s\.fn to s\.fn in model\.c4\. Did you mean: s\.fn s\.q1, s\.fn s\.q2, s\.fn s\.q3, s\.fn s\.q4, s\.fn s\.q5\?\nFix: /,
    );
  });

  it("lists every hidden user and every hidden role, separated by commas", () => {
    const LOG_RETENTION_2 = "LogRetention0000000000000000000000000000000a";
    const hidden = assembly(
      {
        H2: {
          type: "AWS::Lambda::Function",
          path: `${LOG_RETENTION_2}/Resource`,
          properties: { Role: arn("Shared") },
        },
        H: {
          type: "AWS::Lambda::Function",
          path: `${LOG_RETENTION}/Resource`,
          properties: { Role: arn("Shared") },
        },
        Shared: { type: "AWS::IAM::Role", path: "Shared/Resource" },
        HRole: { type: "AWS::IAM::Role", path: `${LOG_RETENTION}/ServiceRole/Resource` },
        HRole2: { type: "AWS::IAM::Role", path: `${LOG_RETENTION_2}/ServiceRole/Resource` },
        Grant: {
          type: "AWS::IAM::Policy",
          path: "Grant/Resource",
          properties: {
            Roles: [{ Ref: "HRole2" }, { Ref: "HRole" }],
            PolicyDocument: {
              Statement: [{ Effect: "Allow", Action: "sqs:SendMessage", Resource: "*" }],
            },
          },
        },
      },
      "S",
      { [LOG_RETENTION]: "constructs.Construct", [LOG_RETENTION_2]: "constructs.Construct" },
    );
    expect(explainAssembly(hidden, ["Shared"]).at(-1)).toBe(
      "  hidden: only hidden resources or hidden nested stacks use it: H, H2 (INV-18)",
    );
    expect(explainAssembly(hidden, ["Grant"]).at(-1)).toBe(
      "  hidden: attached only to hidden roles: HRole, HRole2 (INV-18)",
    );
  });

  it("keeps each Stage's construct path of a module and an element, in construct path order", () => {
    const queue = { resources: { Q: { type: "AWS::SQS::Queue", path: "Q/Resource" } } };
    const index = explainIndexOf(stagedAssembly({ Prod: { Api: queue }, Dev: { Api: queue } }));
    expect(index.modules.map(({ path, fullPaths }) => [path, fullPaths])).toEqual([
      ["Api", ["Dev/Api", "Prod/Api"]],
    ]);
    expect(index.elements.map(({ path, fullPaths }) => [path, fullPaths])).toEqual([
      ["Api/Q", ["Dev/Api/Q", "Prod/Api/Q"]],
    ]);
    const plain = explainIndexOf(assembly({ Q: { type: "AWS::SQS::Queue", path: "Q/Resource" } }));
    expect(plain.elements.map(({ fullPaths }) => fullPaths)).toEqual([["S/Q"]]);
  });

  it("orders resources by module, then by construct path, whatever their logical ids", () => {
    const fn = assembly({
      A: { type: "AWS::Lambda::Function", path: "Fn/Resource", properties: { Role: arn("B") } },
      B: { type: "AWS::IAM::Role", path: "Fn/AServiceRole/Resource" },
    });
    expect(explainAssembly(fn, ["s.fn"]).slice(4, 7)).toEqual([
      "  resources (2):",
      "    B AWS::IAM::Role at S/Fn/AServiceRole/Resource in S.template.json",
      "    A AWS::Lambda::Function at S/Fn/Resource in S.template.json",
    ]);
    const queue = { resources: { Q: { type: "AWS::SQS::Queue", path: "Q/Resource" } } };
    const staged = stagedAssembly({ Dev: { Api: queue, Edge: queue }, Prod: { Api: queue } });
    expect(explainAssembly(staged, ["Q"]).filter((line) => line.startsWith("  cdkPath"))).toEqual([
      "  cdkPath: Dev/Api/Q/Resource",
      "  cdkPath: Prod/Api/Q/Resource",
      "  cdkPath: Dev/Edge/Q/Resource",
    ]);
  });

  it("gives an internal resource that nothing hides no hide reason", () => {
    const seed = explainIndexOf(fixture("custom-resources")).resources.find(
      ({ logicalId }) => logicalId === "Seed",
    );
    expect(seed?.fate).toStrictEqual({ drawn: "internal", element: "Site/Seed" });
  });
});
