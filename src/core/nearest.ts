import { compare } from "./compare.js";
import { must } from "./must.js";

function caseInsensitiveLevenshtein(a: string, b: string): number {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  let row = Array.from({ length: y.length + 1 }, (_, j) => j);
  for (let i = 1; i <= x.length; i++) {
    const next = [i];
    for (let j = 1; j <= y.length; j++)
      next.push(
        Math.min(
          must(row[j]) + 1,
          must(next[j - 1]) + 1,
          must(row[j - 1]) + (x[i - 1] === y[j - 1] ? 0 : 1),
        ),
      );
    row = next;
  }
  return must(row[y.length]);
}

const tail = (name: string) =>
  name.slice(Math.max(name.lastIndexOf("."), name.lastIndexOf("/")) + 1);

export function nearest(query: string, names: readonly string[]): string[] {
  const lower = query.toLowerCase();
  const limit = Math.max(2, Math.floor(tail(query).length / 3));
  return [...new Set(names)]
    .map((name) => {
      const contains = name.toLowerCase().includes(lower);
      const score = contains
        ? 0
        : Math.min(
            caseInsensitiveLevenshtein(query, name),
            caseInsensitiveLevenshtein(tail(query), tail(name)),
          );
      return { name, score, contains };
    })
    .filter(({ score, contains }) => contains || score <= limit)
    .sort((a, b) => a.score - b.score || compare(a.name, b.name))
    .slice(0, 5)
    .map(({ name }) => name);
}

export function keyLines(prefix: string, keys: readonly string[], names: readonly string[]) {
  return [...keys].sort().map((key) => {
    const near = nearest(key, names);
    return `  ${prefix}${JSON.stringify(key)}${near.length === 0 ? "" : ` (did you mean: ${near.join(", ")}?)`}`;
  });
}
