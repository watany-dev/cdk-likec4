/** Golden-test sample apps. Each one is defined in-process and synthesized without AWS access. */
import { App } from "aws-cdk-lib";
import { defineApp as apiLambdaDynamodb } from "./api-lambda-dynamodb/app.js";
import { defineApp as auditDetection } from "./audit-detection/app.js";
import { defineApp as artifactStore } from "./artifact-store/app.js";
import { defineApp as cdnWaf } from "./cdn-waf/app.js";
import { defineApp as customResources } from "./custom-resources/app.js";
import { defineApp as databases } from "./databases/app.js";
import { defineApp as ec2Autoscaling } from "./ec2-autoscaling/app.js";
import { defineApp as ecsFargate } from "./ecs-fargate/app.js";
import { defineApp as eventDriven } from "./event-driven/app.js";
import { defineApp as generativeAi } from "./generative-ai/app.js";
import { defineApp as multiStack } from "./multi-stack/app.js";
import { defineApp as serviceCatalog } from "./service-catalog/app.js";
import { defineApp as stageNested } from "./stage-nested/app.js";
import { defineApp as stageVariants } from "./stage-variants/app.js";

export const FIXTURES = {
  "api-lambda-dynamodb": apiLambdaDynamodb,
  "artifact-store": artifactStore,
  "audit-detection": auditDetection,
  "cdn-waf": cdnWaf,
  "custom-resources": customResources,
  databases,
  "ec2-autoscaling": ec2Autoscaling,
  "ecs-fargate": ecsFargate,
  "event-driven": eventDriven,
  "generative-ai": generativeAi,
  "multi-stack": multiStack,
  "service-catalog": serviceCatalog,
  "stage-nested": stageNested,
  "stage-variants": stageVariants,
} as const satisfies Record<string, (app: App) => void>;

export type FixtureName = keyof typeof FIXTURES;

export const FIXTURE_NAMES = Object.keys(FIXTURES).sort() as FixtureName[];

/**
 * Synthesizes a fixture into `outdir`. An App created in code does not write `aws:cdk:path` and
 * `aws:asset:path` metadata unless `aws:cdk:enable-path-metadata` and
 * `aws:cdk:enable-asset-metadata` are set; the CDK CLI sets both by default.
 */
export function synthFixture(name: FixtureName, outdir: string): void {
  const app = new App({
    outdir,
    analyticsReporting: false,
    context: {
      "@aws-cdk/core:checkSecretUsage": true,
      "aws:cdk:enable-path-metadata": true,
      "aws:cdk:enable-asset-metadata": true,
    },
  });
  FIXTURES[name](app);
  app.synth();
}

/** Entry point for the CDK CLI (`cdk.json`): FIXTURE selects the app, default artifact-store. */
export function defineCliApp(): void {
  const name = (process.env.FIXTURE ?? "artifact-store") as FixtureName;
  const define = FIXTURES[name] as ((app: App) => void) | undefined;
  if (define === undefined)
    throw new Error(`Unknown FIXTURE ${name}; use one of ${FIXTURE_NAMES.join(", ")}`);
  const app = new App({ analyticsReporting: false });
  define(app);
  app.synth();
}
