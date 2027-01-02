import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App, Stack } from "aws-cdk-lib";
import {
  CloudFormationProduct,
  CloudFormationTemplate,
  Portfolio,
  ProductStack,
  ProductStackHistory,
} from "aws-cdk-lib/aws-servicecatalog";
import type { CloudFormationProductVersion } from "aws-cdk-lib/aws-servicecatalog";
import { Bucket } from "aws-cdk-lib/aws-s3";
import { Topic } from "aws-cdk-lib/aws-sns";
import { afterAll, describe, expect, it } from "vite-plus/test";
import { loadAssembly } from "../src/cli/load.js";
import { collectFiles, parseTree, readAssembly } from "../src/core/assembly.js";
import type { StackInput } from "../src/core/assembly.js";
import { InputError } from "../src/core/errors.js";
import { LikeC4 } from "likec4";
import { parseConfig } from "../src/core/config.js";
import { withProducts } from "../src/core/extract.js";
import { explainAssembly, generate } from "../src/core/index.js";
import type { Json } from "../src/core/ir.js";
import { multiStackAssembly } from "./helpers.js";
import type { TestProduct, TestStack } from "./helpers.js";

const NOT_DRAWN = "its resources are not in the diagram.";
const NO_FILE = `it loads no template file of the assembly; ${NOT_DRAWN}`;
const NOT_CURRENT = `the template file it loads is not the current template of a ProductStack in tree.json; ${NOT_DRAWN}`;

const baseline: TestStack = {
  resources: {
    Bucket: { type: "AWS::S3::Bucket", path: "Bucket/Resource" },
    Topic: { type: "AWS::SNS::Topic", path: "Topic/Resource" },
  },
};

const product = (versions: TestProduct["versions"]): Record<string, TestProduct> => ({
  Product: { path: "Product/Resource", versions },
});

describe("Service Catalog products", () => {
  it("draws a ProductStack's resources in the module of the stack that holds the product", () => {
    const result = generate(
      multiStackAssembly({
        S: {
          resources: {
            Portfolio: { type: "AWS::ServiceCatalog::Portfolio", path: "Portfolio/Resource" },
          },
          productStacks: { Baseline: baseline },
          products: product([{ name: "v1", productStack: "Baseline" }]),
        },
      }),
    );
    expect(result.warnings).toEqual([]);
    expect(result.model).toContain("        cdkPath 'S/Baseline/Bucket'\n");
    expect(result.model).toContain("        cdkPath 'S/Baseline/Topic'\n");
    expect(result.model).toContain("        cdkPath 'S/Product'\n");
  });

  it("resolves a name by pseudo parameters only within one product, which deploys wherever it is provisioned", () => {
    const arn = {
      "Fn::Sub": "arn:${AWS::Partition}:ecr:${AWS::Region}:${AWS::AccountId}:repository/app/web",
    };
    const reader: TestStack["resources"] = {
      Fn: {
        type: "AWS::Lambda::Function",
        path: "Fn/Resource",
        properties: { Role: { "Fn::GetAtt": ["Role", "Arn"] } },
      },
      Role: { type: "AWS::IAM::Role", path: "Fn/Role/Resource" },
      Policy: {
        type: "AWS::IAM::Policy",
        path: "Fn/Role/Policy/Resource",
        properties: {
          Roles: [{ Ref: "Role" }],
          PolicyDocument: {
            Statement: [{ Effect: "Allow", Action: "ecr:BatchGetImage", Resource: arn }],
          },
        },
      },
    };
    const store: TestStack["resources"] = {
      Repo: {
        type: "AWS::ECR::Repository",
        path: "Repo/Resource",
        properties: { RepositoryName: "app/web" },
      },
    };
    const uses = (productStacks: Record<string, TestStack>) =>
      generate(
        multiStackAssembly({
          S: {
            environment: "aws://123456789012/ap-northeast-1",
            resources: {},
            productStacks,
            products: Object.fromEntries(
              Object.keys(productStacks).map((id): [string, TestProduct] => [
                `${id}Product`,
                { path: `${id}Product/Resource`, versions: [{ productStack: id }] },
              ]),
            ),
          },
        }),
      ).model.match(/^ +\S+ -\[uses\]-> \S+ \{$/gm);
    expect(uses({ Both: { resources: { ...reader, ...store } } })).toEqual([
      "    both.fn -[uses]-> both.repo {",
    ]);
    expect(uses({ Reader: { resources: reader }, Store: { resources: store } })).toBeNull();
  });

  it("names the deployment instance of a ProductStack's element, which shares its last id with an element of the stack", async () => {
    const { model, warnings } = generate(
      multiStackAssembly({
        S: {
          resources: { Topic: { type: "AWS::SNS::Topic", path: "Topic/Resource" } },
          productStacks: { Baseline: baseline },
          products: product([{ productStack: "Baseline" }]),
        },
      }),
    );
    expect(warnings).toEqual([]);
    expect(model.match(/^ {6}.*instanceOf .*$/gm)).toEqual([
      "      baseline_bucket = instanceOf s.baseline.bucket",
      "      baseline_topic = instanceOf s.baseline.topic",
      "      instanceOf s.product",
      "      instanceOf s.topic",
    ]);
    const likec4 = await LikeC4.fromSource(model);
    try {
      expect(likec4.getErrors()).toEqual([]);
    } finally {
      await likec4.dispose();
    }
  });

  it("stops when a ProductStack element's instance name is the id of another element", () => {
    const assembly = multiStackAssembly({
      S: {
        resources: { Topic: { type: "AWS::SNS::Topic", path: "Topic/Resource" } },
        productStacks: { Baseline: baseline },
        products: product([{ productStack: "Baseline" }]),
      },
    });
    expect(() =>
      generate(assembly, parseConfig({ rename: { "S/Topic": "baseline_topic" } }, "c.ts")),
    ).toThrow(
      "Constructs S/Baseline/Topic and S/Topic both get the deployment instance name baseline_topic.",
    );
  });

  it("renames, titles and describes a ProductStack's box like an element, and keeps the elements in it", () => {
    const { model } = generate(
      multiStackAssembly({
        S: {
          resources: {},
          productStacks: { Baseline: baseline },
          products: product([{ productStack: "Baseline" }]),
        },
      }),
      parseConfig(
        {
          rename: { "S/Baseline": "shared", "S/Baseline/Topic": "s.alerts" },
          title: { "s.shared": "Shared" },
          describe: { "s.shared": "Deployed by the product", "s.shared.alerts": "Alerts" },
        },
        "c.ts",
      ),
    );
    expect(model).toContain(
      "    shared = module 'Shared' {\n      #generated\n      description 'Deployed by the product'\n",
    );
    expect(model).toContain(
      "      alerts = topic 'Topic' {\n        #generated\n        description 'Alerts'\n",
    );
    expect(model).toContain("    product -[deploy]-> shared {");
    expect(model).toContain("      shared_alerts = instanceOf s.shared.alerts");
  });

  it("draws the product depending on each portfolio it is in, and deploying the ProductStack it loads, with no box for the association", () => {
    const result = generate(
      multiStackAssembly({
        S: {
          resources: {
            Portfolio: { type: "AWS::ServiceCatalog::Portfolio", path: "Portfolio/Resource" },
            Link: {
              type: "AWS::ServiceCatalog::PortfolioProductAssociation",
              path: "Link",
              properties: { PortfolioId: { Ref: "Portfolio" }, ProductId: { Ref: "Product" } },
            },
            Principal: {
              type: "AWS::ServiceCatalog::PortfolioPrincipalAssociation",
              path: "Principal",
              properties: { PortfolioId: { Ref: "Portfolio" } },
            },
            Tagged: {
              type: "AWS::ServiceCatalog::TagOptionAssociation",
              path: "Tagged",
              properties: { ResourceId: { Ref: "Portfolio" } },
            },
          },
          productStacks: { Baseline: baseline },
          products: product([{ name: "v1", productStack: "Baseline" }]),
        },
      }),
    );
    expect(result.warnings).toEqual([]);
    for (const path of ["Link", "Principal", "Tagged"])
      expect(result.model).not.toContain(`cdkPath 'S/${path}'`);
    expect(result.model.match(/^ {4}\S+ -\[\w+\]-> .*$/gm)).toEqual([
      "    product -[deploy]-> baseline {",
      "    product -[depends]-> portfolio {",
    ]);
    expect(result.model).toContain(
      "evidence 'Product: AWS::ServiceCatalog::CloudFormationProduct LoadTemplateFromURL S.template.Baseline.product.template.json'",
    );
    expect(result.model).toContain(
      "evidence 'Link: AWS::ServiceCatalog::PortfolioProductAssociation'",
    );
    expect(result.model).toContain(
      "    baseline = module 'Baseline' {\n      #generated\n      metadata {\n        cdkPath 'S/Baseline'\n      }\n\n      bucket = bucket 'Bucket' {",
    );
  });

  it("explains a ProductStack's element as a module of the elements below it, and the product's deploy relation", () => {
    const input = multiStackAssembly({
      S: {
        resources: {},
        productStacks: { Baseline: baseline },
        products: product([{ name: "v1", productStack: "Baseline" }]),
      },
    });
    expect(explainAssembly(input, ["s.baseline"])).toEqual([
      "module s.baseline",
      "  cdkPath: S/Baseline",
      "  elements (2):",
      "    s.baseline.bucket",
      "    s.baseline.topic",
    ]);
    expect(explainAssembly(input, ["product", "s.baseline"]).slice(0, 4)).toEqual([
      "relation s.product -[deploy]-> s.baseline",
      "  via: product",
      "  confidence: high",
      "  evidence:",
    ]);
  });

  it("reads a template that several products and versions load once, and draws it once", () => {
    const { files } = multiStackAssembly({
      S: {
        resources: {},
        productStacks: { Baseline: baseline },
        products: {
          ...product([{ name: "v1", productStack: "Baseline" }, { productStack: "Baseline" }]),
          Other: { path: "Other/Resource", versions: [{ productStack: "Baseline" }] },
        },
      },
    });
    const result = generate({ files });
    expect(result.warnings).toEqual([]);
    expect(result.model.match(/cdkPath 'S\/Baseline\/Bucket'/g)).toHaveLength(1);
  });

  it("warns once for each version whose template is not the current one of a ProductStack", () => {
    const result = generate(
      multiStackAssembly({
        S: {
          resources: {},
          productStacks: { Baseline: baseline },
          products: product([
            { name: "v2", productStack: "Baseline" },
            // A snapshot of an older version: it lacks the topic.
            { name: "v1", asset: { resources: { Bucket: baseline.resources.Bucket! } } },
            { url: "https://example.com/template.json" },
            // A template from a file: its resources have no construct paths.
            { name: "external", asset: { resources: { B: { type: "AWS::SQS::Queue" } } } },
          ]),
        },
      }),
    );
    expect(result.warnings).toEqual([
      `Service Catalog product S/Product version at index 2: ${NO_FILE}`,
      `Service Catalog product S/Product version external: ${NOT_CURRENT}`,
      `Service Catalog product S/Product version v1: ${NOT_CURRENT}`,
    ]);
    expect(result.model.match(/cdkPath 'S\/Baseline\/Bucket'/g)).toHaveLength(1);
    expect(result.model).not.toContain("AWS::SQS::Queue");
  });

  it.each<[string, TestStack["resources"]]>([
    [
      "a resource that is no longer in the ProductStack",
      { Old: { type: "AWS::SQS::Queue", path: "Baseline/Old/Resource" } },
    ],
    [
      "a resource renamed since",
      { Renamed: { type: "AWS::SNS::Topic", path: "Baseline/Topic/Resource" } },
    ],
    [
      "a resource at the ProductStack's own path",
      { Self: { type: "AWS::SQS::Queue", path: "Baseline" } },
    ],
    ["a resource of the stack itself", { Q: { type: "AWS::SQS::Queue", path: "Q/Resource" } }],
  ])("does not draw a template with %s", (_, extra) => {
    const current = Object.fromEntries(
      Object.entries(baseline.resources).map(([id, resource]) => [
        id,
        { ...resource, path: `Baseline/${resource.path}` },
      ]),
    );
    const { Topic: _topic, ...withoutTopic } = current;
    const result = generate(
      multiStackAssembly({
        S: {
          resources: { Q: { type: "AWS::SQS::Queue", path: "Q/Resource" } },
          productStacks: { Baseline: baseline },
          products: product([
            {
              name: "old",
              asset: { resources: { ...("Renamed" in extra ? withoutTopic : current), ...extra } },
            },
          ]),
        },
      }),
    );
    expect(result.warnings).toEqual([
      `Service Catalog product S/Product version old: ${NOT_CURRENT}`,
    ]);
    expect(result.model).not.toContain("S/Baseline");
  });

  it("draws only ProductStacks of the stack itself, not of a Stack inside it", () => {
    const result = generate(
      multiStackAssembly({
        S: {
          resources: {},
          fqns: { Child: "aws-cdk-lib.Stack" },
          productStacks: { "Child/Baseline": baseline },
          products: product([{ name: "v1", productStack: "Child/Baseline" }]),
        },
      }),
    );
    expect(result.warnings).toEqual([
      `Service Catalog product S/Product version v1: ${NOT_CURRENT}`,
    ]);
    expect(result.model).not.toContain("Baseline");
  });

  it("draws the first by file name of several templates with the current resources", () => {
    const logs: TestStack = {
      resources: {
        Bucket: { type: "AWS::S3::Bucket", path: "Bucket/Resource" },
        Logs: { type: "AWS::S3::Bucket", path: "Logs/Resource" },
      },
    };
    const logged = {
      resources: {
        Bucket: {
          type: "AWS::S3::Bucket",
          path: "Baseline/Bucket/Resource",
          properties: { LoggingConfiguration: { DestinationBucketName: { Ref: "Logs" } } },
        },
        Logs: { type: "AWS::S3::Bucket", path: "Baseline/Logs/Resource" },
      },
    };
    // `S.template.Baseline.product.template.json` sorts before `asset.<hash>.json`.
    for (const versions of [
      [{ asset: logged }, { productStack: "Baseline" }],
      [{ productStack: "Baseline" }, { asset: logged }],
    ]) {
      const result = generate(
        multiStackAssembly({
          S: { resources: {}, productStacks: { Baseline: logs }, products: product(versions) },
        }),
      );
      expect(result.warnings).toEqual([]);
      expect(result.model).toContain("cdkPath 'S/Baseline/Logs'");
      expect(result.model.match(/-\[\w+\]->.*/g)).toEqual(["-[deploy]-> baseline {"]);
      // Both versions deploy the ProductStack's current resources, so both are the relation's evidence.
      expect(result.model.match(/LoadTemplateFromURL/g)).toHaveLength(2);
    }
  });

  it("does not warn for a version whose template has the current resources of a ProductStack", () => {
    const result = generate(
      multiStackAssembly({
        S: {
          resources: {},
          productStacks: { Baseline: baseline },
          products: product([
            { name: "v2", productStack: "Baseline" },
            {
              name: "v1",
              asset: {
                resources: Object.fromEntries(
                  Object.entries(baseline.resources).map(([id, resource]) => [
                    id,
                    { ...resource, path: `Baseline/${resource.path}` },
                  ]),
                ),
              },
            },
          ]),
        },
      }),
    );
    expect(result.warnings).toEqual([]);
    expect(result.model.match(/cdkPath 'S\/Baseline\/Bucket'/g)).toHaveLength(1);
  });

  it("warns when the asset manifest names no file in the assembly for the version", () => {
    const input = multiStackAssembly({
      S: {
        resources: {},
        productStacks: { Baseline: baseline },
        products: product([{ name: "v1", productStack: "Baseline" }]),
      },
    });
    const files = input.files as Record<string, Json>;
    const assets = files["S.assets.json"] as {
      files: Record<string, { source: { path?: string; packaging?: string } }>;
    };
    const entry = Object.values(assets.files)[0] as (typeof assets.files)[string];
    const path = entry.source.path as string;
    const hash = Object.keys(assets.files)[0] as string;
    const warning = `Service Catalog product S/Product version v1: ${NO_FILE}`;
    for (const source of [
      { path: "/tmp/outside.json", packaging: "file" },
      { path: "../outside.json", packaging: "file" },
      { path: "", packaging: "file" },
      { path, packaging: "zip" },
      { packaging: "file" },
    ]) {
      entry.source = source;
      const result = generate({ files });
      expect(result.warnings).toEqual([warning]);
      expect(result.model).not.toContain("S/Baseline");
    }
    entry.source = { path };
    expect(generate({ files }).model).toContain("cdkPath 'S/Baseline/Bucket'");
    for (const entries of [
      { [hash]: null },
      { [hash]: "file" },
      { [hash]: { source: "file" } },
      "files",
    ]) {
      files["S.assets.json"] = { version: "55.0.0", files: entries };
      expect(generate({ files }).warnings).toEqual([warning]);
    }
  });

  it("warns for a version whose LoadTemplateFromURL is neither a string nor an Fn::Sub string", () => {
    const input = multiStackAssembly({
      S: {
        resources: {
          // Only products have versions.
          Other: {
            type: "Custom::Product",
            path: "Other/Resource",
            properties: {
              ProvisioningArtifactParameters: [{ Info: { LoadTemplateFromURL: "x" } }],
            },
          },
        },
        productStacks: { Baseline: baseline },
        // The construct of the product is `Resources`; only the last `/Resource` is dropped.
        products: {
          Product: { path: "Resources/Resource", versions: [{ productStack: "Baseline" }] },
        },
      },
    });
    const files = input.files as Record<string, Json>;
    const template = files["S.template.json"] as {
      Resources: { Product: { Properties: Record<string, Json> } };
    };
    const [current] = template.Resources.Product.Properties
      .ProvisioningArtifactParameters as Json[];
    const url = (
      (current as { Info: Record<string, Json> }).Info.LoadTemplateFromURL as {
        "Fn::Sub": string;
      }
    )["Fn::Sub"];
    template.Resources.Product.Properties.ProvisioningArtifactParameters = [
      { Info: { LoadTemplateFromURL: { "Fn::Join": ["", [url]] } } },
      { Info: {} },
      {},
      "v4",
      current as Json,
    ];
    const result = generate({ files });
    expect(result.warnings).toEqual(
      [0, 1, 2, 3].map(
        (index) => `Service Catalog product S/Resources version at index ${index}: ${NO_FILE}`,
      ),
    );
    expect(result.model).toContain("cdkPath 'S/Baseline/Bucket'");
    template.Resources.Product.Properties.ProvisioningArtifactParameters = { "Fn::If": [] };
    expect(generate({ files }).warnings).toEqual([]);
  });

  it("stops on an asset manifest artifact that names no file", () => {
    const input = multiStackAssembly({
      S: {
        resources: {},
        productStacks: { Baseline: baseline },
        products: product([{ productStack: "Baseline" }]),
      },
    });
    const manifest = input.files["manifest.json"] as { artifacts: Record<string, Json> };
    manifest.artifacts["S.assets"] = { type: "cdk:asset-manifest" };
    expect(() => generate(input)).toThrow(
      /^manifest\.json artifact S\.assets properties must be a JSON object\.\n/,
    );
    manifest.artifacts["S.assets"] = { type: "cdk:asset-manifest", properties: {} };
    expect(() => generate(input)).toThrow(
      /^manifest\.json artifact S\.assets properties\.file must be a non-empty string\.\n/,
    );
  });

  it("reads only the asset manifests among the artifacts that the stack depends on", () => {
    const input = multiStackAssembly({
      S: {
        resources: {},
        productStacks: { Baseline: baseline },
        products: product([{ name: "v1", productStack: "Baseline" }]),
      },
      T: { resources: { Q: { type: "AWS::SQS::Queue", path: "Q/Resource" } } },
    });
    const manifest = input.files["manifest.json"] as {
      artifacts: Record<string, { dependencies?: string[] }>;
    };
    (manifest.artifacts.S as { dependencies: string[] }).dependencies = ["T", "S.assets"];
    expect(generate(input).warnings).toEqual([]);
    (manifest.artifacts.S as { dependencies: string[] }).dependencies = ["T"];
    expect(generate(input).warnings).toEqual([
      `Service Catalog product S/Product version v1: ${NO_FILE}`,
    ]);
  });

  it("reads the asset manifest and product templates only when a version names an asset", () => {
    const input = multiStackAssembly({
      S: {
        resources: {},
        productStacks: { Baseline: baseline },
        products: product([{ productStack: "Baseline" }]),
      },
    });
    const files = { ...input.files } as Record<string, Json>;
    const read = () => Object.keys(collectFiles((file) => files[file] ?? null));
    const withoutAssets = ["manifest.json", "tree.json", "S.template.json"];
    expect(read()).toEqual([
      ...withoutAssets,
      "S.assets.json",
      "S.template.Baseline.product.template.json",
    ]);
    const template = files["S.template.json"] as { Resources: Record<string, Json> };
    const withProduct = (product: Json) => ({
      Resources: { ...template.Resources, Product: product },
    });
    files["S.template.json"] = withProduct({
      Type: "AWS::ServiceCatalog::CloudFormationProduct",
      Properties: {
        ProvisioningArtifactParameters: [
          { Info: { LoadTemplateFromURL: "https://example.com/t.json" } },
        ],
      },
    });
    expect(read()).toEqual(withoutAssets);
    files["S.template.json"] = withProduct({ Type: "AWS::SNS::Topic" });
    expect(read()).toEqual(withoutAssets);
  });

  it("does not resolve the stack template's logical ids to constructs below a ProductStack", () => {
    const input = multiStackAssembly({
      S: {
        resources: { Bucket: { type: "AWS::S3::Bucket" } },
        productStacks: { Zone: baseline },
        products: product([{ productStack: "Zone" }]),
      },
    });
    expect(() => generate(input)).toThrow(InputError);
    expect(() => generate(input)).toThrow(
      /^S\.template\.json resource Bucket has no aws:cdk:path metadata, and no construct in tree\.json has its logical id\.\n/,
    );
  });

  it("hands on a ProductStack's template without its exports", () => {
    const { files } = multiStackAssembly({
      S: {
        resources: {},
        productStacks: {
          Baseline: {
            resources: { Q: { type: "AWS::SQS::Queue", path: "Q/Resource" } },
            outputs: { O: { Value: { Ref: "Q" }, Export: { Name: "shared" } } },
          },
        },
        products: product([{ productStack: "Baseline" }]),
      },
    });
    const { stacks, tree } = readAssembly(files);
    const { templates } = withProducts(parseTree(tree), stacks[0] as StackInput);
    expect(templates.map(({ file, template }) => [file, template.exports])).toEqual([
      ["S.template.json", []],
      ["S.template.Baseline.product.template.json", []],
    ]);
  });

  it("does not count a product template's exports as exports of the assembly", () => {
    const queueExport = {
      O: { Value: { "Fn::GetAtt": ["Q", "Arn"] }, Export: { Name: "shared" } },
    };
    const result = generate(
      multiStackAssembly({
        Data: {
          resources: { Q: { type: "AWS::SQS::Queue", path: "Q/Resource" } },
          outputs: queueExport,
        },
        S: {
          resources: {
            Fn: { type: "AWS::Lambda::Function", path: "Fn/Resource" },
            M: {
              type: "AWS::Lambda::EventSourceMapping",
              path: "Fn/M/Resource",
              properties: {
                FunctionName: { Ref: "Fn" },
                EventSourceArn: { "Fn::ImportValue": "shared" },
              },
            },
          },
          productStacks: {
            Baseline: {
              resources: { Q: { type: "AWS::SQS::Queue", path: "Q/Resource" } },
              outputs: queueExport,
            },
          },
          products: product([{ productStack: "Baseline" }]),
        },
      }),
    );
    expect(result.warnings).toEqual([]);
    expect(result.model).toContain("\n  data.q -[trigger]-> s.fn {\n");
  });
});

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

class Baseline extends ProductStack {
  constructor(scope: Stack, id: string, withTopic: boolean) {
    super(scope, id);
    new Bucket(this, "Logs");
    if (withTopic) new Topic(this, "Alerts");
  }
}

/**
 * Synthesizes an app whose stack Sc has the products CDK users write: from a ProductStack (with
 * a history whose snapshot v1 lacks the topic), from a template file, and from a URL.
 */
function synthProducts(): string {
  const work = mkdtempSync(join(tmpdir(), "cdk-likec4-service-catalog-"));
  dirs.push(work);
  const snapshots = join(work, "snapshots");
  const external = join(work, "external.json");
  writeFileSync(external, JSON.stringify({ Resources: { B: { Type: "AWS::SQS::Queue" } } }));
  let outdir = "";
  for (const phase of [1, 2]) {
    outdir = join(work, `out-${phase}`);
    const app = new App({
      outdir,
      // ProductStacks get CDKMetadata, whose construct tree.json gives no logical id.
      analyticsReporting: true,
      context: { "aws:cdk:enable-path-metadata": true, "aws:cdk:enable-asset-metadata": true },
    });
    const stack = new Stack(app, "Sc");
    const history = new ProductStackHistory(stack, "History", {
      productStack: new Baseline(stack, "Baseline", phase === 2),
      currentVersionName: `v${phase}`,
      currentVersionLocked: true,
      directory: snapshots,
    });
    const versions: CloudFormationProductVersion[] = [history.currentVersion()];
    if (phase === 2) versions.push(history.versionFromSnapshot("v1"));
    const portfolio = new Portfolio(stack, "Portfolio", { displayName: "p", providerName: "o" });
    const products = [
      new CloudFormationProduct(stack, "Product", {
        productName: "p",
        owner: "o",
        productVersions: versions,
      }),
      new CloudFormationProduct(stack, "FromAsset", {
        productName: "a",
        owner: "o",
        productVersions: [{ cloudFormationTemplate: CloudFormationTemplate.fromAsset(external) }],
      }),
      new CloudFormationProduct(stack, "FromUrl", {
        productName: "u",
        owner: "o",
        productVersions: [
          { cloudFormationTemplate: CloudFormationTemplate.fromUrl("https://example.com/t.json") },
        ],
      }),
    ];
    for (const each of products) portfolio.addProduct(each);
    app.synth();
  }
  return outdir;
}

describe("Service Catalog products synthesized by CDK", () => {
  it("draws the current ProductStack template and warns for the snapshot, the file and the URL", () => {
    const result = generate(loadAssembly(synthProducts()));
    expect(result.model).toContain("        cdkPath 'Sc/Baseline/Logs'\n");
    expect(result.model).toContain("        cdkPath 'Sc/Baseline/Alerts'\n");
    expect(result.model).toContain("      icon aws:service-catalog\n");
    expect(result.model).not.toContain("AWS::SQS::Queue");
    expect(result.warnings).toEqual([
      `Service Catalog product Sc/FromAsset version at index 0: ${NOT_CURRENT}`,
      `Service Catalog product Sc/FromUrl version at index 0: ${NO_FILE}`,
      `Service Catalog product Sc/Product version v1: ${NOT_CURRENT}`,
    ]);
  });
});
