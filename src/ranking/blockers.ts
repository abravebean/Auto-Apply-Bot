import type { DescriptionLine } from './sections.ts';

export type BlockerKind = 'degree' | 'clearance' | 'citizenship' | 'sponsorship' | 'suspicious';

/** Wording typical of job-spam / data-harvesting postings for "QA tester" roles. */
const SUSPICIOUS =
  /\bno (prior |previous )?(testing |qa |work )?experience (is )?(needed|required|necessary)\b|\bfull (paid )?training (is )?provided\b|\bbeginner[- ]friendly\b|\bno degree,? no experience\b/i;

export interface Blocker {
  kind: BlockerKind;
  /** The posting line that triggered it, verbatim. */
  evidence: string;
}

// "MS"/"BS"/"BA" count only next to "in", "or" or "degree" ("MS Office" is software);
// "master" only as "master's"/"masters degree"/"master of" ("master new tools" is a verb).
const DEGREE =
  /\bbachelor|\bmaster(['’]s|s degree| of (science|arts|engineering))\b|\b(bs|ms|ba|b\.\s?s\.|b\.\s?a\.|m\.\s?s\.)(?=\s+(in|or|degree)\b)|\b(college|university) degree\b|\bdegree\b/i;
const DEGREE_EQUIVALENT =
  /\bequivalent\b|\bin lieu of\b|\bor (an )?associate['’]?s\b|\bor high school\b|\bor (relevant|related|comparable|practical|professional|commensurate) (work |industry )?experience\b|\bor (at least |a minimum of )?(\d+|one|two|three|four|five|six|seven|eight|nine|ten)\+?( or more)? years\b|\bdegree or experience\b|\bor (a )?combination of education and experience\b|\bexperience,? or (a |an )?(bachelor|master|degree|college)/i;
/** "No experience or degree required", "degree not required". */
const DEGREE_NEGATED =
  /\bno ([\w-]+ )?(or )?degree\b|\bdegree (is )?not (required|necessary)\b|\bwithout a degree\b|\b(helpful|not essential|not mandatory|optional)\b/i;
/** "a high degree of value", "degrees of freedom": not about education. */
const DEGREE_IDIOM = /\bdegrees? of\b/i;
const PREFERRED = /\b(preferred|nice to have|a plus|desired|desirable|bonus)\b/i;

const CLEARANCE =
  /\b(top secret|ts\/sci|secret|security|public trust)\s+(security\s+)?clearance\b|\bclearance (is )?required\b|\bobtain (and maintain )?(an? )?[\w/ ]{0,20}clearance\b|\bactive clearance\b/i;
const CITIZENSHIP =
  /\b(must be (a )?u\.?\s?s\.? citizen|u\.?\s?s\.? citizen(ship)? (is |are )?(required|only)|only u\.?\s?s\.? citizens|citizenship is required|green card holders only)\b/i;
const NO_SPONSORSHIP =
  /\b(unable|not able|cannot|can't|will not|won't|does not|do not|not)\b[^.]{0,30}\bsponsor|\bwithout (the need for )?(visa )?sponsorship\b|\bno (visa )?sponsorship\b/i;

export interface BlockerOptions {
  requiresSponsorship: boolean;
}

/**
 * Aggregator descriptions often arrive as one run-on paragraph, sometimes with
 * missing spaces ("neededNo experience"). Blockers are judged per sentence so
 * an alternative in one sentence cannot hide, or invent, a requirement in another.
 */
export function sentences(text: string): string[] {
  return text
    .replace(/\b([A-Za-z])\.\s?([A-Za-z])\.(?=\s|,|$)/g, '$1$2') // "U.S." / "B.S." / "e.g." are not sentence ends
    .replace(/([a-z]{3,})([A-Z][a-z]{2,})/g, '$1. $2') // "neededNo" → "needed. No"
    .split(/(?<=[.!?;])\s+|\s+[•·]\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Hard blockers send a job to the review queue regardless of score. Errs toward
 * flagging: a false positive costs one manual review, a false negative could
 * submit an application the candidate does not qualify for.
 */
export function findBlockers(lines: DescriptionLine[], opts: BlockerOptions): Blocker[] {
  const found = new Map<BlockerKind, Blocker>();
  const add = (kind: BlockerKind, evidence: string) => {
    if (!found.has(kind)) found.set(kind, { kind, evidence });
  };
  for (const { text: line, context } of lines) {
    if (context === 'ignore') continue;
    const parts = sentences(line);
    // A short line is its own evidence; a run-on paragraph is quoted by sentence.
    const quote = (s: string) => (parts.length === 1 ? line : s);
    for (const text of parts) {
      if (
        DEGREE.test(text) &&
        context !== 'preferred' &&
        !PREFERRED.test(text) &&
        !DEGREE_EQUIVALENT.test(text) &&
        !DEGREE_NEGATED.test(text) &&
        !(DEGREE_IDIOM.test(text) && !/\b(bachelor|master|b\.?s\.?|b\.?a\.?)\b/i.test(text))
      ) {
        add('degree', quote(text));
      }
      if (CLEARANCE.test(text) && context !== 'preferred' && !PREFERRED.test(text)) add('clearance', quote(text));
      if (CITIZENSHIP.test(text)) add('citizenship', quote(text));
      if (opts.requiresSponsorship && NO_SPONSORSHIP.test(text)) add('sponsorship', quote(text));
      if (SUSPICIOUS.test(text)) add('suspicious', quote(text));
    }
  }
  return [...found.values()];
}
