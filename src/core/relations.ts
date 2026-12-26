import { compare } from "./compare.js";
import { joinKinds } from "./infer-iam.js";
import type { Edge } from "./ir.js";

const RANK: Readonly<Record<Edge["confidence"], number>> = { high: 0, medium: 1, low: 2 };
const rank = (edge: Edge) =>
  edge.via === "pipeline" && edge.kind === "uses" ? 3 : RANK[edge.confidence];

/**
 * Edges in priority order. Of each direction the first edge of the highest confidence wins, a
 * pipeline's build `uses` only when nothing else is left, and later edges of the same kind and
 * `via` add their evidence to it. IAM edges of the same confidence from different Stages join their
 * kinds too, as the actions of one Stage-free policy set would.
 */
export function onePerDirection(edges: readonly Edge[]): Edge[] {
  const taken = new Map<string, Edge>();
  const ranked = [...edges].sort((a, b) => rank(a) - rank(b));
  for (const edge of ranked) {
    const key = JSON.stringify([edge.from, edge.to]);
    const kept = taken.get(key);
    if (kept === undefined) taken.set(key, edge);
    else if (
      kept.via === edge.via &&
      (kept.kind === edge.kind || (edge.via === "iam" && kept.confidence === edge.confidence))
    )
      taken.set(key, {
        ...kept,
        kind: kept.kind === edge.kind ? kept.kind : joinKinds(kept.kind, edge.kind),
        evidence: [...new Set([...kept.evidence, ...edge.evidence])].sort(compare),
      });
  }
  return [...taken.values()];
}
