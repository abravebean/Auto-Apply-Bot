import type { Ats } from '../config/schema.ts';
import type { PoliteHttp } from './http.ts';

export type SourceName =
  | 'greenhouse'
  | 'lever'
  | 'ashby'
  | 'smartrecruiters'
  | 'workday'
  | 'oracle'
  | 'google_jobs'
  | 'gmail_alert'
  | 'manual';

/** A job exactly as one source reported it, before normalization. */
export interface RawJob {
  source: SourceName;
  sourceJobId: string;
  company: string;
  title: string;
  /** Every location string the source gave (primary first). */
  locations: string[];
  descriptionText: string;
  /** Public posting page. */
  listingUrl: string;
  /** Company-owned application page, or null when it could not be resolved. */
  applyUrl: string | null;
  /** Every apply link an aggregator offered, kept so resolution can be re-run for free. */
  applyLinks?: string[];
  ats: Ats;
  /** ISO-8601 date or datetime, when the source gives one. */
  postedAt: string | null;
}

export type LocationFit = 'dfw' | 'remote_us' | 'other';

/** A RawJob plus the fields discovery derives from it. */
export interface NormalizedJob extends RawJob {
  titleNorm: string;
  locationFit: LocationFit;
  /** Minimum years of experience the posting asks for, when stated. */
  yearsMin: number | null;
  dedupeKey: string;
}

export interface SourceContext {
  http: PoliteHttp;
  searchTerms: string[];
  /** Cheap title-only check used to skip detail requests for irrelevant jobs. */
  titleLooksRelevant: (title: string) => boolean;
}
