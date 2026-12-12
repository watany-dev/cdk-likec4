/** Relations written in a generated `model.c4`, in file order. */
export function relations(model: string) {
  return [
    ...model.matchAll(
      /^ *(\S+) -\[(\w+)\]-> (\S+) \{\n *metadata \{\n *via '([^']*)'\n *confidence '([^']*)'\n((?: *evidence '[^']*'\n)+)/gm,
    ),
  ].map(([, from, kind, to, via, confidence, evidence]) => ({
    from,
    to,
    kind,
    via,
    confidence,
    evidence: [...(evidence as string).matchAll(/evidence '([^']*)'/g)].map((m) => m[1]),
  }));
}
