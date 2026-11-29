import { App } from "aws-cdk-lib";
import type { AppProps } from "aws-cdk-lib";
import { SampleStack } from "./sample-stack.js";

// Environment-agnostic: no account/region, lookups, assets, credentials or deployment.
export function buildApp(props: AppProps = {}): App {
  const app = new App({ analyticsReporting: false, ...props });
  new SampleStack(app, "CdkLikec4Sample", { project: "cdk-likec4", stage: "dev" });
  return app;
}
