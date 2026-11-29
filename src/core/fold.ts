import { InputError } from "./errors.js";
import { byId } from "./extract.js";
import type { CfnType, ConstructPath, Model, Node, ResourceNode } from "./ir.js";

export type LeafKind =
  | "function"
  | "database"
  | "bucket"
  | "queue"
  | "topic"
  | "api"
  | "service"
  | "workflow"
  | "resource";
export type GroupKind = "module" | "construct";

interface ElementBase {
  /** Normalized LikeC4 name, unique among siblings. */
  readonly name: string;
  readonly title: string;
  readonly cdkPath: ConstructPath;
}

export interface LeafElement extends ElementBase {
  readonly kind: LeafKind;
  /** Every resource absorbed into this element; the primary one first. */
  readonly resources: readonly [ResourceNode, ...ResourceNode[]];
}

export interface GroupElement extends ElementBase {
  readonly kind: GroupKind;
  /** Sorted by name. */
  readonly children: readonly Element[];
}

export type Element = LeafElement | GroupElement;

const KIND_BY_TYPE: Readonly<Record<string, LeafKind>> = {
  "AWS::Lambda::Function": "function",
  "AWS::DynamoDB::Table": "database",
  "AWS::S3::Bucket": "bucket",
  "AWS::SQS::Queue": "queue",
  "AWS::SNS::Topic": "topic",
  "AWS::Events::EventBus": "topic",
  "AWS::ECS::Service": "service",
  "AWS::StepFunctions::StateMachine": "workflow",
};
const KIND_BY_SERVICE: Readonly<Record<string, LeafKind>> = {
  "AWS::RDS": "database",
  "AWS::ApiGateway": "api",
  "AWS::ApiGatewayV2": "api",
};
const AUXILIARY_TYPES = new Set([
  "AWS::Logs::LogGroup",
  "AWS::Lambda::Permission",
  "AWS::CDK::Metadata",
]);
const AUXILIARY_PREFIXES = ["AWS::IAM::", "Custom::"];
const PRIMARY_IDS = new Set(["Resource", "Default"]);

export function kindOf(type: CfnType): LeafKind {
  const service = type.slice(0, type.lastIndexOf("::"));
  return KIND_BY_TYPE[type] ?? KIND_BY_SERVICE[service] ?? "resource";
}

/** Auxiliary resources never become elements on their own. */
export function isAuxiliary(type: CfnType): boolean {
  return AUXILIARY_TYPES.has(type) || AUXILIARY_PREFIXES.some((prefix) => type.startsWith(prefix));
}

/** Words LikeC4 1.61 rejects as element names. */
const RESERVED = new Set(
  (
    "and autoLayout border color deploymentNode description descriptionFile dynamic " +
    "dynamicPredicateGroup exclude extend extends false from global head icon iconColor " +
    "iconPosition iconSize icons import include includeAncestors instanceOf is it kind " +
    "likec4lib line link metadata multiple navigateTo not notation notes of opacity or order " +
    "padding predicate predicateGroup rank rgb rgba self shape size sizing specification style " +
    "styleGroup summary super tag tail technology textSize this title true variant view views " +
    "where with"
  ).split(" "),
);

function lowerHead(word: string): string {
  const upper = /^[A-Z]+/.exec(word)?.[0] ?? "";
  // Keep the last capital of an acronym that starts the next word: APIGateway -> apiGateway.
  const cut =
    upper.length > 1 && /^[a-z]/.test(word.slice(upper.length)) ? upper.length - 1 : upper.length;
  return word.slice(0, cut).toLowerCase() + word.slice(cut);
}

/** Construct id -> lowerCamelCase LikeC4 name. Returns "" when nothing is left. */
export function toElementName(constructId: string): string {
  const name = constructId
    .split(/[^A-Za-z0-9_]+/)
    .filter((word) => word !== "")
    .map((word, i) => (i === 0 ? lowerHead(word) : word[0]!.toUpperCase() + word.slice(1)))
    .join("");
  return /^[0-9]/.test(name) || RESERVED.has(name) ? `_${name}` : name;
}

function lastSegment(path: ConstructPath): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

function named(path: ConstructPath): ElementBase {
  const title = lastSegment(path);
  const name = toElementName(title);
  if (name === "")
    throw new InputError("empty-id", `construct id "${title}" at ${path} has no letters or digits`);
  return { name, title, cdkPath: path };
}

function sortedUnique(children: Element[], parent: string): Element[] {
  const sorted = children.sort((a, b) => byId(a.name, b.name));
  sorted.forEach((child, i) => {
    const next = sorted[i + 1];
    if (next?.name === child.name)
      throw new InputError(
        "id-collision",
        `${child.cdkPath} and ${next.cdkPath} both normalize to "${child.name}" under ${parent}`,
      );
  });
  return sorted;
}

/** Spec section 5, fold rules 1 and 3: one `module` element per stack, sorted by name. */
export function fold(model: Model): Element[] {
  const children = new Map<string, Node[]>();
  for (const node of model.nodes)
    if (node.level !== "stack")
      children.set(node.parent, [...(children.get(node.parent) ?? []), node]);
  const childrenOf = (node: Node) => children.get(node.id) ?? [];
  const resourcesUnder = (node: Node): ResourceNode[] =>
    childrenOf(node).flatMap((child) => [
      ...(child.level === "resource" ? [child] : []),
      ...resourcesUnder(child),
    ]);

  const build = (node: Node): Element | undefined => {
    // A resource outside any leaf stands for itself; a construct with a primary L1 is a leaf.
    const primary =
      node.level === "resource" && !isAuxiliary(node.cfnType)
        ? node
        : childrenOf(node).find(
            (child): child is ResourceNode =>
              child.level === "resource" &&
              PRIMARY_IDS.has(lastSegment(child.id)) &&
              !isAuxiliary(child.cfnType),
          );
    if (primary) {
      const rest = resourcesUnder(node).filter((resource) => resource !== primary);
      return { ...named(node.id), kind: kindOf(primary.cfnType), resources: [primary, ...rest] };
    }
    const elements = childrenOf(node).flatMap((child) => build(child) ?? []);
    if (elements.length === 0) return undefined;
    return { ...named(node.id), kind: "construct", children: sortedUnique(elements, node.id) };
  };

  const modules = model.nodes
    .filter((node) => node.level === "stack")
    .map((stack) => ({
      ...named(stack.id),
      kind: "module" as const,
      children: sortedUnique(
        childrenOf(stack).flatMap((child) => build(child) ?? []),
        stack.id,
      ),
    }));
  return sortedUnique(modules, "the app");
}
