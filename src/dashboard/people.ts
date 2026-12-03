import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseDocument } from 'yaml';
import { z } from 'zod';
import { loadConfig, type BotConfig } from '../config/load.ts';
import { MasterResumeSchema } from '../config/schema.ts';
import { parseResume, pdfLines, textLines, type ResumeDraft } from '../onboard/parse-resume.ts';
import { listProfileIds, profileIdFor, writeProfile, type PersonSetup } from '../onboard/profile.ts';

/** Everyone the dashboard can show, read from <root>/profiles. The example profile is hidden unless it is the only one. */
export interface PeopleStore {
  list(): string[];
  load(id: string): BotConfig;
  create(setup: PersonSetup): BotConfig;
  authorize(id: string, auth: { grantedBy: string; how: string; at: string }): BotConfig;
}

export function fileProfiles(root: string, opts: { includeExample?: boolean } = {}): PeopleStore {
  const cache = new Map<string, BotConfig>();
  const load = (id: string) => {
    let c = cache.get(id);
    if (!c) {
      c = loadConfig(id, root);
      cache.set(id, c);
    }
    return c;
  };
  return {
    list: () => listProfileIds(root).filter((id) => opts.includeExample || id !== 'example'),
    load,
    create(setup) {
      const c = writeProfile(setup, root);
      cache.set(c.profile.id, c);
      return c;
    },
    authorize(id, auth) {
      const c = load(id);
      if (!c.profile.managed_by) throw new Error('This is your own profile: no permission record is needed');
      const file = join(root, 'profiles', id, 'profile.yaml');
      // Edit in place so comments and the rest of the file stay as they are.
      const doc = parseDocument(readFileSync(file, 'utf8'));
      doc.set('authorization', { granted_by: auth.grantedBy, granted_at: auth.at, how: auth.how });
      writeFileSync(file, doc.toString(), { mode: 0o600 });
      cache.delete(id);
      return load(id);
    },
  };
}

// ---------------------------------------------------------------- request bodies

const nonEmpty = z.string().trim().min(1).max(200);
export const SetupBodySchema = z.object({
  managedBy: nonEmpty,
  contact: z.object({
    firstName: nonEmpty,
    lastName: nonEmpty,
    email: z.string().trim().email(),
    phone: nonEmpty,
    linkedin: z.string().trim().max(200).optional(),
    github: z.string().trim().max(200).optional(),
  }),
  location: z.object({ city: nonEmpty, state: z.string().trim().regex(/^[A-Za-z]{2}$/, 'two-letter state') }),
  experienceYears: z.number().min(0).max(60),
  master: MasterResumeSchema,
  targets: z.object({
    titles: z.array(nonEmpty).min(1).max(10),
    nearbyCities: z.array(nonEmpty).max(20),
    remoteUs: z.boolean(),
    industries: z.array(nonEmpty).max(20),
  }),
  answers: z.object({
    authorizedToWorkInUs: z.boolean(),
    requiresSponsorship: z.boolean(),
    salaryUsd: z.number().int().positive().max(10_000_000).nullable(),
    noticeWeeks: z.number().int().min(0).max(26),
    willingToRelocate: z.boolean(),
    arrangements: z.array(z.enum(['remote', 'hybrid', 'onsite'])).max(3),
    over18: z.boolean(),
    backgroundCheckOk: z.boolean(),
    consentDataProcessing: z.boolean(),
  }),
  authorization: z.object({ grantedBy: nonEmpty, how: nonEmpty }).nullable(),
});

export const AuthorizeBodySchema = z.object({ grantedBy: nonEmpty, how: nonEmpty });

/** Validated body → PersonSetup with a fresh id and today's date on the permission record. */
export function setupFromBody(body: z.infer<typeof SetupBodySchema>, taken: string[], now = new Date()): PersonSetup {
  const name = `${body.contact.firstName} ${body.contact.lastName}`;
  if (!body.master.summaries.some((s) => s.approved && s.text.trim())) throw new Error('Add a summary for the top of the resume');
  return {
    ...body,
    id: profileIdFor(name, taken),
    authorization: body.authorization ? { ...body.authorization, grantedAt: now.toISOString().slice(0, 10) } : null,
  };
}

/** What the setup page needs from an uploaded resume: the draft, plus field suggestions taken from it. */
export async function draftFromUpload(body: { pdfBase64?: unknown; text?: unknown }): Promise<
  ResumeDraft & { suggest: { firstName: string; lastName: string; city: string; state: string; titles: string[] } }
> {
  let draft: ResumeDraft;
  if (typeof body.pdfBase64 === 'string') {
    const bytes = Buffer.from(body.pdfBase64, 'base64');
    if (bytes.subarray(0, 5).toString('latin1') !== '%PDF-') throw new Error('That file is not a PDF');
    draft = parseResume(await pdfLines(new Uint8Array(bytes)));
  } else if (typeof body.text === 'string' && body.text.trim()) {
    draft = parseResume(textLines(body.text));
  } else {
    throw new Error('Upload a PDF or paste the resume text');
  }
  const [firstName = '', ...rest] = draft.name.split(/\s+/);
  const [city = '', state = ''] = draft.location.split(/,\s*/);
  const titles = [...new Set(draft.master.experience.map((e) => e.title).filter(Boolean))].slice(0, 3);
  return { ...draft, suggest: { firstName, lastName: rest.join(' '), city, state, titles } };
}
