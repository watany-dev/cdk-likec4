/** The 1-based line where `a` and `b` first differ, or undefined when they are equal. */
export function firstDifferentLine(a: string, b: string): number | undefined {
  if (a === b) return undefined;
  const left = a.split("\n");
  const right = b.split("\n");
  let line = 0;
  while (left[line] === right[line]) line++;
  return line + 1;
}
