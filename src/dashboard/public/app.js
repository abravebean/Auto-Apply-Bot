// Auto-Apply dashboard: no framework, no build step. Every value from the API
// goes through esc() before it reaches innerHTML.

const $ = (sel, root = document) => root.querySelector(sel);
const esc = (v) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const fmtDate = (iso) => (iso ? new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : '–');
const pct = (n) => `${Math.round(n * 100)}%`;
const safeUrl = (u) => (/^https?:\/\//i.test(u ?? '') ? u : null);

const state = { profile: localStorage.getItem('profile') || null, people: [], summary: null, jobs: null, filters: { q: '', decision: 'all', where: 'all', sort: 'score', dir: 'desc' } };

// ---------------------------------------------------------------- API
/** Per-person API paths and links carry ?profile=<id>; the people endpoints are global. */
function withProfile(path) {
  if (!state.profile || path.startsWith('/api/people')) return path;
  return `${path}${path.includes('?') ? '&' : '?'}profile=${encodeURIComponent(state.profile)}`;
}

async function api(path, opts = {}) {
  const res = await fetch(withProfile(path), {
    ...opts,
    headers: opts.body ? { 'Content-Type': 'application/json' } : undefined,
  });
  const data = res.headers.get('content-type')?.includes('json') ? await res.json() : null;
  if (!res.ok) throw new Error(data?.error ?? `Request failed (${res.status})`);
  return data;
}
const post = (path, body) => api(path, { method: 'POST', body: JSON.stringify(body) });

function toast(msg, bad = false) {
  const el = document.createElement('div');
  el.className = `toast${bad ? ' toast-bad' : ''}`;
  el.textContent = msg;
  $('#toasts').append(el);
  setTimeout(() => el.remove(), 3200);
}

// ---------------------------------------------------------------- labels
const DECISION = {
  auto: ['chip-good', 'Auto-apply'],
  review: ['chip-warn', 'Review'],
  skip: ['chip-neutral', 'Skip'],
};
const APP_STATUS = {
  applied: ['chip-accent', 'Applied'],
  response: ['chip-accent', 'Response'],
  interview: ['chip-good', 'Interview'],
  offer: ['chip-good', 'Offer'],
  rejected: ['chip-bad', 'Rejected'],
  withdrawn: ['chip-neutral', 'Withdrawn'],
};
const ATTEMPT = {
  submitted: ['chip-good', 'Submitted'],
  unconfirmed: ['chip-warn', 'Sent, unconfirmed'],
  ready: ['chip-good', 'Ready to submit'],
  needs_review: ['chip-warn', 'Needs your answers'],
  blocked: ['chip-bad', 'Blocked'],
  closed: ['chip-neutral', 'Posting closed'],
  no_form: ['chip-neutral', 'No form found'],
  error: ['chip-bad', 'Error'],
};
// 'dfw' is the stored value for "in the person's metro area"; its label comes from their profile.
const WHERE = { dfw: 'Local', remote_us: 'Remote (US)', other: 'Other' };
const ATS_NAME = {
  greenhouse: 'Greenhouse', lever: 'Lever', ashby: 'Ashby', smartrecruiters: 'SmartRecruiters', workday: 'Workday', oracle: 'Oracle',
  google_jobs: 'Google Jobs', jobvite: 'Jobvite', jazzhr: 'JazzHR', icims: 'iCIMS', workable: 'Workable', bamboohr: 'BambooHR',
  gmail_alert: 'Email alert', manual: 'Added by hand', unknown: 'Other',
};
const atsName = (k) => ATS_NAME[k] ?? k;
// The skill dictionary uses lowercase keys; show them the way people write them.
const SKILL_CASE = {
  sql: 'SQL', jira: 'Jira', playwright: 'Playwright', typescript: 'TypeScript', javascript: 'JavaScript', java: 'Java', python: 'Python',
  selenium: 'Selenium', cypress: 'Cypress', postman: 'Postman', 'github actions': 'GitHub Actions', jenkins: 'Jenkins', 'ci/cd': 'CI/CD',
  postgresql: 'PostgreSQL', mysql: 'MySQL', docker: 'Docker', kubernetes: 'Kubernetes', aws: 'AWS', azure: 'Azure', 'azure devops': 'Azure DevOps',
  'rest api': 'REST API', 'api testing': 'API testing', appium: 'Appium', 'c#': 'C#', '.net': '.NET', 'node.js': 'Node.js', 'html/css': 'HTML/CSS',
  testrail: 'TestRail', agile: 'Agile', 'page object model': 'Page Object Model', git: 'Git', graphql: 'GraphQL', unity: 'Unity', labview: 'LabVIEW',
};
const skillName = (k) => SKILL_CASE[k] ?? (k.length <= 3 ? k.toUpperCase() : k[0].toUpperCase() + k.slice(1));
const band = (s) => (s >= 80 ? 'good' : s >= 60 ? 'warn' : 'low');
const fmtTime = (iso) => new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
function ago(iso) {
  const mins = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs} h ago`;
  const days = Math.round(hrs / 24);
  return days === 1 ? 'yesterday' : days < 7 ? `${days} days ago` : fmtDate(iso);
}
const BLOCKER = { degree: 'Degree required', clearance: 'Clearance', citizenship: 'Citizenship', sponsorship: 'No sponsorship', suspicious: 'Possible job spam' };

const chip = ([cls, label]) => `<span class="chip ${cls}">${esc(label)}</span>`;
function jobChip(j) {
  if (j.applicationStatus) return chip(APP_STATUS[j.applicationStatus]);
  if (j.status === 'approved') return chip(['chip-accent', 'Approved']);
  if (j.status === 'dismissed') return chip(['chip-neutral', 'Skipped by you']);
  if (j.status === 'closed') return chip(['chip-neutral', 'Posting closed']);
  return chip(DECISION[j.decision]);
}
const scoreCell = (s) => `<span class="score score-${band(s)}">${s}<span class="score-bar"><span style="width:${Math.max(0, Math.min(100, s))}%"></span></span></span>`;
const ring = (s, small = false) => `<div class="ring ring-${band(s)}${small ? ' ring-sm' : ''}" style="--p:${Math.max(0, Math.min(100, s))}" role="img" aria-label="Fit score ${s} of 100"><span>${s}</span></div>`;

// ---------------------------------------------------------------- shell
// Views call setTitle while they build; render() applies it only if that view is still the current one.
let pendingTitle = null;
function setTitle(title, sub = '') {
  pendingTitle = { title, sub };
}
function applyTitle(t) {
  if (!t) return;
  $('#page-title').textContent = t.title;
  $('#page-sub').textContent = t.sub;
  document.title = `${t.title} · Auto-Apply`;
}

function updateNav(s) {
  $('#nav-jobs').textContent = s.counts.found || '';
  $('#nav-review').textContent = s.counts.waitingOnYou || '';
  $('#nav-apps').textContent = s.counts.applied || '';
  $('#brand-sub').textContent = s.profileName;
  WHERE.dfw = s.metro;
  $('#demo-banner').hidden = !s.demo;
  $('#export').href = withProfile('/api/export.xlsx');
  // Someone else's profile without their permission: everything works except real submissions.
  const blocked = s.person && !s.person.readiness.canSubmit;
  $('#person-banner').hidden = !blocked;
  if (blocked) {
    $('#person-banner-text').textContent = `Dry runs only for ${s.person.name}: still needs ${s.person.readiness.missing.join(' and ')}.`;
  }
  $('#nav-people').hidden = !s.multiPerson;
  $('#person-switch').hidden = !s.multiPerson;
  $('#goal-card').hidden = s.goal.daysLeft === null;
  if (s.goal.daysLeft !== null) {
    $('#goal-card').hidden = false;
    $('#goal-days').textContent = s.goal.daysLeft;
    $('#goal-date').textContent = `by ${fmtDate(`${s.goal.offerBy}T12:00:00Z`)}`;
  }
}

async function loadAll() {
  try {
    [state.summary, state.jobs] = await Promise.all([api('/api/summary'), api('/api/jobs')]);
  } catch (err) {
    // The remembered person was removed: fall back to the dashboard's own profile.
    if (!state.profile || !/No profile/.test(err.message)) throw err;
    switchPerson(null, false);
    [state.summary, state.jobs] = await Promise.all([api('/api/summary'), api('/api/jobs')]);
  }
  if (state.summary.multiPerson) {
    state.people = await api('/api/people');
    renderSwitcher();
  }
  updateNav(state.summary);
}

// ---------------------------------------------------------------- overview
// The run command stops itself after --max-minutes (default 120), so an older unfinished run died.
const stillRunning = (r) => !r.finishedAt && Date.now() - new Date(r.startedAt).getTime() < 125 * 60_000;
function lastRunLine(r) {
  if (!r) return 'No run yet. The next scheduled run finds and ranks jobs for this profile.';
  if (!r.finishedAt) return stillRunning(r) ? `A run is in progress (started ${fmtTime(r.startedAt)})` : `Last run started ${ago(r.startedAt)} and did not finish`;
  const mins = Math.max(1, Math.round((new Date(r.finishedAt) - new Date(r.startedAt)) / 60000));
  const x = r.summary;
  const parts = [`Last run ${ago(r.startedAt)} (${fmtTime(r.startedAt)}, ${mins} min)`];
  if (x) parts.push(`${x.newJobs} new job${x.newJobs === 1 ? '' : 's'}`, `${x.applied} applied${x.dryRun ? ' (dry run)' : ''}`);
  if (x?.errors?.length) parts.push(`${x.errors.length} problem${x.errors.length === 1 ? '' : 's'}`);
  return parts.join(' · ');
}

function stage(icon, name, value, caption, href) {
  return `<a class="stage" href="${href}">
    <span class="stage-ico"><span class="ico ${icon}" aria-hidden="true"></span></span>
    <span class="stage-name">${esc(name)}</span>
    <span class="stage-value">${esc(value)}</span>
    <span class="stage-caption">${esc(caption)}</span>
  </a>`;
}

async function viewOverview() {
  const s = state.summary;
  const c = s.counts;
  setTitle(s.profileName ? `Hi, ${s.profileName.split(' ')[0]}` : 'Overview', lastRunLine(s.lastRun));
  const act = await api('/api/activity');
  const sources = new Set(state.jobs.map((j) => (j.source === 'google_jobs' ? 'google_jobs' : j.ats))).size;

  // What only the person can do, newest problems first.
  const latest = new Map();
  for (const a of act.attempts) if (!latest.has(a.jobId)) latest.set(a.jobId, a);
  const openJobs = new Set(state.jobs.filter((j) => !['applied', 'closed', 'dismissed'].includes(j.status)).map((j) => j.id));
  const stuck = [...latest.values()].filter((a) => openJobs.has(a.jobId));
  const youApply = new Set(state.jobs.filter((j) => j.youApply).map((j) => j.id));
  const walls = stuck.filter((a) => a.outcome === 'blocked' && !youApply.has(a.jobId)); // account walls are listed as "you apply"
  const questions = stuck.filter((a) => a.outcome === 'needs_review');
  const todo = [
    c.waitingOnYou && { n: c.waitingOnYou, label: 'jobs to approve or skip', hint: 'Scored 60-79 or flagged by a blocker', href: '#/review', tone: 'warn' },
    youApply.size && { n: youApply.size, label: 'good matches only you can apply to', hint: 'No company form the bot may use (job-board links or an account)', href: '#/review', tone: 'warn' },
    walls.length && { n: walls.length, label: 'forms stopped at a CAPTCHA or sign-in', hint: 'Run `assist`: the bot fills, you finish', job: walls[0].jobId, tone: 'bad' },
    questions.length && { n: questions.length, label: 'forms with a question only you can answer', hint: questions[0].company, job: questions[0].jobId, tone: 'warn' },
  ].filter(Boolean);

  const feed = [
    ...act.events.map((e) => ({ at: e.at, jobId: e.jobId, html: `${chip(APP_STATUS[e.status] ?? ['chip-neutral', e.status])} <b>${esc(e.company)}</b> · ${esc(e.title)}${e.status === 'applied' ? ` <span class="subtle">by ${e.method === 'bot' ? 'the bot' : 'you'}</span>` : ''}` })),
    ...act.attempts.filter((a) => a.outcome !== 'submitted').map((a) => ({ at: a.at, jobId: a.jobId, html: `${chip(ATTEMPT[a.outcome] ?? ['chip-neutral', a.outcome])} <b>${esc(a.company)}</b> · ${esc(a.title)}` })),
  ]
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, 7);

  const serpPct = s.serpApi.budget ? Math.min(100, (s.serpApi.used / s.serpApi.budget) * 100) : 0;
  return `
    <div class="card pipeline" aria-label="Pipeline">
      ${stage('ico-search', 'Discover', c.found + c.filteredOut, `jobs from ${sources} sources`, '#/jobs')}
      ${stage('ico-chart', 'Rank', c.found, `in area · ${state.jobs.filter((j) => j.decision === 'auto').length} scored 80+`, '#/jobs')}
      ${stage('ico-file', 'Tailor', c.resumes, 'one-page resumes', '#/jobs')}
      ${stage('ico-send', 'Apply', c.applied, `sent · ${c.waitingOnYou + youApply.size + walls.length + questions.length} waiting on you`, '#/applications')}
      ${stage('ico-check', 'Track', c.interviews, `interview${c.interviews === 1 ? '' : 's'} · ${c.offers} offer${c.offers === 1 ? '' : 's'}`, '#/insights')}
    </div>
    <div class="grid two-col">
      <div class="card card-pad">
        <div class="card-head"><h2>Top matches</h2><a href="#/jobs">All ${c.found} jobs</a></div>
        ${
          s.topMatches.length
            ? s.topMatches
                .map(
                  (m) => `<div class="match" data-job="${m.id}" tabindex="0" role="button">
                    ${ring(m.score, true)}
                    <div><div class="match-title">${esc(m.title)}</div><div class="match-meta">${esc(m.company)} · ${esc(WHERE[m.where])}</div></div>
                    ${chip(DECISION[m.decision])}
                  </div>`,
                )
                .join('')
            : '<div class="empty"><strong>No matches yet</strong>Run <code>discover</code> and <code>rank</code> to fill this in.</div>'
        }
      </div>
      <div class="grid">
        <div class="card card-pad">
          <div class="card-head"><h2>Needs you</h2><span class="subtle">the bot never guesses</span></div>
          ${
            todo.length
              ? todo
                  .map(
                    (t) => `<${t.href ? `a href="${t.href}"` : `div data-job="${t.job}" role="button" tabindex="0"`} class="todo todo-${t.tone}">
                      <span class="todo-n">${t.n}</span><span><span class="todo-label">${esc(t.label)}</span><span class="todo-hint">${esc(t.hint)}</span></span>
                    </${t.href ? 'a' : 'div'}>`,
                  )
                  .join('')
              : '<div class="empty-sm">All clear. Nothing is waiting on you.</div>'
          }
        </div>
        <div class="card card-pad">
          <div class="card-head"><h2>Recent activity</h2><a href="#/activity">History</a></div>
          ${
            feed.length
              ? `<ul class="feed">${feed.map((f) => `<li data-job="${f.jobId}" role="button" tabindex="0"><span class="feed-body">${f.html}</span><span class="feed-at">${esc(ago(f.at))}</span></li>`).join('')}</ul>`
              : '<div class="empty-sm">Nothing yet.</div>'
          }
        </div>
        <div class="card card-pad">
          <div class="card-head"><h2>Google Jobs budget</h2><span class="subtle">${s.serpApi.used} / ${s.serpApi.budget} this month</span></div>
          <div class="meter" role="meter" aria-label="SerpApi searches used this month" aria-valuemin="0" aria-valuemax="${s.serpApi.budget}" aria-valuenow="${s.serpApi.used}"><span style="width:${serpPct}%"></span></div>
          <div class="subtle">Spread over the month to stay inside SerpApi's free plan (250 searches, shared by everyone).</div>
        </div>
      </div>
    </div>`;
}

// ---------------------------------------------------------------- jobs
function filteredJobs() {
  const f = state.filters;
  const q = f.q.trim().toLowerCase();
  const rows = state.jobs.filter(
    (j) =>
      (f.decision === 'all' || j.decision === f.decision) &&
      (f.where === 'all' || j.where === f.where) &&
      (!q || `${j.title} ${j.company} ${j.location}`.toLowerCase().includes(q)),
  );
  const dir = f.dir === 'asc' ? 1 : -1;
  const key = { score: (j) => j.score, company: (j) => j.company.toLowerCase(), firstSeen: (j) => j.firstSeen ?? '' }[f.sort];
  return rows.sort((a, b) => (key(a) > key(b) ? dir : key(a) < key(b) ? -dir : 0));
}

function jobsTable() {
  const f = state.filters;
  const th = (key, label) =>
    `<th${f.sort === key ? ` aria-sort="${f.dir === 'asc' ? 'ascending' : 'descending'}"` : ''}><button type="button" data-sort="${key}">${label}</button></th>`;
  const rows = filteredJobs();
  const table = rows.length
    ? `<table class="jobs"><thead><tr>${th('score', 'Score')}${th('company', 'Role')}<th>Where</th><th>Source</th><th>Resume</th><th>Status</th>${th('firstSeen', 'Found')}</tr></thead>
        <tbody>${rows
          .map(
            (j) => `<tr data-job="${j.id}" tabindex="0">
              <td>${scoreCell(j.score)}</td>
              <td><div class="role-title">${esc(j.title)}</div><div class="role-company">${esc(j.company)}${j.seniorFlag ? ' · <span class="flag">Senior</span>' : ''}${j.blockers.length ? ` · <span class="flag">${esc(j.blockers.map((b) => BLOCKER[b] ?? b).join(', '))}</span>` : ''}</div></td>
              <td>${esc(WHERE[j.where])}</td>
              <td class="muted">${esc(j.source === 'google_jobs' ? `Google → ${atsName(j.ats)}` : atsName(j.ats))}</td>
              <td>${j.hasResume ? '<span class="resume-ok">✓ Ready</span>' : '<span class="subtle">–</span>'}</td>
              <td>${jobChip(j)}</td>
              <td class="muted">${fmtDate(j.firstSeen)}</td>
            </tr>`,
          )
          .join('')}</tbody></table>`
    : '<div class="empty"><strong>No jobs match these filters</strong><button class="btn btn-sm" type="button" data-clear-filters>Clear filters</button></div>';
  return { table, count: `${rows.length} of ${state.jobs.length} jobs` };
}

function viewJobs() {
  setTitle('Jobs', `Every ${state.summary.roleFamily === 'qa' ? 'QA ' : ''}job in ${WHERE.dfw} or remote, scored against ${state.summary.person?.managedBy ? `${state.summary.profileName.split(' ')[0]}'s` : 'your'} master resume`);
  const f = state.filters;
  const seg = (name, options) =>
    `<div class="seg" role="group" aria-label="${esc(name)}">${options
      .map(([v, l]) => `<button type="button" data-filter="${name}" data-value="${v}" aria-pressed="${f[name] === v}">${esc(l)}</button>`)
      .join('')}</div>`;
  const { table, count } = jobsTable();
  return `
    <div class="toolbar">
      <label class="search"><span class="ico ico-search" aria-hidden="true"></span><input id="q" type="search" placeholder="Search title, company, city" value="${esc(f.q)}" aria-label="Search jobs"></label>
      ${seg('decision', [['all', 'All'], ['auto', 'Auto'], ['review', 'Review'], ['skip', 'Skip']])}
      ${seg('where', [['all', 'Anywhere'], ['dfw', WHERE.dfw], ['remote_us', 'Remote']])}
      <span class="count-note" id="jobs-count" aria-live="polite">${count}</span>
    </div>
    <div class="card table-wrap" id="jobs-table">${table}</div>`;
}

// ---------------------------------------------------------------- review
function viewReview() {
  const queue = state.jobs.filter((j) => j.decision === 'review' && !['approved', 'dismissed', 'applied', 'closed'].includes(j.status));
  const yours = state.jobs.filter((j) => j.youApply);
  setTitle('Review queue', `${queue.length} jobs need your decision before anything is sent`);
  const mine = yours.length
    ? `<div class="card card-pad you-apply" id="you-apply">
        <div class="card-head"><h2>Only you can apply</h2><span class="subtle">${yours.length} job${yours.length === 1 ? '' : 's'} you approved or that scored 80+, which the bot can't send</span></div>
        <ul class="plain">${yours
          .map(
            (j) => `<li class="ya-row">${ring(j.score, true)}
              <div class="ya-main"><div class="rcard-title">${esc(j.title)}</div><div class="role-company">${esc(j.company)} · ${esc(WHERE[j.where])}</div><div class="subtle">${esc(j.youApply)}</div></div>
              <div class="rcard-actions">
                ${safeUrl(j.applyUrl ?? j.listingUrl) ? `<a class="btn btn-sm btn-primary" href="${esc(safeUrl(j.applyUrl ?? j.listingUrl))}" target="_blank" rel="noopener noreferrer">Open posting</a>` : ''}
                <button class="btn btn-sm" data-applied="${j.id}" type="button">I applied</button>
                <button class="btn btn-sm btn-ghost" data-job="${j.id}" type="button">Details</button>
              </div></li>`,
          )
          .join('')}</ul></div>`
    : '';
  if (!queue.length) return `${mine}<div class="card empty"><strong>Nothing waiting on you</strong>New jobs that need a decision will show up here.</div>`;
  return `${mine}<div class="grid cards">${queue
    .map(
      (j) => `<article class="card rcard">
        <div class="rcard-head">${ring(j.score, true)}
          <div><div class="rcard-title">${esc(j.title)}</div><div class="role-company">${esc(j.company)} · ${esc(WHERE[j.where])}</div></div>
        </div>
        ${j.blockers.length ? `<div class="callout${j.blockers.includes('suspicious') ? ' callout-bad' : ''}"><b>Needs a look:</b> ${esc(j.blockers.map((b) => BLOCKER[b] ?? b).join(', '))}</div>` : ''}
        ${j.topReason ? `<div class="rcard-why"><b>Fits:</b> ${esc(j.topReason)}</div>` : ''}
        ${j.topGap ? `<div class="rcard-why"><b>Gap:</b> ${esc(j.topGap)}</div>` : ''}
        <div class="rcard-actions">
          <button class="btn btn-sm btn-good" data-action="approve" data-id="${j.id}" type="button">Approve</button>
          <button class="btn btn-sm" data-action="skip" data-id="${j.id}" type="button">Skip</button>
          <button class="btn btn-sm btn-ghost" data-job="${j.id}" type="button">Details</button>
          ${safeUrl(j.applyUrl ?? j.listingUrl) ? `<a class="btn btn-sm btn-ghost" href="${esc(safeUrl(j.applyUrl ?? j.listingUrl))}" target="_blank" rel="noopener noreferrer">Open posting</a>` : ''}
        </div>
      </article>`,
    )
    .join('')}</div>`;
}

// ---------------------------------------------------------------- applications
const COLUMNS = [
  ['applied', 'Applied'],
  ['response', 'Response'],
  ['interview', 'Interview'],
  ['offer', 'Offer'],
  ['closed', 'Closed'],
];
async function viewApplications() {
  setTitle('Applications', 'Update the status by hand as companies respond. The Excel file updates automatically.');
  const apps = await api('/api/applications');
  if (!apps.length) {
    return `<div class="card empty"><strong>No applications yet</strong>
      The bot hasn't applied anywhere yet. If you apply to a job yourself, open it and click <b>I applied</b>, and it will show up here and in the Excel file.</div>`;
  }
  const colOf = (a) => (a.status === 'rejected' || a.status === 'withdrawn' ? 'closed' : a.status);
  return `<div class="board">${COLUMNS.map(([key, label]) => {
    const items = apps.filter((a) => colOf(a) === key);
    return `<section class="col" aria-label="${label}"><div class="col-head"><span>${label}</span><span class="subtle">${items.length}</span></div>
      ${items
        .map(
          (a) => `<div class="acard">
            <div class="acard-title" data-job="${a.jobId}" role="button" tabindex="0">${esc(a.title)}</div>
            <div class="role-company">${esc(a.company)}</div>
            <div class="acard-meta"><span class="method method-${a.method}">${a.method === 'bot' ? 'Bot' : 'You'}</span>${fmtDate(a.appliedAt)}${a.score !== null ? `<span class="score-pill score-${band(a.score)}">${a.score}</span>` : ''}</div>
            <select class="status-select" data-status-for="${a.jobId}" aria-label="Status for ${esc(a.title)} at ${esc(a.company)}">${Object.entries(APP_STATUS)
              .map(([v, [, l]]) => `<option value="${v}"${v === a.status ? ' selected' : ''}>${l}</option>`)
              .join('')}</select>
          </div>`,
        )
        .join('') || '<div class="subtle" style="padding:6px">–</div>'}
    </section>`;
  }).join('')}</div>`;
}

// ---------------------------------------------------------------- insights
function barChart(data, { label, valueLabel }) {
  // Single series (one hue): vertical bars, 4px rounded tops anchored to the baseline.
  // Drawn at the container's real width so axis text stays 11px instead of scaling with the SVG.
  const W = Math.max(320, Math.round(($('#view')?.clientWidth ?? 680) - 44)), H = 220, pad = { l: 32, r: 8, t: 10, b: 28 };
  const max = Math.max(1, ...data.map((d) => d.value));
  const ticks = max <= 4 ? max : 4;
  const bw = (W - pad.l - pad.r) / data.length;
  const y = (v) => pad.t + (H - pad.t - pad.b) * (1 - v / max);
  const grid = Array.from({ length: ticks + 1 }, (_, i) => Math.round((max / ticks) * i))
    .map((v) => `<line class="grid-line" x1="${pad.l}" x2="${W - pad.r}" y1="${y(v)}" y2="${y(v)}"/><text class="axis-label" x="${pad.l - 6}" y="${y(v) + 4}" text-anchor="end">${v}</text>`)
    .join('');
  const bars = data
    .map((d, i) => {
      const w = Math.min(bw * 0.6, 40);
      const x = pad.l + i * bw + (bw - w) / 2;
      const top = y(d.value);
      const base = H - pad.b;
      const r = Math.min(4, w / 2, base - top);
      const path = d.value
        ? `M${x},${base} V${top + r} Q${x},${top} ${x + r},${top} H${x + w - r} Q${x + w},${top} ${x + w},${top + r} V${base} Z`
        : '';
      const tip = esc(`${d.label}: ${d.value} ${valueLabel}`);
      return `<rect class="hit" x="${pad.l + i * bw}" y="${pad.t}" width="${bw}" height="${H - pad.t - pad.b}" data-tip="${tip}"/>
        ${path ? `<path class="bar" d="${path}"/>` : ''}
        ${i % 2 === 0 || data.length <= 8 ? `<text class="axis-label" x="${x + w / 2}" y="${H - 8}" text-anchor="middle">${esc(d.short)}</text>` : ''}`;
    })
    .join('');
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${esc(label)}">${grid}${bars}</svg>`;
}

function rateBars(rows) {
  if (!rows.length) return '<div class="subtle">No applications yet.</div>';
  return rows
    .map(
      (r) => `<div class="hbar"><span class="hbar-label">${esc(atsName(r.key))}</span>
        <span class="hbar-track"><span class="hbar-fill" style="width:${r.rate ? Math.max(2, r.rate * 100) : 0}%"></span></span>
        <span class="hbar-value">${pct(r.rate)}</span></div>
        <div class="subtle" style="margin:-4px 0 4px 162px">${r.interviews} of ${r.applied} reached an interview</div>`,
    )
    .join('');
}

async function viewInsights() {
  setTitle('Insights', 'Use these to tune the auto-apply threshold in rules.yaml');
  const s = await api('/api/stats');
  const weekly = s.perWeek.map((w) => ({
    label: `Week of ${fmtDate(`${w.weekStart}T12:00:00Z`)}`,
    short: new Date(`${w.weekStart}T12:00:00Z`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }),
    value: w.count,
  }));
  const table = (rows, head) =>
    `<details class="table-toggle"><summary>Show as table</summary><table class="data-table"><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table></details>`;
  return `
    <div class="grid" style="gap:16px">
      <div class="card card-pad">
        <div class="card-head"><h2>Applications per week</h2><span class="subtle">last 12 weeks · ${s.total} total</span></div>
        ${barChart(weekly, { label: 'Applications per week, last 12 weeks', valueLabel: 'applications' })}
        ${table(weekly.map((w) => `<tr><td>${esc(w.label)}</td><td class="num">${w.value}</td></tr>`).join(''), '<th>Week</th><th class="num">Applications</th>')}
      </div>
      <div class="grid two-col">
        <div class="card card-pad"><h2>Interview rate by source</h2>${rateBars(s.bySource)}</div>
        <div class="card card-pad"><h2>Interview rate by fit score</h2>${rateBars(s.byScoreBand)}
          <p class="subtle" style="margin-top:10px">If 70-79 interviews as often as 80+, lower <code>auto_submit_min_score</code>; if not, raise it.</p></div>
      </div>
    </div>`;
}

// ---------------------------------------------------------------- activity
const RUN_ATTEMPT_LABELS = [['submitted', 'sent'], ['unconfirmed', 'sent (unconfirmed)'], ['ready', 'ready (dry run)'], ['needs_review', 'need answers'], ['blocked', 'stopped at a wall'], ['closed', 'closed'], ['error', 'errors']];

function sourcesCard(sources) {
  if (!sources?.length) return '';
  const failing = sources.filter((s) => s.failingRuns > 0);
  const row = (s) => {
    const [name, ats] = s.name.match(/^(.*) \((\w+)\)$/)?.slice(1) ?? [s.name, null];
    const status = s.failingRuns
      ? `<span class="chip chip-bad">Failing ${s.failingRuns} run${s.failingRuns === 1 ? '' : 's'}</span>`
      : chip(['chip-good', 'OK']);
    const detail = s.failingRuns
      ? `${esc(shortError(s.lastError))}${s.lastOkAt ? ` · last worked ${esc(fmtDate(s.lastOkAt))}` : ' · has not worked yet'}`
      : `${s.lastFetched ?? 0} jobs last run`;
    return `<tr><td><div class="role-title">${esc(name)}</div>${ats ? `<div class="role-company">${esc(atsName(ats))}</div>` : ''}</td><td>${status}</td><td class="muted">${detail}</td></tr>`;
  };
  return `<div class="card table-wrap">
    <div class="card-head card-pad-x"><h2>Job sources</h2><span class="subtle">${failing.length ? `${failing.length} of ${sources.length} failing` : `all ${sources.length} healthy`} · last 10 runs</span></div>
    <table class="jobs runs"><thead><tr><th>Source</th><th>Status</th><th>Details</th></tr></thead><tbody>${sources.map(row).join('')}</tbody></table>
  </div>`;
}
// "HTTP 429 for https://…/jobs: body" → "HTTP 429 (rate-limited)"
function shortError(e) {
  if (!e) return '';
  const code = e.match(/HTTP (\d{3})/)?.[1];
  if (code === '429') return 'Rate-limited (HTTP 429)';
  if (code) return `HTTP ${code}`;
  return e.length > 80 ? `${e.slice(0, 79)}…` : e;
}

async function viewActivity() {
  setTitle('Activity', 'Every scheduled run and every form the bot opened. Nothing happens off the record.');
  const act = await api('/api/activity');
  const runs = act.runs;
  const chartData = [...act.discoveries].reverse().map((r) => ({
    label: `${fmtDate(r.startedAt)} ${fmtTime(r.startedAt)}: ${r.newJobs} new jobs`,
    short: new Date(r.startedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }),
    value: r.newJobs,
  }));
  const runRow = (r) => {
    const x = r.summary;
    const mins = r.finishedAt ? Math.max(1, Math.round((new Date(r.finishedAt) - new Date(r.startedAt)) / 60000)) : null;
    const outcomes = x ? RUN_ATTEMPT_LABELS.filter(([k]) => x.attempts[k]).map(([k, l]) => `${x.attempts[k]} ${l}`).join(', ') : '';
    const status = !r.finishedAt
      ? chip(stillRunning(r) ? ['chip-accent', 'Running'] : ['chip-bad', 'Did not finish'])
      : x?.errors?.length
        ? `<span class="chip chip-warn" title="${esc(x.errors.join('\n'))}">${x.errors.length} problem${x.errors.length === 1 ? '' : 's'}</span>`
        : chip(['chip-good', 'OK']);
    return `<tr>
      <td><div class="role-title">${fmtDate(r.startedAt)}</div><div class="role-company">${fmtTime(r.startedAt)}${mins ? ` · ${mins} min` : ''}${x?.dryRun ? ' · dry run' : ''}</div></td>
      <td class="num">${x?.newJobs ?? '–'}</td>
      <td class="num">${x?.resumesBuilt ?? '–'}</td>
      <td class="num">${x?.applied ?? '–'}</td>
      <td class="muted">${esc(outcomes) || '–'}</td>
      <td>${x?.googleSearched ? '<span class="subtle">✓</span>' : ''}</td>
      <td>${status}</td>
    </tr>`;
  };
  return `
    <div class="grid" style="gap:16px">
      <div class="card card-pad">
        <div class="card-head"><h2>New jobs per search</h2><span class="subtle">last ${chartData.length} job searches</span></div>
        ${chartData.length ? barChart(chartData, { label: 'New jobs found per pipeline run', valueLabel: 'new jobs' }) : '<div class="empty-sm">No runs yet. The daily schedule records each run here.</div>'}
      </div>
      ${sourcesCard(act.sources)}
      <div class="grid">
        <div class="card table-wrap">
          <div class="card-head card-pad-x"><h2>Runs</h2><span class="subtle">daily at 8:30 by launchd</span></div>
          ${
            runs.length
              ? `<table class="jobs runs"><thead><tr><th>When</th><th class="num">New</th><th class="num">Resumes</th><th class="num">Applied</th><th>Forms</th><th>Google</th><th>Status</th></tr></thead><tbody>${runs.map(runRow).join('')}</tbody></table>`
              : '<div class="empty-sm card-pad">No scheduled runs recorded yet. Each run of <code>run</code> appears here.</div>'
          }
        </div>
        <div class="card card-pad">
          <div class="card-head"><h2>Form attempts</h2><span class="subtle">latest first</span></div>
          ${
            act.attempts.length
              ? `<ul class="feed">${act.attempts
                  .slice(0, 14)
                  .map(
                    (a) => `<li data-job="${a.jobId}" role="button" tabindex="0"><span class="feed-body">${chip(ATTEMPT[a.outcome] ?? ['chip-neutral', a.outcome])} <b>${esc(a.company)}</b> · ${esc(a.title)}${a.reason ? `<span class="feed-reason">${esc(a.reason)}</span>` : ''}</span><span class="feed-at">${esc(ago(a.at))}</span></li>`,
                  )
                  .join('')}</ul>`
              : '<div class="empty-sm">The bot has not opened any forms yet.</div>'
          }
        </div>
      </div>
    </div>`;
}

// ---------------------------------------------------------------- people
function switchPerson(id, rerender = true) {
  state.profile = id && id !== state.people[0]?.id ? id : null;
  if (state.profile) localStorage.setItem('profile', state.profile);
  else localStorage.removeItem('profile');
  Object.assign(state.filters, { q: '', decision: 'all', where: 'all' });
  if (rerender) refresh().then(() => toast(`Now showing ${state.summary.profileName}`));
}

function renderSwitcher() {
  const sel = $('#person-switch select');
  const current = state.summary.person?.id;
  sel.innerHTML =
    state.people.map((p) => `<option value="${esc(p.id)}"${p.id === current ? ' selected' : ''}>${esc(p.name)}${p.managedBy ? '' : ' (you)'}</option>`).join('') +
    '<option value="__add">+ Add a person…</option>';
}

const initials = (name) => name.split(/\s+/).map((w) => w[0] ?? '').join('').slice(0, 2).toUpperCase();

function permissionBlock(p) {
  if (!p.managedBy) return '<div class="subtle">Your own profile</div>';
  if (p.permission) return `<div class="perm perm-ok"><span class="ico ico-check" aria-hidden="true"></span>Permission from ${esc(p.permission.grantedBy)} · ${esc(p.permission.how)} · ${fmtDate(`${p.permission.at}T12:00:00Z`)}</div>`;
  return `<form class="perm-form" data-authorize="${esc(p.id)}">
      <div class="perm perm-missing">No permission recorded: dry runs only</div>
      <label class="check"><input type="checkbox" name="confirm" required> ${esc(p.name)} has told me I may apply to jobs on their behalf</label>
      <div class="row">
        <input name="grantedBy" value="${esc(p.name)}" aria-label="Their name as they gave permission" required>
        <select name="how" aria-label="How they gave permission">${['Text message', 'Email', 'In person', 'Phone call'].map((h) => `<option>${h}</option>`).join('')}</select>
        <button class="btn btn-sm btn-primary" type="submit">Record permission</button>
      </div>
    </form>`;
}

async function viewPeople() {
  setTitle('People', 'Run the same pipeline for anyone who has asked you to: their resume, their answers, their permission.');
  const people = await api('/api/people');
  return `<div class="grid cards">
    ${people
      .map(
        (p) => `<article class="card person${p.id === state.summary.person?.id ? ' person-current' : ''}">
          <div class="person-head">
            <span class="avatar" aria-hidden="true">${esc(initials(p.name))}</span>
            <div><div class="rcard-title">${esc(p.name)}</div><div class="role-company">${p.managedBy ? `Managed by ${esc(p.managedBy)}` : 'You'}</div></div>
            ${p.readiness.canSubmit ? chip(['chip-good', 'Applying']) : chip(['chip-warn', 'Dry runs only'])}
          </div>
          <div class="person-stats">
            <div><b>${p.counts.found}</b><span>jobs</span></div>
            <div><b>${p.counts.applied}</b><span>applied</span></div>
            <div><b>${p.counts.interviews}</b><span>interviews</span></div>
            <div><b>${p.counts.waiting}</b><span>to review</span></div>
          </div>
          ${permissionBlock(p)}
          <div class="rcard-actions">
            ${p.id === state.summary.person?.id ? '<span class="subtle">Showing now</span>' : `<button class="btn btn-sm" type="button" data-switch="${esc(p.id)}">Show dashboard</button>`}
          </div>
        </article>`,
      )
      .join('')}
    <a class="card person person-add" href="#/people/new">
      <span class="add-plus" aria-hidden="true">+</span>
      <span class="rcard-title">Add a person</span>
      <span class="subtle">Upload their resume. Takes about two minutes.</span>
    </a>
  </div>`;
}

// ---- "Add a person": resume → review → their answers → permission
const wiz = { step: 1, draft: null, data: {} };
const STEPS = ['Resume', 'Review', 'Their answers', 'Permission'];

function stepper() {
  return `<ol class="stepper">${STEPS.map((s, i) => `<li class="${i + 1 < wiz.step ? 'done' : i + 1 === wiz.step ? 'now' : ''}"><span>${i + 1}</span>${esc(s)}</li>`).join('')}</ol>`;
}

const field = (name, label, value = '', attrs = '') =>
  `<label class="field"><span>${esc(label)}</span><input name="${name}" value="${esc(value)}" ${attrs}></label>`;
const yesNo = (name, label, value) =>
  `<fieldset class="field yn"><legend>${esc(label)}</legend>
    <label><input type="radio" name="${name}" value="yes" required${value === true ? ' checked' : ''}> Yes</label>
    <label><input type="radio" name="${name}" value="no"${value === false ? ' checked' : ''}> No</label></fieldset>`;

function viewAddPerson() {
  setTitle('Add a person', 'Everything comes from their resume and their own answers. Nothing is guessed.');
  const d = wiz.draft;
  const v = wiz.data;
  let body = '';
  if (wiz.step === 1) {
    body = `<form class="card card-pad wiz" data-wiz="1">
      <h2>Their resume</h2>
      <label class="drop" id="drop">
        <input type="file" name="file" accept="application/pdf,.pdf" hidden>
        <span class="ico ico-file" aria-hidden="true"></span>
        <b>Choose a PDF</b><span class="subtle">or drop it here</span>
        <span class="drop-name" id="drop-name"></span>
      </label>
      <details class="table-toggle"><summary>Or paste the resume as text</summary><textarea name="text" rows="8" placeholder="Paste the whole resume here"></textarea></details>
      <p class="subtle">The resume is read on this computer and saved only in <code>profiles/</code> (never committed, never uploaded).</p>
      <div class="wiz-actions"><a class="btn btn-ghost" href="#/people">Cancel</a><button class="btn btn-primary" type="submit">Read resume</button></div>
    </form>`;
  } else if (wiz.step === 2) {
    const m = d.master;
    body = `<form class="card card-pad wiz" data-wiz="2">
      <h2>Check what was read</h2>
      ${d.warnings.length ? `<div class="callout"><b>Please check:</b><ul class="plain cons">${d.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul></div>` : '<div class="callout callout-ok">Everything was found. Give it a quick look.</div>'}
      <div class="form-grid">
        ${field('firstName', 'Legal first name', v.firstName ?? d.suggest.firstName, 'required')}
        ${field('lastName', 'Legal last name', v.lastName ?? d.suggest.lastName, 'required')}
        ${field('email', 'Email', v.email ?? d.email, 'type="email" required')}
        ${field('phone', 'Phone', v.phone ?? d.phone, 'required')}
        ${field('city', 'City', v.city ?? d.suggest.city, 'required')}
        ${field('state', 'State (2 letters)', v.state ?? d.suggest.state, 'required maxlength="2" pattern="[A-Za-z]{2}"')}
        ${field('linkedin', 'LinkedIn', v.linkedin ?? d.linkedin)}
        ${field('years', 'Years of experience', v.years ?? d.experienceYears, 'type="number" min="0" max="60" step="0.5" required')}
      </div>
      <label class="field"><span>Summary (top of every resume)</span><textarea name="summary" rows="3" required>${esc(v.summary ?? m.summaries[0]?.text ?? '')}</textarea></label>
      <h3 class="wiz-h">Jobs to look for</h3>
      <div class="form-grid">
        ${field('titles', 'Job titles, comma separated', v.titles ?? d.suggest.titles.join(', '), 'required')}
        ${field('nearby', 'Nearby cities that also count, comma separated', v.nearby ?? '')}
        ${field('industries', 'Industries that are a plus, comma separated', v.industries ?? '')}
        <label class="check"><input type="checkbox" name="remote"${v.remote === false ? '' : ' checked'}> Include remote (US) jobs</label>
      </div>
      <h3 class="wiz-h">From the resume <span class="subtle">· used word for word, never changed or added to</span></h3>
      <div class="resume-preview">
        <div><b>Skills</b> ${m.skills.map((s) => `<div class="subtle">${esc(s.category)}: ${esc(s.items.join(', '))}</div>`).join('') || '<div class="subtle">none found</div>'}</div>
        ${m.experience
          .map(
            (e, i) => `<div><b>${esc(e.title)}</b> · ${esc(e.company)}${e.location ? ` <span class="subtle">· ${esc(e.location)}</span>` : ''}
              <div class="role-dates">
                <label class="field"><span>Start (YYYY-MM)</span><input name="start-${i}" value="${esc(v.dates?.[i]?.start ?? e.start)}" placeholder="2023-06" required pattern="\\d{4}-(0[1-9]|1[0-2])"></label>
                <label class="field"><span>End (YYYY-MM or present)</span><input name="end-${i}" value="${esc(v.dates?.[i]?.end ?? e.end)}" placeholder="present" required pattern="\\d{4}-(0[1-9]|1[0-2])|[Pp]resent"></label>
              </div>
              <ul>${e.bullets.map((b) => `<li>${esc(b.text)}</li>`).join('')}</ul></div>`,
          )
          .join('')}
        ${m.education.length ? `<div><b>Education</b>${m.education.map((x) => `<div class="subtle">${esc(x.line)}</div>`).join('')}</div>` : ''}
      </div>
      <div class="wiz-actions"><button class="btn btn-ghost" type="button" data-wiz-back>Back</button><button class="btn btn-primary" type="submit">Next</button></div>
    </form>`;
  } else if (wiz.step === 3) {
    const arr = v.arrangements ?? [];
    body = `<form class="card card-pad wiz" data-wiz="3">
      <h2>${esc(v.firstName)}'s answers</h2>
      <p class="subtle">Ask ${esc(v.firstName)}. These go on real applications in their name, so don't fill them in for them. Questions not covered here go to the review queue instead of being guessed.</p>
      <div class="form-grid">
        ${yesNo('authorized', 'Legally authorized to work in the US?', v.authorized)}
        ${yesNo('sponsorship', 'Will need visa sponsorship now or later?', v.sponsorship)}
        ${yesNo('over18', 'At least 18 years old?', v.over18)}
        ${yesNo('background', 'OK with a background check?', v.background)}
        ${yesNo('relocate', 'Willing to relocate?', v.relocate)}
        <fieldset class="field yn"><legend>Work arrangements they accept</legend>
          ${['remote', 'hybrid', 'onsite'].map((a) => `<label><input type="checkbox" name="arr" value="${a}"${arr.includes(a) ? ' checked' : ''}> ${a[0].toUpperCase() + a.slice(1)}</label>`).join('')}
        </fieldset>
        ${field('notice', 'Notice period (weeks)', v.notice ?? 2, 'type="number" min="0" max="26" required')}
        ${field('salary', 'Expected salary (USD, optional; only used when a form requires it)', v.salary ?? '', 'type="number" min="0" step="1000"')}
      </div>
      <label class="check"><input type="checkbox" name="consent"${v.consent ? ' checked' : ''}> ${esc(v.firstName)} agrees the bot may tick required "I agree to the privacy policy" boxes on application forms</label>
      <p class="subtle">Demographic questions (gender, race, veteran, disability) are always answered "decline to self-identify".</p>
      <div class="wiz-actions"><button class="btn btn-ghost" type="button" data-wiz-back>Back</button><button class="btn btn-primary" type="submit">Next</button></div>
    </form>`;
  } else {
    body = `<form class="card card-pad wiz" data-wiz="4">
      <h2>Permission</h2>
      <p>The bot will send applications <b>in ${esc(v.firstName)}'s name</b>, with their resume and answers. Only do this if they asked you to.</p>
      <label class="check"><input type="checkbox" name="granted"${v.granted ? ' checked' : ''}> ${esc(v.firstName)} ${esc(v.lastName)} has told me I may apply to jobs on their behalf</label>
      <div class="form-grid">
        ${field('grantedBy', 'Their name, as they gave permission', v.grantedBy ?? `${v.firstName} ${v.lastName}`)}
        <label class="field"><span>How they told you</span><select name="how">${['Text message', 'Email', 'In person', 'Phone call'].map((h) => `<option${h === v.how ? ' selected' : ''}>${h}</option>`).join('')}</select></label>
      </div>
      <p class="subtle">Without this, ${esc(v.firstName)}'s profile still finds, ranks and tailors, and dry-runs forms, but never submits. You can record permission later on the People page.</p>
      <div class="wiz-actions"><button class="btn btn-ghost" type="button" data-wiz-back>Back</button><button class="btn btn-primary" type="submit">Create ${esc(v.firstName)}'s profile</button></div>
    </form>`;
  }
  return `<div class="wiz-wrap">${stepper()}${body}</div>`;
}

const list = (s) => String(s ?? '').split(',').map((x) => x.trim()).filter(Boolean);

async function wizardSubmit(form) {
  const step = Number(form.dataset.wiz);
  const f = new FormData(form);
  if (step === 1) {
    const file = form.querySelector('input[type=file]').files[0];
    const text = f.get('text');
    if (!file && !String(text ?? '').trim()) throw new Error('Choose a PDF or paste the resume text');
    const btn = form.querySelector('button[type=submit]');
    btn.disabled = true;
    btn.textContent = 'Reading…';
    try {
      const body = file ? { pdfBase64: await fileBase64(file) } : { text };
      wiz.draft = await post('/api/people/draft', body);
      wiz.data = {};
    } finally {
      btn.disabled = false;
      btn.textContent = 'Read resume';
    }
  } else if (step === 2) {
    Object.assign(wiz.data, {
      firstName: f.get('firstName'), lastName: f.get('lastName'), email: f.get('email'), phone: f.get('phone'),
      city: f.get('city'), state: String(f.get('state')).toUpperCase(), linkedin: f.get('linkedin'), years: f.get('years'),
      summary: f.get('summary'), titles: f.get('titles'), nearby: f.get('nearby'), industries: f.get('industries'), remote: f.get('remote') === 'on',
      dates: wiz.draft.master.experience.map((_, i) => ({ start: String(f.get(`start-${i}`)).trim(), end: String(f.get(`end-${i}`)).trim().toLowerCase() })),
    });
  } else if (step === 3) {
    const yn = (k) => f.get(k) === 'yes';
    Object.assign(wiz.data, {
      authorized: yn('authorized'), sponsorship: yn('sponsorship'), over18: yn('over18'), background: yn('background'), relocate: yn('relocate'),
      arrangements: f.getAll('arr'), notice: f.get('notice'), salary: f.get('salary'), consent: f.get('consent') === 'on',
    });
  } else {
    Object.assign(wiz.data, { granted: f.get('granted') === 'on', grantedBy: f.get('grantedBy'), how: f.get('how') });
    return createPerson();
  }
  wiz.step = step + 1;
  render();
}

function fileBase64(file) {
  return new Promise((resolve, reject) => {
    if (file.size > 5_000_000) return reject(new Error('That PDF is over 5 MB'));
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1]);
    r.onerror = () => reject(new Error('Could not read the file'));
    r.readAsDataURL(file);
  });
}

async function createPerson() {
  const v = wiz.data;
  const name = `${v.firstName} ${v.lastName}`;
  const where = `${v.city}, ${v.state}`;
  const master = structuredClone(wiz.draft.master);
  master.contact = { ...master.contact, name, email: v.email, phone: v.phone, location: where, ...(v.linkedin ? { linkedin: v.linkedin } : {}) };
  master.summaries = [{ id: 'sum-resume', approved: true, text: String(v.summary).trim() }];
  master.experience = master.experience.map((e, i) => ({ ...e, ...(v.dates?.[i] ?? {}) }));
  const me = state.people.find((p) => !p.managedBy);
  const body = {
    managedBy: me?.name ?? 'Me',
    contact: { firstName: v.firstName, lastName: v.lastName, email: v.email, phone: v.phone, ...(v.linkedin ? { linkedin: v.linkedin } : {}) },
    location: { city: v.city, state: v.state },
    experienceYears: Number(v.years),
    master,
    targets: { titles: list(v.titles), nearbyCities: list(v.nearby), remoteUs: v.remote, industries: list(v.industries).map((x) => x.toLowerCase()) },
    answers: {
      authorizedToWorkInUs: v.authorized, requiresSponsorship: v.sponsorship, salaryUsd: v.salary ? Number(v.salary) : null,
      noticeWeeks: Number(v.notice), willingToRelocate: v.relocate, arrangements: v.arrangements, over18: v.over18,
      backgroundCheckOk: v.background, consentDataProcessing: v.consent,
    },
    authorization: v.granted ? { grantedBy: v.grantedBy, how: v.how } : null,
  };
  const { id } = await post('/api/people', body);
  Object.assign(wiz, { step: 1, draft: null, data: {} });
  switchPerson(id, false);
  location.hash = '#/overview';
  await refresh();
  toast(`${name} added${v.granted ? '' : ' (dry runs only until permission is recorded)'}. Their first run finds and ranks jobs for them.`);
}

// ---------------------------------------------------------------- drawer
let lastFocus = null;
async function openJob(id) {
  lastFocus = document.activeElement;
  const d = await api(`/api/jobs/${id}`);
  const drawer = $('#drawer');
  const bd = Object.entries(d.breakdown)
    .map(([k, v]) => {
      const max = d.maxPoints[k];
      return `<div class="bd"><span>${esc(k[0].toUpperCase() + k.slice(1))}</span>
        <span class="bd-track"><span class="bd-fill" style="width:${max ? (v / max) * 100 : 0}%"></span></span>
        <span class="bd-val"><b>${v}</b> / ${max}</span></div>`;
    })
    .join('');
  const apply = safeUrl(d.applyUrl);
  const listing = safeUrl(d.listingUrl);
  const app = d.application;
  drawer.innerHTML = `
    <div class="drawer-head">
      <div class="drawer-top">${ring(d.score)}
        <div><h2 class="drawer-title" id="drawer-title">${esc(d.title)}</h2>
        <div class="muted">${esc(d.company)} · ${esc(d.location)}</div>
        <div style="margin-top:6px">${app ? chip(APP_STATUS[app.status]) : chip(DECISION[d.decision])} ${d.seniorFlag ? '<span class="chip chip-warn">Senior level</span>' : ''}</div></div>
        <button class="drawer-close" type="button" aria-label="Close" data-close>×</button>
      </div>
      <div class="drawer-actions">
        ${!app && d.decision !== 'auto' && d.status !== 'approved' ? `<button class="btn btn-sm btn-good" data-action="approve" data-id="${d.id}" type="button">Approve</button>` : ''}
        ${!app && d.status !== 'dismissed' ? `<button class="btn btn-sm" data-action="skip" data-id="${d.id}" type="button">Skip</button>` : ''}
        ${!app && (d.status === 'approved' || d.status === 'dismissed') ? `<button class="btn btn-sm" data-action="reset" data-id="${d.id}" type="button">Undo</button>` : ''}
        ${!app ? `<button class="btn btn-sm btn-primary" data-applied="${d.id}" type="button">I applied</button>` : ''}
        ${d.resume?.ok ? `<a class="btn btn-sm" href="${withProfile(`/api/jobs/${d.id}/resume`)}" target="_blank" rel="noopener">View resume (PDF)</a>` : ''}
        ${apply ? `<a class="btn btn-sm btn-ghost" href="${esc(apply)}" target="_blank" rel="noopener noreferrer">Apply page</a>` : ''}
        ${listing && listing !== apply ? `<a class="btn btn-sm btn-ghost" href="${esc(listing)}" target="_blank" rel="noopener noreferrer">Posting</a>` : ''}
      </div>
    </div>
    <div class="drawer-body">
      ${d.youApply && !app ? `<div class="section"><div class="callout"><b>Only you can apply to this one.</b><br>${esc(d.youApply)}</div></div>` : ''}
      ${
        d.blockers.length
          ? `<div class="section"><h3>Needs a look</h3>${d.blockers
              .map((b) => `<div class="callout${b.kind === 'suspicious' ? ' callout-bad' : ''}" style="margin-bottom:6px"><b>${esc(BLOCKER[b.kind] ?? b.kind)}</b><br><q>${esc(b.evidence)}</q></div>`)
              .join('')}</div>`
          : ''
      }
      <div class="section"><h3>Score breakdown</h3>${bd}</div>
      <div class="section"><h3>Why it fits</h3><ul class="plain pros">${d.reasons.map((r) => `<li>${esc(r)}</li>`).join('') || '<li class="subtle">–</li>'}</ul></div>
      <div class="section"><h3>Gaps</h3><ul class="plain cons">${d.gaps.map((g) => `<li>${esc(g)}</li>`).join('') || '<li class="subtle">None found</li>'}</ul></div>
      <div class="section"><h3>Skills</h3>
        ${d.matchedSkills.map((s) => `<span class="tag">${esc(skillName(s))}</span>`).join('')}
        ${d.missingSkills.map((s) => `<span class="tag tag-missing" title="Not on your master resume">${esc(skillName(s.name))}</span>`).join('')}
        <div class="subtle" style="margin-top:4px">Dashed = the posting asks for it and it isn't on your master resume (never added to a resume).</div>
      </div>
      ${
        d.lastAttempt
          ? `<div class="section"><h3>${d.lastAttempt.mode === 'dry' ? 'Dry run' : 'Application attempt'} · ${fmtDate(d.lastAttempt.at)}</h3>
              <p style="margin:0 0 8px">${chip(ATTEMPT[d.lastAttempt.outcome] ?? ['chip-neutral', d.lastAttempt.outcome])} ${esc(d.lastAttempt.reason ?? '')}</p>
              ${d.lastAttempt.unanswered.length ? `<div class="callout" style="margin-bottom:8px"><b>Questions it could not answer:</b><ul class="plain cons">${d.lastAttempt.unanswered.map((u) => `<li>${esc(u.label)} <span class="subtle">(${esc(u.reason)})</span></li>`).join('')}</ul></div>` : ''}
              ${d.lastAttempt.answers.length ? `<details class="table-toggle"><summary>${d.lastAttempt.answers.length} answers it filled in</summary><table class="data-table"><tbody>${d.lastAttempt.answers.map((a) => `<tr><td>${esc(a.label)}</td><td>${esc(a.value)}</td></tr>`).join('')}</tbody></table></details>` : ''}
              ${
                d.lastAttempt.hasScreenshot
                  ? `<a class="shot" href="${withProfile(`/api/jobs/${d.id}/screenshot`)}" target="_blank" rel="noopener" title="Open full size">
                      <img src="${withProfile(`/api/jobs/${d.id}/screenshot`)}" alt="What the bot saw on the form (${esc(ATTEMPT[d.lastAttempt.outcome]?.[1] ?? d.lastAttempt.outcome)})" loading="lazy"></a>`
                  : ''
              }
            </div>`
          : ''
      }
      <div class="section"><h3>Resume</h3>${
        d.resume
          ? d.resume.ok
            ? `<p style="margin:0">One-page PDF built ${fmtDate(d.resume.builtAt)}. Every line traced to your master resume.</p>`
            : `<div class="callout callout-bad">Blocked: ${esc(d.resume.violations.map((v) => `${v.rule} (${v.detail})`).join('; '))}</div>`
          : '<p class="subtle" style="margin:0">Not built yet (run <code>tailor</code>).</p>'
      }</div>
      ${
        app
          ? `<div class="section"><h3>Application</h3><ul class="plain timeline">${app.history
              .map((h) => `<li><b>${esc(APP_STATUS[h.status]?.[1] ?? h.status)}</b> · ${fmtDate(h.at)}${h.note ? ` · ${esc(h.note)}` : ''}</li>`)
              .join('')}</ul></div>`
          : ''
      }
      <div class="section"><h3>Details</h3><dl class="kv">
        <dt>Found</dt><dd>${fmtDate(d.firstSeen)} via ${esc(atsName(d.source))}</dd>
        <dt>Applies on</dt><dd>${esc(atsName(d.ats))}${apply ? '' : ' (no company page found)'}</dd>
        <dt>Experience</dt><dd>${d.yearsMin === null ? 'not stated' : `${d.yearsMin}+ years`}</dd>
      </dl></div>
      <div class="section"><h3>Job description</h3><div class="desc">${esc(d.description)}</div></div>
    </div>`;
  drawer.hidden = false;
  $('#drawer-backdrop').hidden = false;
  $('[data-close]', drawer).focus();
}
function closeDrawer() {
  $('#drawer').hidden = true;
  $('#drawer-backdrop').hidden = true;
  lastFocus?.focus?.();
}

// ---------------------------------------------------------------- router
const ROUTES = {
  overview: viewOverview, jobs: viewJobs, review: viewReview, applications: viewApplications, activity: viewActivity, insights: viewInsights,
  people: viewPeople, 'people/new': viewAddPerson,
};
// Views that fetch data are async. A newer navigation bumps the token, so a slow render
// that finishes late is dropped instead of overwriting the page the user moved to.
let renderToken = 0;
async function render() {
  const token = ++renderToken;
  const route = (location.hash.replace('#/', '') || 'overview').split('?')[0];
  const view = ROUTES[route] ?? viewOverview;
  document.querySelectorAll('nav a').forEach((a) => a.classList.toggle('active', a.dataset.route === route.split('/')[0]));
  let html;
  let title = null;
  try {
    pendingTitle = null;
    const pending = view();
    title = pendingTitle; // every view titles itself before its first await
    html = await pending;
  } catch (err) {
    html = `<div class="card empty"><strong>Couldn't load this page</strong>${esc(err.message)}</div>`;
  }
  if (token !== renderToken) return;
  applyTitle(title);
  $('#view').innerHTML = html;
  if (state.focusSearch && $('#q')) {
    state.focusSearch = false;
    const q = $('#q');
    q.value = state.filters.q; // includes anything typed while the page loaded
    q.focus();
    q.setSelectionRange(q.value.length, q.value.length);
    if (state.filters.q) q.dispatchEvent(new Event('input', { bubbles: true }));
  }
}

async function refresh(keepView = true) {
  await loadAll();
  if (keepView) await render();
}

// ---------------------------------------------------------------- events
document.addEventListener('click', async (e) => {
  const t = e.target.closest('[data-job],[data-action],[data-applied],[data-close],[data-filter],[data-sort],[data-clear-filters],[data-switch],[data-wiz-back]');
  if (!t) return;
  try {
    if (t.dataset.switch) return switchPerson(t.dataset.switch);
    if (t.dataset.wizBack !== undefined) {
      wiz.step = Math.max(1, wiz.step - 1);
      return render();
    }
    if (t.dataset.clearFilters !== undefined) {
      Object.assign(state.filters, { q: '', decision: 'all', where: 'all' });
      return render();
    }
    if (t.dataset.close !== undefined) return closeDrawer();
    if (t.dataset.filter) {
      state.filters[t.dataset.filter] = t.dataset.value;
      return render();
    }
    if (t.dataset.sort) {
      const f = state.filters;
      f.dir = f.sort === t.dataset.sort && f.dir === 'desc' ? 'asc' : 'desc';
      f.sort = t.dataset.sort;
      return render();
    }
    if (t.dataset.action) {
      await post(`/api/jobs/${t.dataset.id}/review`, { action: t.dataset.action });
      const reopen = !$('#drawer').hidden;
      await refresh();
      // Only promise a submission the bot can actually make.
      const manual = t.dataset.action === 'approve' && state.jobs.find((j) => String(j.id) === t.dataset.id)?.youApply;
      toast(
        manual
          ? 'Approved. The bot can\'t send this one, so it\'s listed under "only you can apply"'
          : { approve: 'Approved: it will be submitted on the next apply run', skip: 'Skipped', reset: 'Undone' }[t.dataset.action],
      );
      if (reopen) await openJob(t.dataset.id);
      return;
    }
    if (t.dataset.applied) {
      await post(`/api/jobs/${t.dataset.applied}/applied`, {});
      toast('Logged as applied. Excel updated.');
      await refresh();
      await openJob(t.dataset.applied);
      return;
    }
    if (t.dataset.job) return openJob(t.dataset.job);
  } catch (err) {
    toast(err.message, true);
  }
});

const PAGE_KEYS = ['overview', 'jobs', 'review', 'applications', 'activity', 'insights', 'people'];
document.addEventListener('keydown', (e) => {
  // After "/", the jobs page may still be loading: keep what's typed meanwhile and put it in the search box.
  if (state.focusSearch && e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey && !e.target.matches('input, select, textarea')) {
    e.preventDefault();
    state.filters.q += e.key;
    return;
  }
  if (e.key === 'Escape' && !$('#drawer').hidden) return closeDrawer();
  if (e.key === 'Enter' && e.target.matches('[data-job]:not(button)')) return openJob(e.target.dataset.job);
  const typing = e.target.matches('input, select, textarea') || e.metaKey || e.ctrlKey || e.altKey;
  if (typing || !$('#drawer').hidden) return;
  if (e.key === '/') {
    e.preventDefault();
    if (location.hash === '#/jobs' && $('#q')) return $('#q').focus();
    state.focusSearch = true; // focused as soon as the jobs page renders; keys typed before that are kept (above)
    state.filters.q = '';
    history.pushState(null, '', '#/jobs');
    render();
  } else if (/^[1-7]$/.test(e.key) && (e.key !== '7' || state.summary?.multiPerson)) {
    location.hash = `#/${PAGE_KEYS[Number(e.key) - 1]}`;
  }
});

document.addEventListener('input', (e) => {
  if (e.target.id === 'q') {
    // Only the results re-render: the input itself stays put, so no keystroke is lost while typing.
    state.filters.q = e.target.value;
    const { table, count } = jobsTable();
    $('#jobs-table').innerHTML = table;
    $('#jobs-count').textContent = count;
  }
});

document.addEventListener('submit', async (e) => {
  const form = e.target;
  if (!form.matches('[data-wiz], [data-authorize]')) return;
  e.preventDefault();
  try {
    if (form.dataset.wiz) return await wizardSubmit(form);
    const f = new FormData(form);
    const p = await post(`/api/people/${form.dataset.authorize}/authorization`, { grantedBy: f.get('grantedBy'), how: f.get('how') });
    toast(`Permission recorded. ${p.name}'s profile can now submit applications.`);
    await refresh();
  } catch (err) {
    toast(err.message, true);
  }
});

// person switcher and the resume drop zone
document.addEventListener('change', (e) => {
  if (e.target.matches('#person-switch select')) {
    if (e.target.value === '__add') {
      renderSwitcher();
      location.hash = '#/people/new';
    } else switchPerson(e.target.value);
  }
  if (e.target.matches('#drop input[type=file]')) $('#drop-name').textContent = e.target.files[0]?.name ?? '';
});
for (const type of ['dragover', 'drop']) {
  document.addEventListener(type, (e) => {
    const drop = e.target.closest?.('#drop');
    if (!drop) return;
    e.preventDefault();
    if (type === 'drop' && e.dataTransfer.files[0]) {
      drop.querySelector('input').files = e.dataTransfer.files;
      $('#drop-name').textContent = e.dataTransfer.files[0].name;
    }
  });
}

document.addEventListener('change', async (e) => {
  const sel = e.target.closest('[data-status-for]');
  if (!sel) return;
  try {
    await post(`/api/applications/${sel.dataset.statusFor}/status`, { status: sel.value });
    toast(`Moved to ${APP_STATUS[sel.value][1]}. Excel updated.`);
    await refresh();
  } catch (err) {
    toast(err.message, true);
  }
});

// chart tooltips
document.addEventListener('mousemove', (e) => {
  const tip = $('#tooltip');
  const hit = e.target.closest?.('[data-tip]');
  if (!hit) return void (tip.hidden = true);
  tip.textContent = hit.dataset.tip;
  tip.hidden = false;
  tip.style.left = `${e.clientX + 12}px`;
  tip.style.top = `${e.clientY - 30}px`;
});

$('#drawer-backdrop').addEventListener('click', closeDrawer);
$('#refresh').addEventListener('click', () => refresh().then(() => toast('Up to date')));

// theme: OS setting by default, toggle overrides and is remembered
const themeLabel = () => {
  const dark = document.documentElement.dataset.theme === 'dark' || (!document.documentElement.dataset.theme && matchMedia('(prefers-color-scheme: dark)').matches);
  $('#theme-label').textContent = dark ? 'Light mode' : 'Dark mode';
};
const saved = localStorage.getItem('theme');
if (saved) document.documentElement.dataset.theme = saved;
themeLabel();
$('#theme-toggle').addEventListener('click', () => {
  const dark = $('#theme-label').textContent === 'Dark mode';
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  localStorage.setItem('theme', document.documentElement.dataset.theme);
  themeLabel();
});

window.addEventListener('hashchange', () => {
  render();
  $('#main').scrollTo?.(0, 0);
  window.scrollTo(0, 0);
});
refresh().catch((err) => {
  $('#view').innerHTML = `<div class="card empty"><strong>Can't reach the dashboard server</strong>${esc(err.message)}. Is <code>npm run bot -- dashboard</code> still running?</div>`;
});
