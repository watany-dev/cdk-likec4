/** Lookup tables from spec §5. Patterns are exact types or a prefix ending in `*`. */

export type ElementKind =
  | "function"
  | "database"
  | "bucket"
  | "queue"
  | "topic"
  | "api"
  | "service"
  | "workflow"
  | "resource";

type Rule<T> = readonly [pattern: string, value: T];

/** First matching rule wins; `resource` is the fallback. */
export const KIND_RULES: readonly Rule<ElementKind>[] = [
  ["AWS::Lambda::Function", "function"],
  ["AWS::DynamoDB::Table", "database"],
  ["AWS::RDS::*", "database"],
  ["AWS::S3::Bucket", "bucket"],
  ["AWS::SQS::Queue", "queue"],
  ["AWS::SNS::Topic", "topic"],
  ["AWS::Events::EventBus", "topic"],
  ["AWS::ApiGateway::*", "api"],
  ["AWS::ApiGatewayV2::*", "api"],
  ["AWS::ECS::Service", "service"],
  ["AWS::StepFunctions::StateMachine", "workflow"],
];

/** Auxiliary types never become elements on their own (fold rule 3). */
export const AUXILIARY_TYPES: readonly string[] = [
  "AWS::IAM::*",
  "AWS::Logs::LogGroup",
  "AWS::Lambda::Permission",
  "AWS::CDK::Metadata",
  "Custom::*",
];

export function matches(pattern: string, type: string): boolean {
  return pattern.endsWith("*") ? type.startsWith(pattern.slice(0, -1)) : type === pattern;
}

export function kindOf(type: string): ElementKind {
  return KIND_RULES.find(([pattern]) => matches(pattern, type))?.[1] ?? "resource";
}

export function isAuxiliary(type: string): boolean {
  return AUXILIARY_TYPES.some((pattern) => matches(pattern, type));
}
