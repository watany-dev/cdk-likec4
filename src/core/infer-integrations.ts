import type { CfnResource, Template } from "./assembly.js";
import { at, inferFromEnds, namesStackResource, self } from "./infer-ends.js";
import type { End, Ends } from "./infer-ends.js";
import type { InferResult } from "./infer-iam.js";
import type { ConstructPath } from "./ir.js";

/**
 * AWS service integrations (`AwsIntegration`, `StepFunctionsRestApi`) build the Uri from pseudo
 * parameters only and name the queue, table or state machine in the request mapping instead.
 */
function restTarget(method: CfnResource): End {
  const uri = at(method, "Integration.Uri");
  if (namesStackResource(uri.values)) return uri;
  const request = at(method, "Integration.RequestTemplates");
  return namesStackResource(request.values) ? request : uri;
}

const INTEGRATIONS: Readonly<Record<string, Ends>> = {
  "AWS::ApiGateway::Method": (r) => [at(r, "RestApiId"), restTarget(r)],
  "AWS::ApiGatewayV2::Integration": (r) => [
    at(r, "ApiId"),
    at(r, "IntegrationUri", "RequestParameters"),
  ],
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
  "AWS::AutoScaling::AutoScalingGroup": (r) => [at(r, "TargetGroupARNs"), self(r)],
};

export function inferIntegrations(
  template: Template,
  absorbedBy: ReadonlyMap<string, ConstructPath>,
  hidden: ReadonlySet<string> = new Set(),
): InferResult {
  return inferFromEnds(
    INTEGRATIONS,
    { kind: "route", via: "integration", confidence: "high", warningSubject: "Integration" },
    template,
    absorbedBy,
    hidden,
  );
}
