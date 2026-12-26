import { compare } from "./compare.js";
import { DEFAULT_CONFIG, CONFIDENCES } from "./config.js";
import type { Config } from "./config.js";
import { emit } from "./emit.js";
import type { Element } from "./fold.js";
import type { GenerateResult } from "./index.js";
import { kindFor, POLLERS } from "./infer-iam.js";
import type { VpcPlace } from "./infer-placement.js";
import { constructPath, isJsonObject, jsonOf } from "./ir.js";
import type { ConstructPath, Edge, Json } from "./ir.js";
import { maskAccountIds } from "./mask.js";
import { must } from "./must.js";
import { names } from "./naming.js";
import type { Names } from "./naming.js";
import { iconOf, kindOf } from "./registry.js";
import { onePerDirection } from "./relations.js";
import { PLACEMENTS, RELATION_RULES, roleOf } from "./terraform-rules.js";
import { expressionsAt, readPlan } from "./terraform-plan.js";
import type { Block, Plan } from "./terraform-plan.js";

/** The one LikeC4 module of a Terraform root module, which the plan gives no name. */
const ROOT = constructPath("terraform");
const POLICY_DOCUMENT = "aws_iam_policy_document";
const POLL_ACTIONS = new Set(
  Object.values(POLLERS).flatMap(({ actions }) => actions.map((action) => action.toLowerCase())),
);

const pathOf = (block: Block) => constructPath(`${ROOT}/${block.path}`);
const list = (value: Json | undefined): Json[] =>
  value === undefined || value === null ? [] : Array.isArray(value) ? value : [value];
const strings = (value: Json | undefined) => list(value).filter((each) => typeof each === "string");
const isAwsBlock = ({ type }: Block) => type.startsWith("aws_");

/** One reference from an attribute to an element. */
interface End {
  readonly element: Block;
  /** Whether the expression names it alone, not as one entry of a collection. */
  readonly alone: boolean;
  /** The attributes that name it. */
  readonly paths: readonly string[];
}

class Graph {
  readonly warnings = new Set<string>();
  readonly unlisted = new Set<string>();
  /** The element that each managed block is, or is a setting of. */
  private readonly owners = new Map<Block, Block>();
  readonly managed: readonly Block[];
  readonly plan: Plan;

  constructor(plan: Plan) {
    this.plan = plan;
    this.managed = plan.blocks.filter((block) => !block.data && isAwsBlock(block));
    const others = plan.blocks.filter((block) => !block.data && !isAwsBlock(block));
    if (others.length > 0)
      this.warnings.add(
        `Resources of providers other than aws are not drawn (${others.length}): ` +
          `${[...new Set(others.map(({ type }) => type))].sort(compare).join(", ")}.`,
      );
    for (const block of this.managed) {
      const owner = this.findOwner(block, new Set());
      if (owner !== undefined) this.owners.set(block, owner);
      else if ("attachTo" in roleOf(block.type))
        this.warnings.add(
          `${block.address}: its owner is not in the plan, or cannot be followed; not drawn.`,
        );
    }
  }

  private findOwner(block: Block, seen: Set<Block>): Block | undefined {
    const role = roleOf(block.type);
    if ("draw" in role) return block;
    if ("hide" in role || seen.has(block)) return undefined;
    seen.add(block);
    for (const next of this.refs(block, [role.attachTo]).keys()) {
      const owner = this.findOwner(next, seen);
      if (owner !== undefined) return owner;
    }
    return undefined;
  }

  ownerOf(block: Block): Block | undefined {
    return this.owners.get(block);
  }

  /** The blocks that the attributes refer to. */
  refs(block: Block, paths: readonly string[]): Map<Block, boolean> {
    const found = new Map<Block, boolean>();
    for (const path of paths)
      for (const expression of expressionsAt(block.expressions, path)) {
        const { blocks, locals } = this.plan.refs(block, expression);
        for (const [each, alone] of blocks) found.set(each, alone || found.get(each) === true);
        if (locals.length > 0)
          this.warnings.add(
            `${block.address}: ${path} refers to ${locals.join(", ")}; the plan JSON does not ` +
              "describe locals, so relations through them are missing.",
          );
      }
    return found;
  }

  /** The elements that the attributes refer to, or the block's own element without attributes. */
  ends(block: Block, paths: readonly string[]): End[] {
    const own = this.ownerOf(block);
    if (paths.length === 0) return own === undefined ? [] : [{ element: own, alone: true, paths }];
    const ends = new Map<Block, End>();
    for (const path of paths)
      for (const [each, alone] of this.refs(block, [path])) {
        const element = this.ownerOf(each);
        if (element === undefined) continue;
        const known = ends.get(element);
        ends.set(element, {
          element,
          alone: alone || known?.alone === true,
          paths: [...new Set([...(known?.paths ?? []), path])],
        });
      }
    return [...ends.values()];
  }
}

function edge(
  from: Block,
  to: Block,
  rest: Pick<Edge, "kind" | "via" | "confidence" | "evidence">,
): Edge {
  return { from: pathOf(from), to: pathOf(to), ...rest };
}

function ruleEdges(graph: Graph): Edge[] {
  return RELATION_RULES.flatMap((rule) =>
    graph.managed
      .filter(({ type }) => type === rule.type)
      .flatMap((block) =>
        graph.ends(block, rule.from).flatMap((from) =>
          graph.ends(block, rule.to).map((to) =>
            edge(from.element, to.element, {
              kind: rule.kind,
              via: rule.via,
              confidence: from.alone && to.alone ? (rule.confidence ?? "high") : "medium",
              evidence: [`${block.address}: ${[...from.paths, ...to.paths].join(", ")}`],
            }),
          ),
        ),
      ),
  );
}

/** Every attribute, at any depth, whose name matches, as a dotted path. */
function attributePaths(expressions: Json, name: RegExp, prefix = ""): string[] {
  if (Array.isArray(expressions))
    return [...new Set(expressions.flatMap((each) => attributePaths(each, name, prefix)))];
  if (!isJsonObject(expressions) || "references" in expressions || "constant_value" in expressions)
    return [];
  return Object.entries(expressions).flatMap(([key, value]) =>
    name.test(key) ? [prefix + key] : attributePaths(value, name, `${prefix}${key}.`),
  );
}

function keyEdges(graph: Graph): Edge[] {
  return graph.managed
    .filter(({ type }) => "draw" in roleOf(type) || type.startsWith("aws_s3_bucket_"))
    .flatMap((block) => {
      const from = graph.ownerOf(block);
      return from === undefined
        ? []
        : attributePaths(block.expressions, /kms/).flatMap((path) =>
            graph
              .ends(block, [path])
              .filter(({ element }) => element.type === "aws_kms_key")
              .map(({ element }) =>
                edge(from, element, {
                  kind: "uses",
                  via: "ref",
                  confidence: "high",
                  evidence: [`${block.address}: ${path}`],
                }),
              ),
          );
    });
}

interface Grant {
  readonly target: Block;
  /** None when the plan does not say which actions the policy allows on the target. */
  readonly actions: readonly string[] | undefined;
}

/** The statements of a policy whose text the plan knows, by the ARNs of the planned resources. */
function literalGrants(graph: Graph, block: Block, text: string): Grant[] {
  let document: Json;
  try {
    document = jsonOf(text);
  } catch {
    graph.warnings.add(`${block.address}: its policy is not JSON; no relation inferred.`);
    return [];
  }
  const byArn = new Map(
    graph.managed.flatMap((each) => {
      const element = graph.ownerOf(each);
      const { arn } = each.values;
      return typeof arn === "string" && element === each ? [[arn, element] as const] : [];
    }),
  );
  return list(isJsonObject(document) ? document.Statement : undefined)
    .filter(isJsonObject)
    .filter(({ Effect }) => Effect === "Allow")
    .flatMap(({ Action, Resource }) =>
      strings(Resource).flatMap((arn) => {
        const target = byArn.get(arn) ?? byArn.get(arn.replace(/\/.*$/, ""));
        if (target === undefined)
          graph.unlisted.add(
            `${block.address}: ${arn === "*" ? 'Resource "*"' : arn} names no element.`,
          );
        return target === undefined ? [] : [{ target, actions: strings(Action) }];
      }),
    );
}

function documentGrants(graph: Graph, document: Block, seen: Set<Block>): Grant[] {
  if (seen.has(document)) return [];
  seen.add(document);
  const { expressions, address } = document;
  const own = expressionsAt(expressions, "statement")
    .flatMap((statement) => list(statement))
    .filter(isJsonObject)
    .flatMap((statement): Grant[] => {
      const constant = (key: string) =>
        strings(expressionsAt(statement, `${key}.constant_value`)[0]);
      if (constant("effect")[0] === "Deny" || statement.not_actions !== undefined) return [];
      if (statement.not_resources !== undefined) return [];
      const actions = constant("actions");
      if (constant("resources").includes("*"))
        graph.unlisted.add(`${address}: resources "*" for ${actions.join(", ")} names no element.`);
      const { blocks, locals } = graph.plan.refs(document, statement.resources);
      if (locals.length > 0)
        graph.warnings.add(
          `${address}: resources refer to ${locals.join(", ")}; the plan JSON does not describe ` +
            "locals, so relations through them are missing.",
        );
      return [...blocks.keys()].flatMap((block) => {
        const target = graph.ownerOf(block);
        return target === undefined
          ? []
          : [{ target, actions: actions.length === 0 ? undefined : actions }];
      });
    });
  const sources = graph.refs(document, ["source_policy_documents", "override_policy_documents"]);
  return [
    ...own,
    ...[...sources.keys()]
      .filter(({ type }) => type === POLICY_DOCUMENT)
      .flatMap((source) => documentGrants(graph, source, seen)),
  ];
}

/** What the policy in `expression` allows; `text` is its planned value, when known. */
function policyGrants(
  graph: Graph,
  block: Block,
  path: string,
  text: Json | undefined,
): readonly Grant[] {
  const refs = [...graph.refs(block, [path]).keys()];
  const documents = refs.filter(({ data, type }) => data && type === POLICY_DOCUMENT);
  if (documents.length > 0)
    return documents.flatMap((document) => documentGrants(graph, document, new Set()));
  if (typeof text === "string") return literalGrants(graph, block, text);
  // `jsonencode` over an ARN that is not known yet: the plan lists what the policy refers to, but
  // neither its actions nor which statement names what.
  const targets = new Set(refs.flatMap((each) => graph.ownerOf(each) ?? []));
  if (targets.size > 0)
    graph.warnings.add(
      `${block.address}: the plan does not show the actions of a policy built with jsonencode ` +
        "before it is applied; its relations are drawn as uses, with confidence medium. " +
        "Write it as data.aws_iam_policy_document, or plan again after apply.",
    );
  return [...targets].map((target) => ({ target, actions: undefined }));
}

function iamEdges(graph: Graph, events: readonly Edge[]): Edge[] {
  const ofType = (type: string) => graph.managed.filter((block) => block.type === type);
  const rolesAt = (block: Block, path: string) =>
    [...graph.refs(block, [path]).keys()].filter(({ type }) => type === "aws_iam_role");

  const profileRoles = new Map(
    ofType("aws_iam_instance_profile").map((block) => [block, rolesAt(block, "role")]),
  );
  const principals = new Map<Block, Set<Block>>();
  for (const block of graph.managed) {
    const element = graph.ownerOf(block);
    if (element === undefined) continue;
    const paths = attributePaths(
      block.expressions,
      /^role$|_role$|(^|_)role_arn$|^iam_instance_profile$/,
    );
    for (const named of graph.refs(block, paths).keys())
      for (const role of profileRoles.get(named) ?? [named])
        if (role.type === "aws_iam_role")
          principals.set(role, (principals.get(role) ?? new Set()).add(element));
  }

  const held: { role: Block; policy: Block; grants: readonly Grant[] }[] = [];
  const hold = (roles: readonly Block[], policy: Block, path: string, text: Json | undefined) => {
    if (roles.length === 0) return;
    const grants = policyGrants(graph, policy, path, text);
    for (const role of roles) held.push({ role, policy, grants });
  };
  for (const block of ofType("aws_iam_role_policy"))
    hold(rolesAt(block, "role"), block, "policy", block.values.policy);
  for (const [type, path] of [
    ["aws_iam_role_policy_attachment", "role"],
    ["aws_iam_policy_attachment", "roles"],
  ] as const)
    for (const block of ofType(type))
      for (const policy of graph.refs(block, ["policy_arn"]).keys())
        if (policy.type === "aws_iam_policy")
          hold(rolesAt(block, path), policy, "policy", policy.values.policy);
  for (const role of ofType("aws_iam_role")) {
    const planned = list(role.values.inline_policy).filter(isJsonObject);
    // The planned text belongs to the expression only when there is one inline policy.
    hold(
      [role],
      role,
      "inline_policy.policy",
      planned.length === 1 ? planned[0]?.policy : undefined,
    );
  }

  const triggered = new Set(events.map(({ from, to }) => JSON.stringify([to, from])));
  return held.flatMap(({ role, policy, grants }) =>
    [...(principals.get(role) ?? [])].flatMap((from) => {
      const byTarget = new Map<Block, { actions: Set<string>; unknown: boolean }>();
      for (const { target, actions } of grants) {
        if (target === from) continue;
        // Reading what triggers it is the event source's own poller, drawn as the trigger.
        const isPolled = triggered.has(JSON.stringify([pathOf(from), pathOf(target)]));
        if (isPolled && actions === undefined) continue;
        const rest = actions?.filter(
          (action) => !(isPolled && POLL_ACTIONS.has(action.toLowerCase())),
        );
        if (rest?.length === 0) continue;
        const grant = byTarget.get(target) ?? { actions: new Set(), unknown: false };
        for (const action of rest ?? []) grant.actions.add(action);
        grant.unknown ||= rest === undefined;
        byTarget.set(target, grant);
      }
      return [...byTarget].map(([target, { actions, unknown }]) =>
        edge(from, target, {
          kind: kindFor(actions),
          via: "iam",
          confidence: unknown ? "medium" : "high",
          evidence: [
            `${policy.address}: ${[...actions].sort(compare).join(", ") || "actions not in the plan"}`,
          ],
        }),
      );
    }),
  );
}

function vpcPlaces(graph: Graph, elements: readonly Block[]): Map<ConstructPath, VpcPlace> {
  const places = new Map<ConstructPath, VpcPlace>();
  for (const block of elements) {
    const vpcs =
      block.type === "aws_vpc"
        ? [block]
        : graph
            .ends(block, PLACEMENTS)
            .map(({ element }) => element)
            .filter(({ type }) => type === "aws_vpc");
    const [vpc] = vpcs;
    if (vpc !== undefined && vpcs.length === 1)
      places.set(pathOf(block), { vpc: pathOf(vpc), tier: undefined });
  }
  return places;
}

/** Block names that say nothing on their own, as modules with one resource of a type use them. */
const GENERIC_NAMES = ["this", "main", "default"];

/**
 * Boxes titled by the block's name, since a long type would push the name out of the box; the type
 * moves to the description. A generic name gives way to its module's, or to the type.
 */
function titled(naming: Names, elements: readonly Block[]): Names {
  return {
    modules: naming.modules,
    elements: new Map(
      elements.map((block) => {
        const path = pathOf(block);
        const { id, title, description } = must(naming.elements.get(path));
        const own = GENERIC_NAMES.includes(block.name)
          ? (block.module.names.at(-1) ?? block.type.replace("aws_", ""))
          : block.name;
        return [
          path,
          {
            id,
            title: title ?? own,
            description: description ?? `${block.type}.${block.name}`,
          },
        ];
      }),
    ),
  };
}

/**
 * Generates `model.c4` from the JSON of a Terraform plan: one module, whose elements are the
 * resource blocks, framed by the module calls around them.
 */
export function generateFromPlan(
  plan: Json,
  file: string,
  config: Config = DEFAULT_CONFIG,
): GenerateResult {
  const graph = new Graph(readPlan(plan, file));
  const drawn = graph.managed.filter((block) => graph.ownerOf(block) === block);
  const types = new Map<Block, Set<string>>();
  for (const block of graph.managed) {
    const owner = graph.ownerOf(block);
    if (owner !== undefined)
      types.set(owner, (types.get(owner) ?? new Set<string>()).add(block.type));
  }
  const elements = drawn
    .map((block): Element => {
      const role = roleOf(block.type);
      const cfnType = ("draw" in role ? role.draw : undefined) ?? "";
      if (cfnType === "")
        graph.warnings.add(`${block.type} has no kind yet; it is drawn as a plain box.`);
      return {
        path: constructPath(block.path),
        primaryType: block.type,
        kind: kindOf(cfnType),
        icon: iconOf(cfnType),
        cfnTypes: [...must(types.get(block))].sort(compare),
      };
    })
    .sort((a, b) => compare(a.path, b.path));
  const rules = ruleEdges(graph);
  // In priority order: what IAM allows says more than an attribute that only names the target.
  const isRef = ({ via }: Edge) => via === "ref" || via === "env";
  const edges = [
    ...rules.filter((each) => !isRef(each)),
    ...iamEdges(
      graph,
      rules.filter(({ via }) => via === "event-source"),
    ),
    ...rules.filter(isRef),
    ...keyEdges(graph),
  ].filter(({ from, to }) => from !== to);
  const lowest = CONFIDENCES.indexOf(config.minConfidence);
  const relations = onePerDirection(edges).filter(
    ({ confidence }) => CONFIDENCES.indexOf(confidence) >= lowest,
  );
  const stacks = [{ stackPath: ROOT, elements }];
  const model = emit(
    stacks,
    relations,
    titled(names(stacks, config), drawn),
    [],
    vpcPlaces(graph, drawn),
    {
      path: "tfPath",
      types: "tfTypes",
    },
  );
  const sorted = (lines: Iterable<string>) => [...new Set([...lines].map(maskAccountIds))].sort();
  return {
    model: model.text,
    warnings: sorted([...model.warnings, ...graph.warnings]),
    unlisted: sorted(graph.unlisted),
  };
}
