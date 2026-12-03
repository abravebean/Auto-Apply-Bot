import { z } from 'zod';

/** ATS (applicant tracking system) identifiers the bot knows about. */
export const AtsSchema = z.enum([
  'greenhouse',
  'lever',
  'ashby',
  'smartrecruiters',
  'workday',
  'oracle',
  'jobvite',
  'icims',
  'jazzhr',
  'bamboohr',
  'workable',
  'breezy',
  'recruitee',
  'paylocity',
  'ukg',
  'adp',
  'taleo',
  'successfactors',
  'teamtailor',
  'rippling',
  'dayforce',
  'unknown',
]);
export type Ats = z.infer<typeof AtsSchema>;

const yearMonth = z.union([
  z.string().regex(/^\d{4}-\d{2}$/, 'expected YYYY-MM'),
  z.literal('present'),
]);

// ---------------------------------------------------------------- profile.yaml
export const ProfileSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/, 'profile id: lowercase letters, digits, dashes'),
  display_name: z.string(),
  contact: z.object({
    legal_first_name: z.string(),
    legal_last_name: z.string(),
    preferred_name: z.string().optional(),
    email: z.string().email(),
    phone: z.string(),
    linkedin_url: z.string().url().optional(),
    github_url: z.string().url().optional(),
    portfolio_url: z.string().url().optional(),
  }),
  current_location: z.object({
    city: z.string(),
    state: z.string(),
    country: z.string(),
    timezone: z.string(),
  }),
  experience_years: z.number().nonnegative(),
  goals: z
    .object({
      offer_by: z.union([z.string(), z.date()]).optional(),
      relocate_to: z.string().optional(),
      relocate_by: z.string().optional(),
    })
    .optional(),
  master_resume: z.string().default('master-resume.yaml'),
  /**
   * Set when someone else runs the bot for this person (e.g. "Kevin"). Such a profile never submits a real
   * application until `authorization` records the person's permission. Your own profile omits both.
   */
  managed_by: z.string().min(1).optional(),
  authorization: z
    .object({
      /** The person's name as they gave permission. */
      granted_by: z.string().min(1),
      granted_at: z.union([z.string(), z.date()]),
      /** How it was given, e.g. "text message", "email", "in person". */
      how: z.string().min(1),
    })
    .optional(),
});
export type Profile = z.infer<typeof ProfileSchema>;

// ---------------------------------------------------------------- targets.yaml
const EmployerSchema = z
  .object({
    name: z.string(),
    location_hint: z.string().optional(),
    ats: AtsSchema,
    /** Board token / company id for Greenhouse, Lever, Ashby, SmartRecruiters. */
    board: z.string().optional(),
    workday: z.object({ host: z.string(), tenant: z.string(), site: z.string() }).optional(),
    oracle: z.object({ host: z.string(), site: z.string() }).optional(),
  })
  .superRefine((e, ctx) => {
    const needsBoard = ['greenhouse', 'lever', 'ashby', 'smartrecruiters'].includes(e.ats);
    if (needsBoard && !e.board) {
      ctx.addIssue({ code: 'custom', message: `${e.name}: ats=${e.ats} requires "board"` });
    }
    if (e.ats === 'workday' && !e.workday) {
      ctx.addIssue({ code: 'custom', message: `${e.name}: ats=workday requires "workday"` });
    }
    if (e.ats === 'oracle' && !e.oracle) {
      ctx.addIssue({ code: 'custom', message: `${e.name}: ats=oracle requires "oracle"` });
    }
  });
export type Employer = z.infer<typeof EmployerSchema>;

export const TargetsSchema = z.object({
  /** 'qa' uses the built-in software-QA title rules; 'custom' matches job titles against search_terms. */
  role_family: z.enum(['qa', 'custom']).default('qa'),
  search_terms: z.array(z.string()).min(1),
  /**
   * Keyword searches sent to ATS boards that need them (Workday, Oracle,
   * SmartRecruiters). Broader and fewer than search_terms to keep request
   * counts low: "QA" already finds "QA Analyst" and "QA Automation Engineer".
   */
  board_search_terms: z.array(z.string()).min(1).optional(),
  locations: z.object({
    remote_us: z.boolean(),
    metro: z.object({
      name: z.string(),
      cities: z.array(z.string()).min(1),
      state: z.string(),
    }),
  }),
  experience: z.object({ max_years_preferred: z.number() }),
  employers: z.array(EmployerSchema),
  never_apply: z.array(z.string()).default([]),
  sources: z.object({
    ats_boards: z.boolean(),
    google_jobs: z.boolean(),
    linkedin_alert_emails: z.boolean(),
    indeed_alert_emails: z.boolean(),
    manual_urls: z.boolean(),
  }),
  google_jobs: z
    .object({
      max_pages_per_query: z.number().int().min(1).max(5).default(1),
      locations: z.array(z.string()).default(['Dallas, Texas, United States']),
      remote_location: z.string().default('United States'),
      /** SerpApi bills per search; discovery stops before exceeding this per calendar month. */
      monthly_search_budget: z.number().int().nonnegative().default(240),
      /** The scheduled pipeline searches Google every N days (14 searches/run; free plan is 250/month). */
      every_n_days: z.number().int().min(1).default(2),
    })
    .default({
      max_pages_per_query: 1,
      locations: ['Dallas, Texas, United States'],
      remote_location: 'United States',
      monthly_search_budget: 240,
      every_n_days: 2,
    }),
});
export type Targets = z.infer<typeof TargetsSchema>;

// ---------------------------------------------------------------- rules.yaml
export const RulesSchema = z.object({
  /** Off by default: ranking and tailoring are rules-only and free. */
  llm: z
    .object({
      enabled: z.boolean().default(false),
      model: z.string().optional(),
      effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional(),
    })
    .default({ enabled: false }),
  scoring: z.object({
    weights: z.object({
      skills: z.number(),
      seniority: z.number(),
      domain: z.number(),
      location: z.number(),
    }),
    title_match_points: z.number(),
    domain_keywords: z.array(z.string()),
    senior_flag_min_years: z.number(),
    senior_title_words: z.array(z.string()),
  }),
  blockers: z.object({
    degree_required_without_equivalent: z.boolean(),
    security_clearance: z.boolean(),
    visa_restriction: z.boolean(),
  }),
  apply: z.object({
    auto_submit_min_score: z.number().min(0).max(100),
    review_min_score: z.number().min(0).max(100),
    max_auto_submissions_per_day: z.number().int().nonnegative(),
    pacing: z.object({
      min_seconds_between_applications: z.number().nonnegative(),
      max_seconds_between_applications: z.number().nonnegative(),
    }),
    never: z.object({
      create_accounts: z.literal(true),
      solve_captchas: z.literal(true),
      guess_answers: z.literal(true),
      apply_twice: z.literal(true),
    }),
  }),
  resume_rules: z.object({
    required_education_line: z.string(),
    locked_titles: z.record(z.string(), z.string()),
    forbidden_titles_for: z.record(z.string(), z.array(z.string())),
    forbidden_terms: z.array(z.string()),
    forbidden_patterns: z.array(z.string()),
    forbid_degree_claims: z.boolean(),
    max_pages: z.number().int().positive(),
  }),
  http: z
    .object({
      user_agent: z.string().default('auto-apply-bot/0.1 (personal job search; low request rate)'),
      min_interval_ms_per_host: z.number().int().nonnegative().default(1000),
    })
    .default({
      user_agent: 'auto-apply-bot/0.1 (personal job search; low request rate)',
      min_interval_ms_per_host: 1000,
    }),
});
export type Rules = z.infer<typeof RulesSchema>;

// ---------------------------------------------------------------- answers.yaml
// Kept loose on purpose: the apply stage maps form questions onto these keys,
// and anything it cannot map goes to the review queue.
export const AnswersSchema = z
  .object({
    work_authorization: z.object({
      authorized_to_work_in_us: z.boolean(),
      requires_sponsorship_now_or_future: z.boolean(),
    }),
    eeo: z.record(z.string(), z.string()),
    learned: z.array(z.unknown()).default([]),
  })
  .passthrough();
export type Answers = z.infer<typeof AnswersSchema>;

// ---------------------------------------------------------------- master-resume.yaml
const BulletSchema = z.object({ id: z.string(), text: z.string().min(1) });

export const MasterResumeSchema = z.object({
  contact: z.object({
    name: z.string(),
    location: z.string(),
    availability_note: z.string().optional(),
    phone: z.string(),
    email: z.string(),
    linkedin: z.string().optional(),
    github: z.string().optional(),
  }),
  summaries: z
    .array(z.object({ id: z.string(), approved: z.boolean(), text: z.string() }))
    .min(1),
  skills: z.array(z.object({ category: z.string(), items: z.array(z.string()).min(1) })),
  experience: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      company: z.string(),
      location: z.string().nullable(),
      start: yearMonth,
      end: yearMonth,
      bullets: z.array(BulletSchema).min(1),
    }),
  ),
  projects: z
    .array(
      z.object({
        id: z.string(),
        name: z.string(),
        url: z.string().optional(),
        bullets: z.array(BulletSchema),
      }),
    )
    .default([]),
  certifications: z.array(z.string()).default([]),
  education: z.array(z.object({ line: z.string(), detail: z.string().optional() })),
});
export type MasterResume = z.infer<typeof MasterResumeSchema>;
