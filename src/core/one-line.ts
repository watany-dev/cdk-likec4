export function oneLine(message: string): string {
  const lines = message
    .split(/[\r\n]/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  return lines.length > 1 ? `${lines[0]} ... ${lines.at(-1)}` : (lines[0] ?? "");
}
