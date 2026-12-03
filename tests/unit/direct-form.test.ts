import { describe, expect, it } from 'vitest';
import { directFormUrl, looksLikeApplication } from '../../src/apply/engine.ts';

describe('directFormUrl', () => {
  it('opens Greenhouse’s hosted form instead of the employer’s careers-site wrapper', () => {
    expect(directFormUrl('https://job-boards.greenhouse.io/acme/jobs/4100123')).toBe(
      'https://job-boards.greenhouse.io/embed/job_app?for=acme&token=4100123',
    );
    expect(directFormUrl('https://boards.greenhouse.io/globex/jobs/4100456/')).toBe(
      'https://job-boards.greenhouse.io/embed/job_app?for=globex&token=4100456',
    );
  });
  it('goes straight to the Lever and Ashby application step', () => {
    const id = '0f3c9a52-1b7d-4e8a-9c21-6d5e4f3a2b10';
    expect(directFormUrl(`https://jobs.ashbyhq.com/initech/${id}`)).toBe(`https://jobs.ashbyhq.com/initech/${id}/application`);
    expect(directFormUrl(`https://jobs.lever.co/acme/${id}`)).toBe(`https://jobs.lever.co/acme/${id}/apply`);
  });
  it('leaves everything else alone', () => {
    for (const u of [
      'https://jobs.ashbyhq.com/initech/0f3c9a52-1b7d-4e8a-9c21-6d5e4f3a2b10/application',
      'https://job-boards.greenhouse.io/embed/job_app?for=x&token=1',
      'https://careers.example.com/jobs/123',
      'file:///tmp/form.html',
      'not a url',
    ]) {
      expect(directFormUrl(u)).toBe(u);
    }
  });
});

describe('looksLikeApplication', () => {
  it('needs a name or a resume, so a lone newsletter box is not an application', () => {
    expect(looksLikeApplication([{ label: 'Enter work email', type: 'email' }])).toBe(false);
    expect(looksLikeApplication([{ label: 'First Name', type: 'text' }])).toBe(true);
    expect(looksLikeApplication([{ label: 'Attach', type: 'file' }])).toBe(true);
  });
});

describe('textOptionMatcher', () => {
  it('takes the exact option, or the only one that starts with the answer', async () => {
    const { textOptionMatcher } = await import('../../src/apply/engine.ts');
    expect(textOptionMatcher("Bachelor's")(["Associate's Degree", "Bachelor's Degree"])).toBe("Bachelor's Degree");
    expect(textOptionMatcher('State University')(['State University', 'State University of New York'])).toBe('State University');
    expect(textOptionMatcher('State')(['State University', 'State College'])).toBeUndefined(); // ambiguous: the person picks
  });
});

describe('looksLikeApplication: other name labels and multi-step forms', () => {
  it('recognizes "Given name" / "Surname" and steps with several required fields', () => {
    expect(looksLikeApplication([{ label: 'Given name', type: 'text' }])).toBe(true);
    expect(looksLikeApplication([{ label: 'Surname', type: 'text' }])).toBe(true);
    expect(looksLikeApplication([{ label: 'Email', type: 'email', required: true }, { label: 'Phone', type: 'tel', required: true }])).toBe(true);
    expect(looksLikeApplication([{ label: 'Email', type: 'email', required: true }])).toBe(false); // a newsletter box
  });
});
