/** Identifies saved replies made entirely of one repeated letter or digit. */
export function isRepeatedReply(content: string): boolean {
  return /^([A-Za-z0-9])\1{31,}$/.test(content.trim());
}
