import { describe, expect, it } from "vite-plus/test";
import { parseTemplate, parseTree, stackLayout } from "../src/core/assembly.js";
import { extract } from "../src/core/extract.js";
import { fold } from "../src/core/fold.js";
import { inferIntegrations } from "../src/core/infer-integrations.js";
import { generate } from "../src/core/index.js";
import type { Json } from "../src/core/ir.js";
import { assembly } from "./helpers.js";
import type { TestResource } from "./helpers.js";

const arn = (id: string): Json => ({ "Fn::GetAtt": [id, "Arn"] });
const fn = (path: string): TestResource => ({ type: "AWS::Lambda::Function", path });
const lambdaUri = (id: string): Json => ({
  "Fn::Join": [
    "",
    [
      "arn:",
      { Ref: "AWS::Partition" },
      ":apigateway:",
      { Ref: "AWS::Region" },
      ":lambda:path/2015-03-31/functions/",
      arn(id),
      "/invocations",
    ],
  ],
});

function infer(resources: Record<string, TestResource>) {
  const input = assembly(resources);
  const template = parseTemplate(input.template, "t");
  const folded = fold(extract(stackLayout(input.manifest), parseTree(input.tree), template));
  return inferIntegrations(template, folded.absorbedBy);
}

const route = (from: string, to: string, ...evidence: string[]) => ({
  from,
  to,
  kind: "route",
  via: "integration",
  confidence: "high",
  evidence,
});

describe("integration inference", () => {
  it("points a REST API method from its API to the integration's function", () => {
    const { edges, warnings } = infer({
      Api: { type: "AWS::ApiGateway::RestApi", path: "Api/Resource" },
      Handler: fn("Handler/Resource"),
      Get: {
        type: "AWS::ApiGateway::Method",
        path: "Api/Default/GET/Resource",
        properties: {
          HttpMethod: "GET",
          RestApiId: { Ref: "Api" },
          ResourceId: { "Fn::GetAtt": ["Api", "RootResourceId"] },
          Integration: { Type: "AWS_PROXY", Uri: lambdaUri("Handler") },
        },
      },
    });
    expect(edges).toEqual([route("Api", "Handler", "Get: AWS::ApiGateway::Method")]);
    expect(warnings).toEqual([]);
  });

  it("points an HTTP API integration from its API to the IntegrationUri", () => {
    const { edges } = infer({
      HttpApi: { type: "AWS::ApiGatewayV2::Api", path: "HttpApi/Resource" },
      Handler: fn("Handler/Resource"),
      Integration: {
        type: "AWS::ApiGatewayV2::Integration",
        path: "HttpApi/GET--items/Integration/Resource",
        properties: {
          ApiId: { Ref: "HttpApi" },
          IntegrationType: "AWS_PROXY",
          IntegrationUri: arn("Handler"),
        },
      },
    });
    expect(edges).toEqual([
      route("HttpApi", "Handler", "Integration: AWS::ApiGatewayV2::Integration"),
    ]);
  });

  it("reads the request mapping when an AWS service integration's Uri names no resource", () => {
    const { edges, warnings } = infer({
      Api: { type: "AWS::ApiGateway::RestApi", path: "Api/Resource" },
      Orders: { type: "AWS::DynamoDB::Table", path: "Orders/Resource" },
      Put: {
        type: "AWS::ApiGateway::Method",
        path: "Api/Default/POST/Resource",
        properties: {
          RestApiId: { Ref: "Api" },
          Integration: {
            Type: "AWS",
            Uri: {
              "Fn::Join": [
                "",
                [
                  "arn:",
                  { Ref: "AWS::Partition" },
                  ":apigateway:us-east-1:dynamodb:action/PutItem",
                ],
              ],
            },
            RequestTemplates: {
              "application/json": {
                "Fn::Join": ["", ['{"TableName":"', { Ref: "Orders" }, '"}']],
              },
            },
          },
        },
      },
    });
    expect(edges).toEqual([route("Api", "Orders", "Put: AWS::ApiGateway::Method")]);
    expect(warnings).toEqual([]);
  });

  it("prefers the Uri over the request mapping when both name resources", () => {
    const { edges } = infer({
      Api: { type: "AWS::ApiGateway::RestApi", path: "Api/Resource" },
      Jobs: { type: "AWS::SQS::Queue", path: "Jobs/Resource" },
      Alerts: { type: "AWS::SNS::Topic", path: "Alerts/Resource" },
      Send: {
        type: "AWS::ApiGateway::Method",
        path: "Api/Default/POST/Resource",
        properties: {
          RestApiId: { Ref: "Api" },
          Integration: {
            Type: "AWS",
            Uri: {
              "Fn::Join": [
                "",
                ["arn:aws:apigateway:us-east-1:sqs:path/", { "Fn::GetAtt": ["Jobs", "QueueName"] }],
              ],
            },
            RequestTemplates: {
              "application/json": {
                "Fn::Join": ["", ["Action=SendMessage&Topic=", { Ref: "Alerts" }]],
              },
            },
          },
        },
      },
    });
    expect(edges).toEqual([route("Api", "Jobs", "Send: AWS::ApiGateway::Method")]);
  });

  it("reads RequestParameters of an HTTP API integration with a subtype", () => {
    const { edges } = infer({
      HttpApi: { type: "AWS::ApiGatewayV2::Api", path: "HttpApi/Resource" },
      Flow: { type: "AWS::StepFunctions::StateMachine", path: "Flow/Resource" },
      Start: {
        type: "AWS::ApiGatewayV2::Integration",
        path: "HttpApi/POST--start/Start/Resource",
        properties: {
          ApiId: { Ref: "HttpApi" },
          IntegrationType: "AWS_PROXY",
          IntegrationSubtype: "StepFunctions-StartExecution",
          IntegrationUri: null,
          RequestParameters: { StateMachineArn: { Ref: "Flow" }, Input: "$request.body" },
        },
      },
    });
    expect(edges).toEqual([route("HttpApi", "Flow", "Start: AWS::ApiGatewayV2::Integration")]);
  });

  it("points a CloudFront distribution at each origin's domain", () => {
    const { edges } = infer({
      Cdn: {
        type: "AWS::CloudFront::Distribution",
        path: "Cdn/Resource",
        properties: {
          DistributionConfig: {
            Origins: [
              { Id: "s3", DomainName: { "Fn::GetAtt": ["Site", "RegionalDomainName"] } },
              {
                Id: "url",
                DomainName: {
                  "Fn::Select": [
                    2,
                    { "Fn::Split": ["/", { "Fn::GetAtt": ["FnUrl", "FunctionUrl"] }] },
                  ],
                },
              },
            ],
          },
        },
      },
      Site: { type: "AWS::S3::Bucket", path: "Site/Resource" },
      Render: fn("Render/Resource"),
      FnUrl: { type: "AWS::Lambda::Url", path: "Render/FunctionUrl/Resource" },
    });
    expect(edges).toEqual([
      route("Cdn", "Site", "Cdn: AWS::CloudFront::Distribution"),
      route("Cdn", "Render", "Cdn: AWS::CloudFront::Distribution"),
    ]);
  });

  it("routes a load balancer through its listener and target group to the ECS service", () => {
    const { edges } = infer({
      Lb: { type: "AWS::ElasticLoadBalancingV2::LoadBalancer", path: "Lb/Resource" },
      Listener: {
        type: "AWS::ElasticLoadBalancingV2::Listener",
        path: "Lb/Http/Resource",
        properties: {
          LoadBalancerArn: { Ref: "Lb" },
          DefaultActions: [{ Type: "forward", TargetGroupArn: { Ref: "Tg" } }],
        },
      },
      Tg: { type: "AWS::ElasticLoadBalancingV2::TargetGroup", path: "Tg/Resource" },
      Service: {
        type: "AWS::ECS::Service",
        path: "Web/Service",
        properties: { LoadBalancers: [{ ContainerName: "web", TargetGroupArn: { Ref: "Tg" } }] },
      },
    });
    expect(edges).toEqual([
      route("Lb", "Tg", "Listener: AWS::ElasticLoadBalancingV2::Listener"),
      route("Tg", "Web/Service", "Service: AWS::ECS::Service"),
    ]);
  });

  it("follows weighted forwards and listener rules to their target groups", () => {
    const { edges } = infer({
      Lb: { type: "AWS::ElasticLoadBalancingV2::LoadBalancer", path: "Lb/Resource" },
      Listener: {
        type: "AWS::ElasticLoadBalancingV2::Listener",
        path: "Lb/Https/Resource",
        properties: {
          LoadBalancerArn: { Ref: "Lb" },
          DefaultActions: [
            {
              Type: "forward",
              ForwardConfig: { TargetGroups: [{ TargetGroupArn: { Ref: "Blue" }, Weight: 1 }] },
            },
          ],
        },
      },
      Rule: {
        type: "AWS::ElasticLoadBalancingV2::ListenerRule",
        path: "Lb/Https/Api/Resource",
        properties: {
          ListenerArn: { Ref: "Listener" },
          Actions: [
            { Type: "forward", TargetGroupArn: { Ref: "Green" } },
            {
              Type: "forward",
              ForwardConfig: { TargetGroups: [{ TargetGroupArn: { Ref: "Canary" } }] },
            },
          ],
        },
      },
      Blue: { type: "AWS::ElasticLoadBalancingV2::TargetGroup", path: "Blue/Resource" },
      Green: { type: "AWS::ElasticLoadBalancingV2::TargetGroup", path: "Green/Resource" },
      Canary: { type: "AWS::ElasticLoadBalancingV2::TargetGroup", path: "Canary/Resource" },
    });
    expect(edges).toEqual([
      route("Lb", "Blue", "Listener: AWS::ElasticLoadBalancingV2::Listener"),
      route("Lb", "Green", "Rule: AWS::ElasticLoadBalancingV2::ListenerRule"),
      route("Lb", "Canary", "Rule: AWS::ElasticLoadBalancingV2::ListenerRule"),
    ]);
  });

  it("points a target group at the functions it registers", () => {
    const { edges } = infer({
      Tg: {
        type: "AWS::ElasticLoadBalancingV2::TargetGroup",
        path: "Tg/Resource",
        properties: { TargetType: "lambda", Targets: [{ Id: arn("Handler") }] },
      },
      Handler: fn("Handler/Resource"),
    });
    expect(edges).toEqual([route("Tg", "Handler", "Tg: AWS::ElasticLoadBalancingV2::TargetGroup")]);
  });

  it("points a target group at the Auto Scaling groups registered with it", () => {
    const { edges } = infer({
      Tg: { type: "AWS::ElasticLoadBalancingV2::TargetGroup", path: "Tg/Resource" },
      Fleet: {
        type: "AWS::AutoScaling::AutoScalingGroup",
        path: "Fleet/ASG",
        properties: { MinSize: "1", MaxSize: "1", TargetGroupARNs: [{ Ref: "Tg" }] },
      },
    });
    expect(edges).toEqual([route("Tg", "Fleet/ASG", "Fleet: AWS::AutoScaling::AutoScalingGroup")]);
  });

  it("drops relations inside one element, as when the target group belongs to the load balancer", () => {
    const { edges } = infer({
      Lb: { type: "AWS::ElasticLoadBalancingV2::LoadBalancer", path: "Lb/Resource" },
      Listener: {
        type: "AWS::ElasticLoadBalancingV2::Listener",
        path: "Lb/Http/Resource",
        properties: {
          LoadBalancerArn: { Ref: "Lb" },
          DefaultActions: [{ Type: "forward", TargetGroupArn: { Ref: "Tg" } }],
        },
      },
      Tg: { type: "AWS::ElasticLoadBalancingV2::TargetGroup", path: "Lb/Http/Group/Resource" },
      Service: {
        type: "AWS::ECS::Service",
        path: "Service/Service",
        properties: { LoadBalancers: [{ TargetGroupArn: { Ref: "Tg" } }] },
      },
    });
    expect(edges).toEqual([route("Lb", "Service/Service", "Service: AWS::ECS::Service")]);
  });

  it("warns without echoing the value when the integration target is outside the stack", () => {
    const { edges, warnings } = infer({
      Api: { type: "AWS::ApiGateway::RestApi", path: "Api/Resource" },
      Proxy: {
        type: "AWS::ApiGateway::Method",
        path: "Api/Default/ANY/Resource",
        properties: {
          RestApiId: { Ref: "Api" },
          Integration: { Type: "HTTP_PROXY", Uri: "https://legacy.example.com/{proxy}" },
        },
      },
      Tg: {
        type: "AWS::ElasticLoadBalancingV2::TargetGroup",
        path: "Tg/Resource",
        properties: { TargetType: "ip", Targets: [{ Id: "10.0.0.12" }] },
      },
    });
    expect(edges).toEqual([]);
    expect(warnings).toEqual([
      "Integration Proxy (AWS::ApiGateway::Method): Integration is not in this stack; no relation inferred.",
      "Integration Tg (AWS::ElasticLoadBalancingV2::TargetGroup): Targets is not in this stack; no relation inferred.",
    ]);
    expect(warnings.join("\n")).not.toMatch(/example\.com|10\.0\.0\.12/);
  });

  it("stays silent for integrations that declare no target", () => {
    const { edges, warnings } = infer({
      Api: { type: "AWS::ApiGateway::RestApi", path: "Api/Resource" },
      Mock: {
        type: "AWS::ApiGateway::Method",
        path: "Api/Default/GET/Resource",
        properties: { RestApiId: { Ref: "Api" }, Integration: { Type: "MOCK" } },
      },
      Options: {
        type: "AWS::ApiGateway::Method",
        path: "Api/Default/OPTIONS/Resource",
        properties: {
          RestApiId: { Ref: "Api" },
          Integration: {
            Type: "MOCK",
            RequestTemplates: { "application/json": "{ statusCode: 200 }" },
          },
        },
      },
      Tg: { type: "AWS::ElasticLoadBalancingV2::TargetGroup", path: "Tg/Resource", properties: {} },
      Service: { type: "AWS::ECS::Service", path: "Service/Service", properties: {} },
      Redirect: {
        type: "AWS::ElasticLoadBalancingV2::Listener",
        path: "Tg/Redirect/Resource",
        properties: {
          LoadBalancerArn: "arn:aws:elasticloadbalancing:x",
          DefaultActions: [{ Type: "redirect", RedirectConfig: { Protocol: "HTTPS" } }],
        },
      },
    });
    expect(edges).toEqual([]);
    expect(warnings).toEqual([]);
  });
});

describe("integration and IAM relations together", () => {
  it("keeps one route relation when the API's role grants the same direction", () => {
    const { model, warnings } = generate(
      assembly({
        Api: { type: "AWS::ApiGateway::RestApi", path: "Api/Resource" },
        ApiRole: { type: "AWS::IAM::Role", path: "Api/SendRole/Resource" },
        ApiPolicy: {
          type: "AWS::IAM::Policy",
          path: "Api/SendRole/DefaultPolicy/Resource",
          properties: {
            Roles: [{ Ref: "ApiRole" }],
            PolicyDocument: {
              Statement: [{ Effect: "Allow", Action: "sqs:SendMessage", Resource: arn("Jobs") }],
            },
          },
        },
        Send: {
          type: "AWS::ApiGateway::Method",
          path: "Api/Default/POST/Resource",
          properties: {
            RestApiId: { Ref: "Api" },
            Integration: {
              Type: "AWS",
              Credentials: arn("ApiRole"),
              Uri: {
                "Fn::Join": [
                  "",
                  [
                    "arn:aws:apigateway:us-east-1:sqs:path/",
                    { Ref: "AWS::AccountId" },
                    "/",
                    { "Fn::GetAtt": ["Jobs", "QueueName"] },
                  ],
                ],
              },
            },
          },
        },
        Jobs: { type: "AWS::SQS::Queue", path: "Jobs/Resource" },
      }),
    );
    expect(model).toContain("api -[route]-> jobs {");
    expect(model).not.toContain("-[write]->");
    expect(warnings).toEqual([]);
  });
});
