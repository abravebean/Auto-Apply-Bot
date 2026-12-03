/**
 * Skill dictionary for rules-based matching. Each entry is one canonical skill
 * and the spellings postings use for it. "tool" skills count fully toward the
 * skills score; "practice" skills (regression, agile, ...) are near-universal
 * in QA postings, so they count half.
 */
export interface SkillDef {
  name: string;
  pattern: RegExp;
  kind: 'tool' | 'practice';
}

const tool = (name: string, pattern: RegExp): SkillDef => ({ name, pattern, kind: 'tool' });
const practice = (name: string, pattern: RegExp): SkillDef => ({ name, pattern, kind: 'practice' });

export const SKILLS: readonly SkillDef[] = [
  // languages
  tool('java', /\bjava\b/i),
  tool('javascript', /\bjavascript\b|\bes6\b/i),
  tool('typescript', /\btypescript\b/i),
  tool('python', /\bpython\b/i),
  tool('c#', /(?<![\w#])c#/i),
  tool('.net', /(?<![\w.])\.net\b/i),
  tool('ruby', /\bruby\b/i),
  tool('go', /\bgolang\b/i),
  tool('kotlin', /\bkotlin\b/i),
  tool('swift', /\bswift\b/i),
  tool('node.js', /\bnode\.?js\b/i),
  tool('html/css', /\bhtml5?\b|\bcss3?\b/i),
  tool('bash', /\bbash\b|\bshell script/i),
  // data
  tool('sql', /\bsql\b/i), // \b keeps PostgreSQL, MySQL, NoSQL out
  tool('postgresql', /\bpostgres(ql)?\b/i),
  tool('mysql', /\bmysql\b/i),
  tool('mongodb', /\bmongo(db)?\b/i),
  tool('nosql', /\bnosql\b/i),
  // test frameworks
  tool('playwright', /\bplaywright\b/i),
  tool('selenium', /\bselenium\b/i),
  tool('cypress', /\bcypress\b/i),
  tool('webdriverio', /\bwebdriver\.?io\b|\bwdio\b/i),
  tool('appium', /\bappium\b/i),
  tool('puppeteer', /\bpuppeteer\b/i),
  tool('cucumber', /\bcucumber\b|\bgherkin\b/i),
  tool('testng', /\btestng\b/i),
  tool('junit', /\bjunit\b/i),
  tool('pytest', /\bpytest\b/i),
  tool('jest', /\bjest\b/i),
  tool('mocha', /\bmocha\b/i),
  tool('rest assured', /\brest[- ]?assured\b/i),
  tool('postman', /\bpostman\b/i),
  tool('jmeter', /\bjmeter\b/i),
  tool('k6', /\bk6\b/i),
  tool('gatling', /\bgatling\b/i),
  // APIs and architecture
  tool('api testing', /\brest(ful)?\s*(apis?|services|web services)\b|\bapi testing\b|\bweb services\b|\brest api\b/i),
  tool('graphql', /\bgraphql\b/i),
  tool('microservices', /\bmicro-?services?\b/i),
  // delivery and infra
  tool('ci/cd', /\bci\s*\/\s*cd\b|\bcontinuous (integration|delivery|deployment)\b/i),
  tool('jenkins', /\bjenkins\b/i),
  tool('github actions', /\bgithub actions\b/i),
  tool('gitlab ci', /\bgitlab\b/i),
  tool('azure devops', /\bazure devops\b/i),
  tool('git', /\bgit\b(?!hub|lab)/i),
  tool('docker', /\bdocker\b/i),
  tool('kubernetes', /\bkubernetes\b|\bk8s\b/i),
  tool('aws', /\baws\b|\bamazon web services\b/i),
  tool('gcp', /\bgcp\b|\bgoogle cloud\b/i),
  tool('azure', /\bazure\b(?!\s+devops)/i),
  tool('linux', /\blinux\b|\bunix\b/i),
  tool('tomcat', /\btomcat\b/i),
  // tools
  tool('jira', /\bjira\b/i),
  tool('testrail', /\btestrail\b/i),
  tool('zephyr', /\bzephyr\b/i),
  tool('excel', /\bexcel\b/i),
  // platforms
  tool('ios', /\bios\b/i),
  tool('android', /\bandroid\b/i),
  tool('accessibility', /\baccessibility\b|\bwcag\b|\ba11y\b/i),
  // practices
  practice('page object model', /\bpage object( model)?\b|\bpom\b/i),
  practice('test automation', /\btest automation\b|\bautomated (tests?|testing)\b|\bautomation frameworks?\b/i),
  practice('regression testing', /\bregression\b/i),
  practice('exploratory testing', /\bexploratory\b/i),
  practice('manual testing', /\bmanual (test|testing|qa)\b/i),
  practice('functional testing', /\bfunctional testing\b|\bblack[- ]box\b/i),
  practice('test planning', /\btest (plans?|strateg(y|ies)|planning)\b/i),
  practice('test cases', /\btest cases?\b/i),
  practice('defect tracking', /\bbug reports?\b|\bdefect (tracking|management|reports?)\b/i),
  practice('agile', /\bagile\b|\bscrum\b/i),
  practice('bdd', /\bbdd\b|\bbehavior[- ]driven\b/i),
  practice('tdd', /\btdd\b|\btest[- ]driven\b/i),
  practice('performance testing', /\b(performance|load|stress) test(s|ing)?\b/i),
  practice('security testing', /\bsecurity test(s|ing)?\b|\bpenetration test/i),
  practice('mobile testing', /\bmobile (app )?(testing|apps?)\b/i),
  practice('istqb', /\bistqb\b/i),
  practice('data validation', /\bdata (validation|integrity)\b|\bvalidat(e|ing) data\b/i),
];

export const SKILL_KIND = new Map(SKILLS.map((s) => [s.name, s.kind]));

/**
 * Skills that a candidate who has the key skill demonstrably has. Used only
 * for scoring (GitHub Actions is CI/CD); never printed on a resume.
 */
const IMPLIES: Record<string, string[]> = {
  'github actions': ['ci/cd'],
  jenkins: ['ci/cd'],
  'gitlab ci': ['ci/cd'],
  postgresql: ['sql'],
  mysql: ['sql'],
  playwright: ['test automation'],
  selenium: ['test automation'],
  cypress: ['test automation'],
};

export function findSkills(text: string, extra: readonly SkillDef[] = []): Set<string> {
  const found = new Set<string>();
  for (const s of SKILLS) if (s.pattern.test(text)) found.add(s.name);
  for (const s of extra) if (s.pattern.test(text)) found.add(s.name);
  return found;
}

/**
 * For people outside software QA: every skill on their own resume that the built-in dictionary doesn't know
 * ("QuickBooks", "Epic EHR", "Tableau") becomes a dictionary entry, so postings asking for it are matched.
 * Only resume skills are added, so a match still means the person listed it.
 */
export function resumeSkillDefs(skillItems: string[]): SkillDef[] {
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const out: SkillDef[] = [];
  const seen = new Set<string>();
  for (const item of skillItems) {
    const name = item.trim().toLowerCase();
    if (name.length < 2 || seen.has(name) || coveredByBuiltIns(item)) continue;
    seen.add(name);
    out.push(tool(name, new RegExp(`(?<![\\w])${esc(name).replace(/\s+/g, '\\s+')}(?![\\w])`, 'i')));
  }
  return out;
}

/** True when built-in skills account for the whole item ("SQL", "Selenium WebDriver"), not just one word of it. */
function coveredByBuiltIns(item: string): boolean {
  let rest = item;
  for (const s of SKILLS) rest = rest.replace(new RegExp(s.pattern.source, s.pattern.flags.includes('g') ? s.pattern.flags : `${s.pattern.flags}g`), ' ');
  return !/[a-z0-9]{2,}/i.test(rest.replace(/\b(and|with|or|the|of|in|for|using|via)\b/gi, ' '));
}

export function withImplied(skills: Set<string>): Set<string> {
  const out = new Set(skills);
  for (const s of skills) for (const implied of IMPLIES[s] ?? []) out.add(implied);
  return out;
}
