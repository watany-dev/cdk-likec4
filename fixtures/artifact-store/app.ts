import type { App } from "aws-cdk-lib";
import { SampleStack } from "./sample-stack.js";

// Environment-agnostic: no account/region, lookups, assets, credentials or deployment.
export function defineApp(app: App): void {
  new SampleStack(app, "CdkLikec4Sample", { project: "cdk-likec4", stage: "dev" });
}
