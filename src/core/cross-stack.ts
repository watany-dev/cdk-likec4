import type { CfnResource, StackInput, Template } from "./assembly.js";
import { compare } from "./emit.js";
import type { Folded } from "./fold.js";
import { importKey, outputKey, referencedIds } from "./infer-iam.js";
import { constructPath, isJsonObject } from "./ir.js";
import type { ConstructPath, Json, Model } from "./ir.js";

export interface FoldedStack {
  readonly stack: StackInput;
  readonly model: Model;
  readonly folded: Folded;
}

export interface ResolvedTemplate {
  readonly template: Template;
  /** Reference → full construct path of the element that inference attaches relations to. */
  readonly absorbedBy: ReadonlyMap<string, ConstructPath>;
}

type Refs = ReadonlyMap<string, ConstructPath>;

/** The element that `value` names through `refs`, when it names exactly one. */
function only(value: Json | undefined, refs: Refs): ConstructPath | undefined {
  const elements = new Set(
    referencedIds(value)
      .map((id) => refs.get(id))
      .filter((element) => element !== undefined),
  );
  return elements.size === 1 ? [...elements][0] : undefined;
}

function sameRefs(a: ReadonlyMap<string, Refs>, b: ReadonlyMap<string, Refs>): boolean {
  const text = (refs: ReadonlyMap<string, Refs>) =>
    JSON.stringify(
      [...refs].map(([file, each]) => [file, [...each].sort(([x], [y]) => compare(x, y))]),
    );
  return text(a) === text(b);
}

/**
 * Each template resolves its own logical ids. A reference that crosses templates resolves when its
 * value names exactly one element through what is resolved so far (`AWS::Region` and other pseudo
 * parameters name none):
 * - the `importKey` of an export name that exactly one export in the assembly has, to its value;
 * - a nested stack's parameter, to the value its parent passes in `Parameters`;
 * - the `outputKey` of a parent's `Fn::GetAtt` of a nested stack's output, to the output's value.
 * Chains, such as one nested stack's output passed to a sibling's parameter, resolve by repeating
 * until nothing changes. Every other reference stays unresolved.
 */
export function resolveStacks(stacks: readonly FoldedStack[]): ResolvedTemplate[] {
  const templates = stacks.flatMap(({ stack, model, folded }) =>
    stack.templates.map((each) => ({
      ...each,
      local: new Map(
        model.nodes.flatMap((node) => {
          const element = folded.absorbedBy.get(node.id);
          return node.templateFile === each.file && element !== undefined
            ? [[node.logicalId as string, constructPath(`${folded.stackPath}/${element}`)] as const]
            : [];
        }),
      ),
    })),
  );
  type Unit = (typeof templates)[number];
  const byFile = new Map(templates.map((each) => [each.file, each]));
  const exportCount = new Map<string, number>();
  for (const { template } of templates)
    for (const [name] of template.exports) exportCount.set(name, (exportCount.get(name) ?? 0) + 1);

  let derived = new Map<string, Refs>();
  const refsOf = (file: string): Refs =>
    new Map([...(byFile.get(file) as Unit).local, ...(derived.get(file) ?? [])]);
  for (;;) {
    const next = new Map(templates.map(({ file }) => [file, new Map<string, ConstructPath>()]));
    const into = (file: string) => next.get(file) as Map<string, ConstructPath>;
    const imports = new Map<string, ConstructPath>();
    for (const { file, template, parent } of templates) {
      const refs = refsOf(file);
      for (const [name, value] of template.exports) {
        const element = exportCount.get(name) === 1 ? only(value, refs) : undefined;
        if (element !== undefined) imports.set(importKey(name), element);
      }
      if (parent === undefined) continue;
      const parentRefs = refsOf(parent.file);
      // `nestedStacks` comes from the parent's resources, so the parent has this one.
      const { properties } = (byFile.get(parent.file) as Unit).template.resources.find(
        ({ logicalId }) => logicalId === parent.logicalId,
      ) as CfnResource;
      const parameters = properties.Parameters;
      for (const [name, value] of Object.entries(isJsonObject(parameters) ? parameters : {})) {
        const element = only(value, parentRefs);
        if (element !== undefined) into(file).set(name, element);
      }
      for (const [key, value] of template.outputs) {
        const element = only(value, refs);
        if (element !== undefined) into(parent.file).set(outputKey(parent.logicalId, key), element);
      }
    }
    for (const refs of next.values()) for (const entry of imports) refs.set(...entry);
    if (sameRefs(next, derived)) break;
    derived = next;
  }
  return templates.map(({ file, template }) => ({ template, absorbedBy: refsOf(file) }));
}
