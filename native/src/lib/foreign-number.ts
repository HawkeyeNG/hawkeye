/**
 * Does what was typed look like a number from OUTSIDE Nigeria? By its form only:
 * the server alone knows which foreign numbers the owner has added (its guest
 * list), and nothing here says whether one is on it.
 *
 * It picks the sentence under the number box. A refused foreign number used to
 * be told "Enter a Nigerian mobile number", which hid the real fault from a
 * guest who had mistyped one digit (2026-12-23).
 *
 * Without a "+", ten digits starting 7, 8 or 9 are a Nigerian number typed
 * without its 0, as the server reads them. Twin of app/app.js looksForeign().
 */
export function looksForeign(raw: string): boolean {
  const s = String(raw ?? '').replace(/[^\d+]/g, '');
  if (/^(\+|00)[1-9]/.test(s)) return !/^(\+|00)234/.test(s);
  return s.length >= 10 && !/^(0|234)/.test(s) && !/^[789]\d{9}$/.test(s);
}
