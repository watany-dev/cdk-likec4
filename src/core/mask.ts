const ACCOUNT_ID = /(?<![0-9])[0-9]{12}(?![0-9])/g;

export function maskAccountIds(text: string): string {
  return text.replace(ACCOUNT_ID, "************");
}
