/** 1-based line holding the first character where the texts differ, or undefined when equal. */
export function firstDifferentLine(a: string, b: string): number | undefined {
  if (a === b) return undefined;
  let at = 0;
  while (a[at] === b[at]) at++;
  return a.slice(0, at).split("\n").length;
}
