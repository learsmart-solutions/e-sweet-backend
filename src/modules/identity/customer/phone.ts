/**
 * A Nigerian mobile number in any common form (0803 123 4567, +234 803..., 234803..., with
 * spaces, dashes or brackets) as +234 and ten digits, or null. Mobile ranges only: 070, 080, 081,
 * 090 and 091.
 */
export const normaliseNigerianPhone = (input: string): string | null => {
  const compact = input.replace(/[\s\-()]/g, '');
  const match = /^(?:\+?2340?|0)([789][01]\d{8})$/.exec(compact);
  return match ? `+234${match[1]}` : null;
};
