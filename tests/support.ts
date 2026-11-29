import { parseTemplate, parseTree } from "../src/core/assembly.js";
import { emit } from "../src/core/emit.js";
import { extract } from "../src/core/extract.js";
import type { ExtractInput } from "../src/core/extract.js";
import { fold } from "../src/core/fold.js";

/** A construct subtree: a string is an L1 resource of that CloudFormation type. */
export interface Spec {
  readonly [id: string]: Spec | string;
}

export interface RawAssembly {
  readonly stackPath: string;
  readonly tree: unknown;
  readonly template: { Resources: Record<string, unknown> };
}

/** Builds tree.json and template JSON shaped like `cdk synth` output. */
export function rawAssembly(stackId: string, spec: Spec): RawAssembly {
  const resources: Record<string, unknown> = {};
  const node = (id: string, path: string, value: Spec | string): unknown => {
    if (typeof value === "string") {
      resources[`L${Object.keys(resources).length}`] = {
        Type: value,
        Metadata: { "aws:cdk:path": path },
      };
      return { id, path, constructInfo: { fqn: "aws-cdk-lib.CfnResource" } };
    }
    return {
      id,
      path,
      constructInfo: { fqn: "constructs.Construct" },
      children: Object.fromEntries(
        Object.entries(value).map(([childId, child]) => [
          childId,
          node(childId, `${path}/${childId}`, child),
        ]),
      ),
    };
  };
  const stack = node(stackId, stackId, spec);
  return {
    stackPath: stackId,
    tree: {
      version: "tree-0.1",
      tree: {
        id: "App",
        path: "",
        children: { [stackId]: stack, Tree: { id: "Tree", path: "Tree" } },
      },
    },
    template: { Resources: resources },
  };
}

export function parsed(raw: RawAssembly): ExtractInput {
  return {
    tree: parseTree(raw.tree, "tree.json"),
    stackPath: raw.stackPath,
    template: parseTemplate(raw.template, "Stack.template.json"),
  };
}

export function generate(raw: RawAssembly): string {
  return emit(fold(extract(parsed(raw))));
}
