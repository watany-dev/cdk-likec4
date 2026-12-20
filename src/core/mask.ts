// Every 12 digits in a row, from the left, may be an account ID. Neighbouring digits do not make them
// anything else: a construct id ending in a digit (`Ec2`), the digit CDK puts after it in a child's
// logical id, or the 8-digit hex hash that ends a CDK logical id (`Ingest123456789012` + `4069586C`).
const ACCOUNT_ID = /[0-9]{12}/g;

export function maskAccountIds(text: string): string {
  return text.replace(ACCOUNT_ID, "************");
}
