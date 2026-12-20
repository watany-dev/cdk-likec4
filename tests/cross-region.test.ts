import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App, NestedStack, Stack, Stage } from "aws-cdk-lib";
import type { Construct } from "constructs";
import { Distribution } from "aws-cdk-lib/aws-cloudfront";
import { FunctionUrlOrigin } from "aws-cdk-lib/aws-cloudfront-origins";
import { Code, Function, FunctionUrlAuthType, Runtime } from "aws-cdk-lib/aws-lambda";
import {
  Canary,
  Code as CanaryCode,
  Runtime as CanaryRuntime,
  Test,
} from "aws-cdk-lib/aws-synthetics";
import { afterAll, describe, expect, it } from "vite-plus/test";
import { loadAssembly } from "../src/cli/load.js";
import { generate } from "../src/core/index.js";
import type { Json } from "../src/core/ir.js";
import { multiStackAssembly, logicalPart } from "./helpers.js";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/**
 * An app in two regions, as CDK synthesizes `crossRegionReferences`: SSM parameters, no exports.
 * With `stages`, the same stacks in each Stage, all with the same stack names, so every Stage
 * writes the same SSM paths. The canary sits in a nested stack, whose reader CDK puts in the parent.
 */
function synthCrossRegion(stages: readonly string[] = []): string {
  const outdir = mkdtempSync(join(tmpdir(), "cdk-likec4-cross-region-"));
  dirs.push(outdir);
  const app = new App({
    outdir,
    analyticsReporting: false,
    context: { "aws:cdk:enable-path-metadata": true, "aws:cdk:enable-asset-metadata": true },
  });
  for (const scope of stages.length === 0 ? [app] : stages.map((name) => new Stage(app, name)))
    defineStacks(scope);
  app.synth();
  return outdir;
}

function defineStacks(app: Construct): void {
  const props = (stackName: string, region: string) => ({
    stackName,
    env: { region },
    crossRegionReferences: true,
  });
  const origin = new Stack(app, "Origin", props("Origin", "ap-northeast-1"));
  const site = new Function(origin, "Site", {
    runtime: Runtime.NODEJS_22_X,
    handler: "index.handler",
    code: Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: '' });"),
  });
  const url = site.addFunctionUrl({ authType: FunctionUrlAuthType.NONE });
  const edge = new Stack(app, "Edge", props("Edge", "us-east-1"));
  const cdn = new Distribution(edge, "Cdn", {
    defaultBehavior: { origin: new FunctionUrlOrigin(url) },
  });
  const watch = new Stack(app, "Watch", props("Watch", "ap-northeast-1"));
  new Canary(new NestedStack(watch, "Checks"), "Probe", {
    runtime: CanaryRuntime.SYNTHETICS_NODEJS_PUPPETEER_9_1,
    test: Test.custom({
      code: CanaryCode.fromInline("exports.handler = async () => {};"),
      handler: "index.handler",
    }),
    environmentVariables: { TARGETHOST: cdn.distributionDomainName },
  });
}

const crossArrows = (model: string) => model.match(/^ {2}\S+ -\[\w+\]-> \S+ \{$/gm) ?? [];

describe("crossRegionReferences", () => {
  it("resolves the reader's attributes to the elements the writer in the other region names", () => {
    const { model, warnings, unlisted } = generate(loadAssembly(synthCrossRegion()));
    // The canary's own policy grants on `*` and log groups by name; nothing else is unresolved.
    expect(warnings.filter((warning) => !warning.includes("/canaryPolicy:"))).toEqual([
      expect.stringMatching(
        /^IAM warnings on statements that name no specific resource are not listed \(2\)/,
      ),
    ]);
    expect(unlisted.every((warning) => warning.includes("/canaryPolicy:"))).toBe(true);
    expect(crossArrows(model)).toEqual([
      "  edge.cdn -[route]-> origin.site {",
      "  watch.checksProbe -[uses]-> edge.cdn {",
    ]);
    expect(model).toContain(
      "  watch.checksProbe -[uses]-> edge.cdn {\n    metadata {\n      via 'env'\n" +
        "      confidence 'medium'\n      evidence 'ProbeB22986FB: AWS::Synthetics::Canary'\n    }\n  }\n",
    );
  });

  it("resolves a path that every Stage writes within the reader's Stage, giving the same diagram as without Stages", () => {
    const plain = generate(loadAssembly(synthCrossRegion()));
    const staged = generate(loadAssembly(synthCrossRegion(["Dev", "Prod"])));
    expect(logicalPart(staged.model)).toBe(logicalPart(plain.model));
    expect(staged.warnings).toEqual(plain.warnings);
  });

  it("warns as for any reference outside the stack when no writer, or more than one, has the path", () => {
    const path = "/cdk/exports/Edge/Originapnortheast1FnGetAttSiteUrl";
    const twice = "/cdk/exports/Edge/Twice";
    const writer = (exports: Record<string, Json>) => ({
      type: "Custom::CrossRegionExportWriter",
      path: "ExportsWriteruseast1/Resource/Default",
      properties: { WriterProps: { region: "us-east-1", exports } },
    });
    const origin = (id: string, domain: Json) => ({
      type: "AWS::CloudFront::Distribution",
      path: `${id}/Resource`,
      properties: { DistributionConfig: { Origins: [{ Id: "o", DomainName: domain }] } },
    });
    const reader = (attribute: string): Json => ({
      "Fn::GetAtt": ["ExportsReader8B249524", attribute],
    });
    const site = { type: "AWS::Lambda::Function", path: "Site/Resource" };
    const { model, warnings } = generate(
      multiStackAssembly({
        Origin: {
          resources: { Site: site, Writer: writer({ [twice]: { "Fn::GetAtt": ["Site", "Arn"] } }) },
        },
        Other: {
          resources: { Site: site, Writer: writer({ [twice]: { "Fn::GetAtt": ["Site", "Arn"] } }) },
        },
        Edge: {
          resources: { Cdn: origin("Cdn", reader(path)), Cdn2: origin("Cdn2", reader(twice)) },
        },
      }),
    );
    expect(crossArrows(model)).toEqual([]);
    expect(warnings).toEqual([
      "Integration Cdn (AWS::CloudFront::Distribution): DistributionConfig.Origins.DomainName is not in this stack; no relation inferred.",
      "Integration Cdn2 (AWS::CloudFront::Distribution): DistributionConfig.Origins.DomainName is not in this stack; no relation inferred.",
    ]);
  });
});
