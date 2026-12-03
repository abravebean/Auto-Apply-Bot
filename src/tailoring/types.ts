import type { MasterResume } from '../config/schema.ts';

export interface Bullet {
  id: string;
  text: string;
}

/** A one-page resume for one job. Every field must trace back to the master. */
export interface TailoredResume {
  contact: MasterResume['contact'];
  summary: { id: string; text: string };
  skills: Array<{ category: string; items: string[] }>;
  experience: Array<{
    id: string;
    title: string;
    company: string;
    location: string | null;
    start: string;
    end: string;
    bullets: Bullet[];
  }>;
  projects: Array<{ id: string; name: string; url?: string | undefined; bullets: Bullet[] }>;
  certifications: string[];
  education: string[];
}
