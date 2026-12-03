/** US state abbreviations → names (locations, Google Jobs search locations). */
export const STATE_NAMES: Record<string, string> = {
  AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California', CO: 'Colorado', CT: 'Connecticut', DE: 'Delaware',
  DC: 'District of Columbia', FL: 'Florida', GA: 'Georgia', HI: 'Hawaii', ID: 'Idaho', IL: 'Illinois', IN: 'Indiana', IA: 'Iowa',
  KS: 'Kansas', KY: 'Kentucky', LA: 'Louisiana', ME: 'Maine', MD: 'Maryland', MA: 'Massachusetts', MI: 'Michigan', MN: 'Minnesota',
  MS: 'Mississippi', MO: 'Missouri', MT: 'Montana', NE: 'Nebraska', NV: 'Nevada', NH: 'New Hampshire', NJ: 'New Jersey',
  NM: 'New Mexico', NY: 'New York', NC: 'North Carolina', ND: 'North Dakota', OH: 'Ohio', OK: 'Oklahoma', OR: 'Oregon',
  PA: 'Pennsylvania', RI: 'Rhode Island', SC: 'South Carolina', SD: 'South Dakota', TN: 'Tennessee', TX: 'Texas', UT: 'Utah',
  VT: 'Vermont', VA: 'Virginia', WA: 'Washington', WV: 'West Virginia', WI: 'Wisconsin', WY: 'Wyoming',
};

/**
 * Is this location in the state? "Denver, CO" or "Denver, Colorado" (the full name in any case).
 */
/** Abbreviations that are also everyday words ("in", "or", "me", "co-op"): matched in capitals only. */
const WORDLIKE = new Set(['AL', 'CO', 'DE', 'HI', 'ID', 'IN', 'LA', 'MA', 'ME', 'OH', 'OK', 'OR', 'PA']);

export function inState(abbr: string, location: string): boolean {
  const code = abbr.toUpperCase();
  const name = STATE_NAMES[code];
  const flags = WORDLIKE.has(code) ? '' : 'i';
  return new RegExp(`\\b${code}\\b`, flags).test(location) || (name !== undefined && new RegExp(`\\b${name}\\b`, 'i').test(location));
}

/** How a metro area is named in reasons and labels ("DFW" for Dallas-Fort Worth, else its configured name). */
export function metroLabel(metroName: string): string {
  return /^dallas[- ]fort worth$/i.test(metroName) ? 'DFW' : metroName.replace(/ area$/i, '');
}
