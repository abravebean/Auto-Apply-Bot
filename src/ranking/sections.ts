/**
 * Splits a job description into lines and labels each one by the section it
 * sits in, so "Kubernetes" under "Nice to have" weighs less than under
 * "Requirements", and company boilerplate is ignored entirely.
 */
export type LineContext = 'required' | 'preferred' | 'other' | 'ignore';

export interface DescriptionLine {
  text: string;
  context: LineContext;
}

const HEADER_PREFERRED =
  /\b(preferred|nice[- ]to[- ]haves?|bonus|desired|desirable|good to have|additional qualifications|pluses|even better if|would be (great|nice)|ideally|extra credit)\b/i;
const HEADER_IGNORE =
  /^(about (?!(the |this )?(role|job|team|position|you|opportunity)\b)|company (overview|description|profile|information)|who we are|our (company|mission|culture|values|story)|benefits|perks|what we offer|compensation|pay (range|transparency)|salary|base pay|equal (opportunity|employment)|eeo\b|why (join|work)|life at|diversity|accommodations?)/i;
const HEADER_REQUIRED =
  /^(requirements?|required|(basic|minimum|required|key|job) qualifications|qualifications|must[- ]haves?|(what )?you('|’)ll need|you need|you must have|what you bring|what we('|’)re looking for|who you are|you have|you bring|skills|experience|education|essential)/i;
const HEADER_OTHER =
  /^(responsibilities|key responsibilities|what you('|’)ll (do|be doing)|you('|’)ll be|about the (role|job|team|position)|the role|duties|day[- ]to[- ]day|overview|job (summary|description)|position summary|in this role)/i;

const LINE_PREFERRED = /\b(preferred|nice to have|a plus|is a bonus|bonus points|desired|desirable)\b/i;

function headerContext(line: string): LineContext | null {
  if (/^[-•*·]/.test(line)) return null; // bullets are never headers
  const ending = /(\.{3}|…|[:：])\s*$/; // "You’ll need to have:" / "What you’ll be doing..."
  const bare = line.replace(ending, '').trim();
  const words = bare.split(/\s+/).length;
  const looksLikeHeader = ending.test(line) || (words <= 5 && !/[.!?]$/.test(bare));
  if (!looksLikeHeader || bare.length > 60) return null;
  if (HEADER_PREFERRED.test(bare)) return 'preferred';
  if (HEADER_IGNORE.test(bare)) return 'ignore';
  if (HEADER_REQUIRED.test(bare)) return 'required';
  if (HEADER_OTHER.test(bare)) return 'other';
  return null;
}

export function classifyLines(description: string): DescriptionLine[] {
  const out: DescriptionLine[] = [];
  let current: LineContext = 'other';
  for (const raw of description.split('\n')) {
    const text = raw.trim();
    if (!text) continue;
    const header = headerContext(text);
    if (header) {
      current = header;
      continue;
    }
    const context = current !== 'ignore' && LINE_PREFERRED.test(text) ? 'preferred' : current;
    out.push({ text, context });
  }
  return out;
}
