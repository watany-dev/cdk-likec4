import type { Template } from "./assembly.js";
import { at, inferFromEnds, self } from "./infer-events.js";
import type { Ends } from "./infer-events.js";
import type { InferResult } from "./infer-iam.js";
import type { ConstructPath } from "./ir.js";

/** Routing side → the target it forwards requests to, per CloudFormation type. */
const INTEGRATIONS: Readonly<Record<string, Ends>> = {
  "AWS::ApiGateway::Method": (r) => [at(r, "RestApiId"), at(r, "Integration.Uri")],
  "AWS::ApiGatewayV2::Integration": (r) => [at(r, "ApiId"), at(r, "IntegrationUri")],
  "AWS::CloudFront::Distribution": (r) => [self(r), at(r, "DistributionConfig.Origins.DomainName")],
  "AWS::ElasticLoadBalancingV2::Listener": (r) => [
    at(r, "LoadBalancerArn"),
    at(
      r,
      "DefaultActions.TargetGroupArn",
      "DefaultActions.ForwardConfig.TargetGroups.TargetGroupArn",
    ),
  ],
  "AWS::ElasticLoadBalancingV2::ListenerRule": (r) => [
    at(r, "ListenerArn"),
    at(r, "Actions.TargetGroupArn", "Actions.ForwardConfig.TargetGroups.TargetGroupArn"),
  ],
  "AWS::ElasticLoadBalancingV2::TargetGroup": (r) => [self(r), at(r, "Targets.Id")],
  "AWS::ECS::Service": (r) => [at(r, "LoadBalancers.TargetGroupArn"), self(r)],
};

export function inferIntegrations(
  template: Template,
  absorbedBy: ReadonlyMap<string, ConstructPath>,
): InferResult {
  return inferFromEnds(
    INTEGRATIONS,
    { kind: "route", via: "integration", label: "Integration" },
    template,
    absorbedBy,
  );
}
