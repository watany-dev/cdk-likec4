import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App, Stack } from "aws-cdk-lib";
import { Repository } from "aws-cdk-lib/aws-ecr";
import { Role, ServicePrincipal } from "aws-cdk-lib/aws-iam";
import { Code, Function, Runtime } from "aws-cdk-lib/aws-lambda";
import { Bucket } from "aws-cdk-lib/aws-s3";
import { afterAll, describe, expect, it } from "vite-plus/test";
import { loadAssembly } from "../src/cli/load.js";
import { generate } from "../src/core/index.js";
import { BUILD_THE_ARN } from "../src/core/infer-iam.js";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const SUMMARY = (count: number) =>
  `References to CDK bootstrap resources (cdk-<qualifier>-assets-*, cdk-<qualifier>-container-assets-*) ` +
  `are not listed (${count}); those resources are in the bootstrap stack, in no stack of the app. ` +
  "Run with --verbose to list them.";

/**
 * Grants on the bootstrap bucket and container repository of `qualifier`, as deploy-time-build and
 * AgentCore do, to a role that a library construct creates and to the user's own role.
 */
function synthApp(qualifier: string, env?: { account: string; region: string }): string {
  const outdir = mkdtempSync(join(tmpdir(), "cdk-likec4-bootstrap-"));
  dirs.push(outdir);
  const app = new App({
    outdir,
    analyticsReporting: false,
    context: { "@aws-cdk/core:bootstrapQualifier": qualifier },
  });
  const stack = new Stack(app, "S", env === undefined ? {} : { env });
  const suffix = `${stack.account}-${stack.region}`;
  const assets = Bucket.fromBucketName(stack, "Assets", `cdk-${qualifier}-assets-${suffix}`);
  const images = Repository.fromRepositoryName(
    stack,
    "Images",
    `cdk-${qualifier}-container-assets-${suffix}`,
  );
  const fn = new Function(stack, "Fn", {
    runtime: Runtime.NODEJS_22_X,
    handler: "index.handler",
    code: Code.fromInline("exports.handler = async () => {};"),
  });
  assets.grantRead(fn);
  const own = new Role(stack, "Own", { assumedBy: new ServicePrincipal("lambda.amazonaws.com") });
  images.grantPull(own);
  new Function(stack, "Uses", {
    runtime: Runtime.NODEJS_22_X,
    handler: "index.handler",
    code: Code.fromInline("exports.handler = async () => {};"),
    role: own,
  });
  app.synth();
  return outdir;
}

const partitioned = (rest: string) => ({
  "Fn::Join": ["", ["arn:", { Ref: "AWS::Partition" }, rest]],
});
const notInStack = (id: string, rest: string) =>
  `IAM policy ${id}: resource ${JSON.stringify(partitioned(rest))} is not in this stack; no relation inferred. ${BUILD_THE_ARN}`;
const bootstrapLines = (lines: readonly string[]) =>
  lines.filter((line) => /cdk-[\w<>]+-(?:container-)?assets-/.test(line));

describe("references to CDK bootstrap resources", () => {
  for (const qualifier of ["hnb659fds", "custom1"])
    it(`are summed up in one line on any role, with the qualifier ${qualifier}`, () => {
      const env = { account: "123456789012", region: "ap-northeast-1" };
      const { warnings, unlisted } = generate(loadAssembly(synthApp(qualifier, env)));
      const suffix = "************-ap-northeast-1";
      expect(bootstrapLines(warnings)).toEqual([SUMMARY(3)]);
      expect(bootstrapLines(unlisted)).toEqual([
        notInStack("FnServiceRoleDefaultPolicyC6A839BF", `:s3:::cdk-${qualifier}-assets-${suffix}`),
        notInStack(
          "FnServiceRoleDefaultPolicyC6A839BF",
          `:s3:::cdk-${qualifier}-assets-${suffix}/*`,
        ),
        notInStack(
          "OwnDefaultPolicy498E40D6",
          `:ecr:ap-northeast-1:************:repository/cdk-${qualifier}-container-assets-${suffix}`,
        ),
      ]);
    });

  it("are summed up when the names take the account and region from pseudo parameters", () => {
    const { warnings, unlisted } = generate(loadAssembly(synthApp("custom1")));
    expect(bootstrapLines(warnings)).toEqual([SUMMARY(3)]);
    expect(bootstrapLines(unlisted)).toHaveLength(3);
  });

  it("are summed up in a region of the European Sovereign Cloud", () => {
    const env = { account: "123456789012", region: "eusc-de-east-1" };
    const { warnings, unlisted } = generate(loadAssembly(synthApp("hnb659fds", env)));
    expect(bootstrapLines(warnings)).toEqual([SUMMARY(3)]);
    expect(bootstrapLines(unlisted)).toHaveLength(3);
  });

  it("leave the other warnings as they were", () => {
    const env = { account: "123456789012", region: "ap-northeast-1" };
    const { warnings } = generate(loadAssembly(synthApp("custom1", env)));
    expect(warnings.filter((warning) => warning.startsWith("IAM policy"))).toEqual([]);
  });
});
