import { inState } from '../config/states.ts';
import type { LocationFit } from './types.ts';

// ------------------------------------------------------------------ HTML → text

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  rsquo: '’',
  lsquo: '‘',
  rdquo: '”',
  ldquo: '“',
  bull: '•',
  hellip: '…',
};

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, code: string) => {
    if (code[0] === '#') {
      const n = code[1]?.toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : match;
    }
    return NAMED_ENTITIES[code.toLowerCase()] ?? match;
  });
}

/**
 * Converts posting HTML to readable plain text. Handles HTML that was itself
 * entity-escaped (Greenhouse returns `&lt;p&gt;` in `content`).
 */
export function htmlToText(html: string): string {
  let s = html;
  if (/&lt;[a-z/]/i.test(s)) s = decodeEntities(s);
  s = s
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<li[^>]*>/gi, '\n- ')
    .replace(/<\/li>/gi, '') // the next <li> already starts a new line
    .replace(/<\/(p|div|ul|ol|h[1-6]|tr|section)>/gi, '\n')
    .replace(/<[^>]+>/g, '');
  s = decodeEntities(s);
  return s
    .split('\n')
    .map((line) => line.replace(/[ \t ]+/g, ' ').trim())
    .filter((line, i, arr) => line !== '' || (i > 0 && arr[i - 1] !== ''))
    .join('\n')
    .trim();
}

// ------------------------------------------------------------------ titles

export function normalizeTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/\b(r|req|jr)[-_ ]?\d{4,}\b/g, ' ') // requisition ids
    .replace(/\bsr\.?(?=\s|$)/g, 'senior')
    .replace(/\bjr\.?(?=\s|$)/g, 'junior')
    .replace(/\beng\.?(?=\s|$)/g, 'engineer')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9+#]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Titles that are always software-QA roles. */
const QA_TITLE_PATTERNS: RegExp[] = [
  /\bqa\b/,
  /\bquality assurance\b/,
  /\bsdet\b/,
  /\bsoftware (development )?engineer in test\b/,
  /\btest automation\b/,
  /\bautomation (test|qa|quality)\b/,
  /\bsoftware test(ing|er)?\b/,
  /\btest engineer\b/,
  /\bquality engineer(ing)?\b.*\b(software|automation|test|digital|platform)\b/,
  /\b(software|automation|digital|platform) quality engineer(ing)?\b/,
];

/** "Quality Engineer" alone is ambiguous (manufacturing vs software). */
const AMBIGUOUS_QUALITY_TITLE = /\bquality engineer(ing)?\b/;
const SOFTWARE_SIGNALS =
  /\b(software|selenium|playwright|cypress|api testing|test automation|automated tests?|ci\/cd|regression)\b/i;

/** Roles that mention QA words but are not software QA. */
const NON_SOFTWARE_TITLE = /\b(kyc|aml|call center|clinical|manufacturing|supplier|food|medical device|loan quality|mortgage quality)\b/;

/**
 * Cheap title-only screen used before fetching a job's full description.
 * Errs toward inclusion: the ambiguous "Quality Engineer" passes here.
 */
export function titleLooksRelevant(title: string): boolean {
  const t = normalizeTitle(title);
  if (NON_SOFTWARE_TITLE.test(t)) return false;
  return QA_TITLE_PATTERNS.some((p) => p.test(t)) || AMBIGUOUS_QUALITY_TITLE.test(t);
}

/** Final title screen, with the description available to settle ambiguous titles. */
export function matchesTargetTitle(title: string, description: string): boolean {
  const t = normalizeTitle(title);
  if (NON_SOFTWARE_TITLE.test(t)) return false;
  if (QA_TITLE_PATTERNS.some((p) => p.test(t))) return true;
  return AMBIGUOUS_QUALITY_TITLE.test(t) && SOFTWARE_SIGNALS.test(description);
}

/**
 * Title screening for one person. `qa` (the default, and what the original QA-only rules did) keeps the
 * hand-tuned QA patterns above. `custom` is for everyone else: a title matches when it contains every word
 * of one of the person's target titles ("Data Analyst" matches "Senior Data Analyst II"), so the role family
 * comes from the person's own targets, not from this file.
 */
export interface TitleMatcher {
  /** Cheap check before fetching a job's description. */
  looksRelevant: (title: string) => boolean;
  /** Final check, with the description. */
  matches: (title: string, description: string) => boolean;
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function titleMatcher(targets: { role_family?: 'qa' | 'custom'; search_terms: string[] }): TitleMatcher {
  const termWords = targets.search_terms.map((t) => normalizeTitle(t).split(' ').filter(Boolean)).filter((w) => w.length > 0);
  const hasTerm = (title: string) => {
    const words = new Set(normalizeTitle(title).split(' '));
    return termWords.some((ws) => ws.every((w) => words.has(w)));
  };
  if ((targets.role_family ?? 'qa') === 'qa') {
    return { looksRelevant: titleLooksRelevant, matches: matchesTargetTitle };
  }
  return { looksRelevant: hasTerm, matches: (title) => hasTerm(title) };
}

// ------------------------------------------------------------------ locations

const NON_US_COUNTRIES =
  /\b(canada|mexico|brazil|argentina|colombia|uk|united kingdom|england|ireland|germany|france|spain|portugal|netherlands|poland|romania|india|philippines|singapore|japan|australia|israel|costa rica|emea|apac|latam|europe)\b/i;
const US_MARKERS = /\b(us|u\.s\.|usa|united states( of america)?|americas?|nationwide)\b/i;
const REMOTE_MARKERS = /\b(remote|work from home|wfh|anywhere)\b/i;

export interface MetroConfig {
  cities: string[];
  state: string;
}

/** In the person's metro area: one of its cities, in its state ("Arlington, VA" is not DFW's Arlington). */
function inMetro(loc: string, metro: MetroConfig): boolean {
  if (metro.state.toUpperCase() === 'TX' && /\b(dfw|dallas[- ]fort worth|dallas\/fort worth)\b/i.test(loc)) return true;
  if (!inState(metro.state, loc)) return false;
  return metro.cities.some((c) => new RegExp(`\\b${escapeRegex(c)}\\b`, 'i').test(loc));
}

function isRemoteUs(loc: string): boolean {
  if (!REMOTE_MARKERS.test(loc)) return false;
  if (NON_US_COUNTRIES.test(loc)) return US_MARKERS.test(loc) && !/\bonly\b/i.test(loc) ? true : false;
  return true; // "Remote" with no country, or "Remote - US"
}

/**
 * Classifies a job's location against the targets: DFW metro, US remote, or neither.
 * A job with several locations qualifies if any one of them does.
 */
export function classifyLocation(locations: string[], metro: MetroConfig, remoteUsAllowed = true): LocationFit {
  // 'dfw' is the stored name for "in the person's metro area" (it predates other metros).
  if (locations.some((l) => inMetro(l, metro))) return 'dfw';
  if (remoteUsAllowed && locations.some((l) => isRemoteUs(l))) return 'remote_us';
  return 'other';
}

/** For dedupe: the specific DFW city, "remote", or the first location, normalized. */
export function locationKey(locations: string[], fit: LocationFit, metro: MetroConfig): string {
  if (fit === 'remote_us') return 'remote';
  if (fit === 'dfw') {
    for (const loc of locations) {
      const city = metro.cities.find((c) => new RegExp(`\\b${escapeRegex(c)}\\b`, 'i').test(loc) && inState(metro.state, loc));
      if (city) return city.toLowerCase();
    }
    return 'dfw';
  }
  return normalizeTitle(locations[0] ?? 'unknown');
}

// ------------------------------------------------------------------ experience

const NUMBER_WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
};

/**
 * Minimum years of experience the posting asks for. Takes the largest minimum
 * mentioned next to "experience" (a role asking "5+ years ... and 2+ years of
 * Python" is a 5-year role). Returns null when the posting states none.
 */
export function extractYearsRequired(text: string): number | null {
  const re =
    /(?:at least|minimum(?: of)?|min\.?)?\s*\(?\b(\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten)\)?\s*(?:\+|plus)?\s*(?:(?:-|–|to)\s*\d{1,2}\s*)?\+?\s*years?\b[^.\n]{0,60}?\bexperience/gi;
  let best: number | null = null;
  for (const m of text.matchAll(re)) {
    const raw = (m[1] ?? '').toLowerCase();
    const n = NUMBER_WORDS[raw] ?? parseInt(raw, 10);
    if (!Number.isFinite(n) || n > 15) continue;
    if (best === null || n > best) best = n;
  }
  return best;
}
