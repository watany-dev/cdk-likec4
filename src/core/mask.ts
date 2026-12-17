// 12 digits on their own, or followed by the 8-digit hex hash that ends a CDK logical id, where the hash
// can start with a digit (`Ingest123456789012` + `4069586C`).
const ACCOUNT_ID =
  /(?<![0-9])[0-9]{12}(?![0-9])|(?<![0-9])[0-9]{12}(?=[0-9A-F]{8}(?![A-Za-z0-9]))/g;

export function maskAccountIds(text: string): string {
  return text.replace(ACCOUNT_ID, "************");
}
