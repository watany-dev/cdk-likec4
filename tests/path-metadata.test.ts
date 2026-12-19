import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App, CfnResource, RemovalPolicy, Stack } from "aws-cdk-lib";
import { Code, Function, Runtime } from "aws-cdk-lib/aws-lambda";
import { RetentionDays } from "aws-cdk-lib/aws-logs";
import { Bucket } from "aws-cdk-lib/aws-s3";
import {
  AwsCustomResource,
  AwsCustomResourcePolicy,
  PhysicalResourceId,
} from "aws-cdk-lib/custom-resources";
import { afterAll, describe, expect, it } from "vite-plus/test";
import { loadAssembly } from "../src/cli/load.js";
import { generate, InputError } from "../src/core/index.js";
import type { GenerateInput } from "../src/core/index.js";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function synth(pathMetadata: boolean, build: (stack: Stack) => void): GenerateInput {
  const outdir = mkdtempSync(join(tmpdir(), "cdk-likec4-path-metadata-"));
  dirs.push(outdir);
  const app = new App({
    outdir,
    analyticsReporting: false,
    context: {
      "aws:cdk:enable-path-metadata": pathMetadata,
      "aws:cdk:enable-asset-metadata": true,
    },
  });
  build(new Stack(app, "S"));
  app.synth();
  return loadAssembly(outdir);
}

// CDK writes a logical id to tree.json only for L1 classes, not for the plain CfnResource of a custom resource.
const STACKS: Record<string, (stack: Stack) => void> = {
  "a bucket": (stack) => new Bucket(stack, "B"),
  "a bucket that deletes its objects": (stack) =>
    new Bucket(stack, "B", { autoDeleteObjects: true, removalPolicy: RemovalPolicy.DESTROY }),
  "a function with log retention": (stack) =>
    new Function(stack, "F", {
      runtime: Runtime.NODEJS_22_X,
      handler: "index.handler",
      code: Code.fromInline("exports.handler = async () => {};"),
      logRetention: RetentionDays.ONE_DAY,
    }),
  "an AwsCustomResource": (stack) =>
    new AwsCustomResource(stack, "Lookup", {
      onUpdate: {
        service: "SSM",
        action: "getParameter",
        parameters: { Name: "/app/name" },
        physicalResourceId: PhysicalResourceId.of("name"),
      },
      policy: AwsCustomResourcePolicy.fromSdkCalls({
        resources: AwsCustomResourcePolicy.ANY_RESOURCE,
      }),
      installLatestAwsSdk: false,
    }),
};

describe("an assembly synthesized without path metadata", () => {
  it.each(Object.entries(STACKS))("draws %s as with path metadata", (_, build) => {
    expect(generate(synth(false, build))).toEqual(generate(synth(true, build)));
  });
  it("still stops on a CfnResource whose logical id is overridden", () => {
    const input = synth(false, (stack) => {
      new CfnResource(stack, "Topic", { type: "AWS::SNS::Topic" }).overrideLogicalId("Renamed");
    });
    expect(() => generate(input)).toThrow(InputError);
  });
});
