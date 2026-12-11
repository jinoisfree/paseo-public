/** A full Git object ID: SHA-1 (40) or SHA-256 (64) lowercase hex, nothing else. */
export const FULL_OID = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;

export function isFullOid(value: string): boolean {
  return FULL_OID.test(value);
}
