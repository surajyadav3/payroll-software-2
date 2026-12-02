import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import Header from '@/components/Header';
import Modal from '@/components/Modal';
import { showToast } from '@/components/Toast';
import { useAuth } from '@/context/AuthContext';
import AtsCriteriaModal from '@/components/ats/AtsCriteriaModal';
import AtsReportModal from '@/components/ats/AtsReportModal';
import AtsBulkUploadModal from '@/components/ats/AtsBulkUploadModal';
import {
  listJobPostings, listAllReferrals, advanceReferralStage, getResumeUrl, uploadResume,
  TERMINAL_STAGES, RESUME_ACCEPT, RESUME_MAX_BYTES,
} from '@/services/hiringService';
import {
  getJobCriteria, saveJobCriteria, listScreenings, getScreeningTexts, screenCandidate, rescoreScreening,
  screeningNeeds, attachResume,
} from '@/services/atsService';
import { VERDICTS, normalizeCriteria, suggestCriteriaFromJob, hasCriteria } from '@/lib/ats/atsEngine';
import { fmt } from '@/lib/helpers';
import './AtsScreeningPage.css';

// Resume Screening (ATS) — 20261128_7. Pick a job, set what a good resume
// for it contains, and every candidate's resume is read, scored out of 100
// and ranked, with the reasons. Shortlist / reject straight from the list.

const ROW_STATES = {
  ...VERDICTS,
  pending: { label: 'Reading…', badge: 'badge-secondary', hint: '' },
  no_resume: { label: 'No resume', badge: 'badge-secondary', hint: 'Attach one to screen it' },
};
const STAT_ORDER = ['strong', 'possible', 'weak', 'knocked_out', 'unreadable', 'no_resume'];
const STAT_COLOR = { strong: 'var(--success)', possible: 'var(--primary)', weak: 'var(--warning)', knocked_out: 'var(--danger)', unreadable: 'var(--text-muted)', no_resume: 'var(--border)' };
const DEFAULT_REJECT = 'Resume does not match the job requirements (resume screening)';
const SORT_RANK = { strong: 0, possible: 1, weak: 2, no_criteria: 3, knocked_out: 4, pending: 5, unreadable: 6, no_resume: 7 };

const isSetupError = (e) => e && (e.code === '42P01' || e.code === 'PGRST205' || /ats_(screenings|job_criteria)/.test(e.message || ''));

export default function AtsScreeningPage() {
  const { tenant, profile } = useAuth();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();

  const [jobs, setJobs] = useState([]);
  const [candidates, setCandidates] = useState([]);
  const [baseLoaded, setBaseLoaded] = useState(false);
  const [jobId, setJobId] = useState(params.get('job') || '');
  const [criteriaRow, setCriteriaRow] = useState(undefined); // undefined = loading, null = never set
  const [screenings, setScreenings] = useState({});
  const [jobLoading, setJobLoading] = useState(false);
  const [setupMissing, setSetupMissing] = useState(false);
  const [progress, setProgress] = useState(null);

  const [filters, setFilters] = useState({ q: '', verdict: '', stage: 'active', sort: 'score' });
  const [selected, setSelected] = useState(() => new Set());
  const [showCriteria, setShowCriteria] = useState(false);
  const [savingCriteria, setSavingCriteria] = useState(false);
  const [reportFor, setReportFor] = useState(null);
  const [showUpload, setShowUpload] = useState(false);
  const [rejectIds, setRejectIds] = useState(null);
  const [rejectReason, setRejectReason] = useState(DEFAULT_REJECT);
  const [busy, setBusy] = useState(false);

  const runToken = useRef(0);
  const screeningsRef = useRef({});
  const attachInput = useRef(null);
  const attachTarget = useRef(null);
  useEffect(() => { screeningsRef.current = screenings; }, [screenings]);

  const job = jobs.find((j) => j.id === jobId) || null;
  const criteria = useMemo(() => normalizeCriteria(criteriaRow?.criteria), [criteriaRow]);
  const jobCandidates = useMemo(() => candidates.filter((c) => c.job_posting_id === jobId), [candidates, jobId]);

  // ── Loading ──────────────────────────────────────────────────────────
  const loadCandidates = useCallback(async () => {
    const { data } = await listAllReferrals(tenant.id);
    setCandidates(data);
    return data;
  }, [tenant]);

  useEffect(() => {
    if (!tenant) return;
    (async () => {
      const [{ data: jp }, cands] = await Promise.all([listJobPostings(tenant.id), loadCandidates()]);
      setJobs(jp);
      setBaseLoaded(true);
      setJobId((cur) => {
        if (cur && jp.some((j) => j.id === cur)) return cur;
        // Default: the open job with the most candidates still in play.
        const active = (id) => cands.filter((c) => c.job_posting_id === id && !TERMINAL_STAGES.includes(c.stage)).length;
        const pick = [...jp].sort((a, b) => (a.status === 'Closed') - (b.status === 'Closed') || active(b.id) - active(a.id))[0];
        return pick?.id || '';
      });
    })();
  }, [tenant, loadCandidates]);

  /** Reads new/replaced resumes and re-scores out-of-date ones, three at a time. */
  const runSync = useCallback(async (crit, cands, scrMap) => {
    const token = ++runToken.current;
    const work = cands.map((r) => ({ r, need: screeningNeeds(r, scrMap[r.id], crit) })).filter((w) => w.need);
    if (!work.length) { setProgress(null); return; }
    setProgress({ done: 0, total: work.length });
    const scoreIds = work.filter((w) => w.need === 'score').map((w) => w.r.id);
    const texts = scoreIds.length ? (await getScreeningTexts(scoreIds)).data : new Map();
    let done = 0;
    let failed = null;
    const queue = [...work];
    const worker = async () => {
      while (queue.length && token === runToken.current) {
        const { r, need } = queue.shift();
        const text = texts.get(r.id);
        const res = need === 'score' && text
          ? await rescoreScreening(tenant.id, r, profile.id, text, scrMap[r.id], crit)
          : await screenCandidate(tenant.id, r, profile.id, crit);
        if (token !== runToken.current) return;
        if (res.data) setScreenings((s) => ({ ...s, [r.id]: res.data }));
        else if (res.error) failed = res.error;
        done++;
        setProgress({ done, total: work.length });
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    if (token !== runToken.current) return;
    setProgress(null);
    if (failed) showToast(isSetupError(failed) ? 'Resume screening is not set up yet — the database update is pending.' : `Some resumes could not be saved: ${failed.message}`, 'error');
  }, [tenant, profile]);

  useEffect(() => {
    if (!baseLoaded || !jobId) return;
    let cancelled = false;
    runToken.current++; // stop any run for the previous job
    setJobLoading(true);
    setCriteriaRow(undefined);
    setScreenings({});
    setSelected(new Set());
    setProgress(null);
    (async () => {
      const [{ data: crit, error: critErr }, { data: rows, error: scrErr }] = await Promise.all([getJobCriteria(jobId), listScreenings(jobId)]);
      if (cancelled) return;
      if (isSetupError(critErr) || isSetupError(scrErr)) {
        setSetupMissing(true);
        setCriteriaRow(null);
        setJobLoading(false);
        return;
      }
      const map = Object.fromEntries(rows.map((r) => [r.referral_id, r]));
      setCriteriaRow(crit || null);
      setScreenings(map);
      setJobLoading(false);
      const cands = candidates.filter((c) => c.job_posting_id === jobId);
      runSync(normalizeCriteria(crit?.criteria), cands, map);
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [baseLoaded, jobId]);

  // Deep link from the Pipeline: /resume-screening?job=<id>&candidate=<id> opens that candidate's report.
  useEffect(() => {
    const cid = params.get('candidate');
    if (cid && !jobLoading && criteriaRow !== undefined && jobCandidates.some((c) => c.id === cid)) setReportFor(cid);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jobLoading, criteriaRow, jobCandidates]);

  const closeReport = () => {
    setReportFor(null);
    if (params.get('candidate')) setParams(jobId ? { job: jobId } : {}, { replace: true });
  };

  const chooseJob = (id) => {
    setJobId(id);
    setParams(id ? { job: id } : {}, { replace: true });
  };

  // ── Rows ─────────────────────────────────────────────────────────────
  const rows = useMemo(() => jobCandidates.map((r) => {
    const s = screenings[r.id];
    const state = !r.resume_file_path ? 'no_resume' : !s || s.resume_path !== r.resume_file_path ? 'pending' : s.verdict;
    return { r, s, state, score: state === 'pending' ? null : s?.score ?? null };
  }), [jobCandidates, screenings]);

  const stageRows = rows.filter(({ r }) => (
    filters.stage === 'all' ? true
      : filters.stage === 'active' ? !TERMINAL_STAGES.includes(r.stage)
        : r.stage === filters.stage
  ));
  const counts = stageRows.reduce((m, { state }) => ({ ...m, [state]: (m[state] || 0) + 1 }), {});

  const visible = stageRows
    .filter(({ r, state }) => {
      if (filters.verdict && state !== filters.verdict) return false;
      const q = filters.q.trim().toLowerCase();
      if (!q) return true;
      const s = screenings[r.id];
      return `${r.candidate_name} ${r.candidate_email} ${r.candidate_phone} ${(s?.parsed?.skills_found || []).join(' ')}`.toLowerCase().includes(q);
    })
    .sort((a, b) => {
      if (filters.sort === 'newest') return new Date(b.r.created_at) - new Date(a.r.created_at);
      if (filters.sort === 'experience') return (b.s?.parsed?.experience?.years ?? -1) - (a.s?.parsed?.experience?.years ?? -1);
      const ra = SORT_RANK[a.state] ?? 9;
      const rb = SORT_RANK[b.state] ?? 9;
      // Ranked by score; "Not a match" and unread files go below everyone who could still be hired.
      if ((ra >= 4) !== (rb >= 4)) return ra - rb;
      return (b.score ?? -1) - (a.score ?? -1) || ra - rb || new Date(b.r.created_at) - new Date(a.r.created_at);
    });

  // ── Actions ──────────────────────────────────────────────────────────
  const handleSaveCriteria = async (next) => {
    setSavingCriteria(true);
    const { error } = await saveJobCriteria(tenant.id, jobId, next, profile.id);
    setSavingCriteria(false);
    if (error) return showToast(isSetupError(error) ? 'Resume screening is not set up yet — the database update is pending.' : `Could not save: ${error.message}`, 'error');
    setCriteriaRow({ criteria: next, updated_at: new Date().toISOString() });
    setShowCriteria(false);
    showToast('Criteria saved — ranking candidates', 'success');
    runSync(next, jobCandidates, screeningsRef.current);
  };

  const refreshAndSync = async () => {
    const cands = await loadCandidates();
    runSync(criteria, cands.filter((c) => c.job_posting_id === jobId), screeningsRef.current);
  };

  const openResume = async (path) => {
    const { url, error } = await getResumeUrl(path);
    if (error || !url) return showToast('Could not open resume', 'error');
    window.open(url, '_blank', 'noopener');
  };

  const rescreenOne = async (r) => {
    setBusy(true);
    const { data, error } = await screenCandidate(tenant.id, r, profile.id, criteria);
    setBusy(false);
    if (error) return showToast(`Could not re-read: ${error.message}`, 'error');
    setScreenings((s) => ({ ...s, [r.id]: data }));
    showToast('Resume read again', 'success');
  };

  const shortlist = async (ids) => {
    const targets = jobCandidates.filter((r) => ids.includes(r.id) && r.stage === 'Applied');
    if (!targets.length) return showToast('Only candidates still at "Applied" can be shortlisted from here', 'error');
    setBusy(true);
    let ok = 0;
    for (const r of targets) {
      const { error } = await advanceReferralStage(r.id, 'Shortlisted');
      if (!error) ok++;
    }
    setBusy(false);
    setSelected(new Set());
    showToast(`${ok} candidate${ok === 1 ? '' : 's'} shortlisted${ok < targets.length ? ` — ${targets.length - ok} failed` : ''}`, ok ? 'success' : 'error');
    await loadCandidates();
  };

  const confirmReject = async () => {
    const reason = rejectReason.trim();
    if (!reason) return showToast('A rejection reason is required', 'error');
    const targets = jobCandidates.filter((r) => rejectIds.includes(r.id) && !TERMINAL_STAGES.includes(r.stage));
    setBusy(true);
    let ok = 0;
    for (const r of targets) {
      const { error } = await advanceReferralStage(r.id, 'Rejected', { rejection_reason: reason });
      if (!error) ok++;
    }
    setBusy(false);
    setRejectIds(null);
    setSelected(new Set());
    showToast(`${ok} candidate${ok === 1 ? '' : 's'} rejected`, ok ? 'success' : 'error');
    await loadCandidates();
  };

  const startAttach = (r) => { attachTarget.current = r; attachInput.current?.click(); };
  const onAttachFile = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    const r = attachTarget.current;
    if (!file || !r) return;
    if (file.size > RESUME_MAX_BYTES) return showToast('Resume must be 5 MB or smaller', 'error');
    setBusy(true);
    const { path, error } = await uploadResume(tenant.id, profile.id, file);
    const { error: e2 } = path ? await attachResume(r.id, path) : { error };
    setBusy(false);
    if (error || e2) return showToast(`Could not attach: ${(error || e2).message}`, 'error');
    showToast('Resume attached — screening it now', 'success');
    refreshAndSync();
  };

  const toggle = (id) => setSelected((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });
  const allVisibleSelected = visible.length > 0 && visible.every(({ r }) => selected.has(r.id));
  const toggleAll = () => setSelected(allVisibleSelected ? new Set() : new Set(visible.map(({ r }) => r.id)));
  const selectedIds = [...selected].filter((id) => visible.some(({ r }) => r.id === id));
  const strongApplied = visible.filter(({ r, state }) => state === 'strong' && r.stage === 'Applied');

  const report = reportFor ? rows.find(({ r }) => r.id === reportFor) : null;
  const criteriaSet = criteriaRow && hasCriteria(criteria);
  const suggested = useMemo(() => (job ? suggestCriteriaFromJob(job) : null), [job]);

  // ── Render ───────────────────────────────────────────────────────────
  return (
    <>
      <Header title="Resume Screening" breadcrumb="Rank each job's candidates by how well their resume fits — then shortlist in one go"
        actions={job && !setupMissing && (
          <button className="btn btn-primary" onClick={() => setShowUpload(true)}><i className="fas fa-file-arrow-up" style={{ marginRight: 6 }} />Upload Resumes</button>
        )}
      />
      <div className="page-content">
        {!baseLoaded ? (
          <div style={{ padding: 40, textAlign: 'center', color: 'var(--text-muted)' }}><div className="spinner" style={{ margin: '0 auto 16px' }} />Loading…</div>
        ) : jobs.length === 0 ? (
          <div className="card empty-state">
            <div className="empty-icon"><i className="fas fa-briefcase" /></div>
            <h3>No job postings yet</h3>
            <p>Create a job posting first, then come back to screen its candidates.</p>
            <button className="btn btn-primary" onClick={() => navigate('/hiring')}>Go to Job Postings</button>
          </div>
        ) : (
          <>
            <div className="ats-toolbar">
              <select className="form-select" value={jobId} onChange={(e) => chooseJob(e.target.value)} aria-label="Job posting">
                {jobs.map((j) => {
                  const n = candidates.filter((c) => c.job_posting_id === j.id && !TERMINAL_STAGES.includes(c.stage)).length;
                  return <option key={j.id} value={j.id}>{j.title}{j.department ? ` · ${j.department}` : ''} — {n} active{j.status !== 'Open' ? ` (${j.status})` : ''}</option>;
                })}
              </select>
              {criteriaRow !== undefined && !setupMissing && (
                <button className="btn btn-outline" onClick={() => setShowCriteria(true)}><i className="fas fa-sliders" style={{ marginRight: 6 }} />Screening Criteria</button>
              )}
            </div>

            {setupMissing && (
              <div className="card ats-criteria-card ats-alert">
                Resume screening needs a one-time database update (migration <code>20261128_7_ats_resume_screening.sql</code>). Ask your CrewCore administrator to apply it.
              </div>
            )}

            {!setupMissing && criteriaRow !== undefined && (criteriaSet ? (
              <div className="card ats-criteria-card">
                <div className="ats-criteria-items">
                  {criteria.must_have.length > 0 && <span><span className="ats-criteria-label">Must have</span>{criteria.must_have.map((s) => <span key={s} className="ats-chip must" style={{ marginRight: 4 }}>{s}</span>)}</span>}
                  {criteria.nice_to_have.length > 0 && <span><span className="ats-criteria-label">Good to have</span>{criteria.nice_to_have.map((s) => <span key={s} className="ats-chip" style={{ marginRight: 4 }}>{s}</span>)}</span>}
                  {(criteria.min_experience !== null || criteria.max_experience !== null) && (
                    <span><span className="ats-criteria-label">Experience</span>
                      {criteria.min_experience !== null && criteria.max_experience !== null ? `${criteria.min_experience}–${criteria.max_experience} yrs` : criteria.min_experience !== null ? `${criteria.min_experience}+ yrs` : `up to ${criteria.max_experience} yrs`}
                    </span>
                  )}
                  {criteria.education !== 'Any' && <span><span className="ats-criteria-label">Education</span>{criteria.education}+</span>}
                  {criteria.locations.length > 0 && <span><span className="ats-criteria-label">Location</span>{criteria.locations.join(', ')}</span>}
                  {Object.values(criteria.knockouts).some(Boolean) && (
                    <span><span className="ats-criteria-label">Must pass</span>
                      {[criteria.knockouts.must_have && 'all must-haves', criteria.knockouts.experience && 'min experience', criteria.knockouts.education && 'min education'].filter(Boolean).join(', ')}
                    </span>
                  )}
                </div>
                <button className="btn btn-outline btn-sm" onClick={() => setShowCriteria(true)}>Edit</button>
              </div>
            ) : (
              <div className="card ats-criteria-card ats-setup">
                <div style={{ flex: 1, minWidth: 220 }}>
                  <strong>Tell the screener what this job needs</strong>
                  <div className="ats-muted" style={{ fontSize: 12, marginTop: 2 }}>
                    {suggested && hasCriteria(suggested)
                      ? `From the job description: ${[...suggested.must_have, ...suggested.nice_to_have].slice(0, 6).join(', ') || 'experience and education'}${suggested.min_experience !== null ? `, ${suggested.min_experience}+ yrs` : ''}. Review it and save to rank candidates.`
                      : 'Add the must-have skills, experience and education. Resumes are already being read; scores appear once you save.'}
                  </div>
                </div>
                <button className="btn btn-primary btn-sm" onClick={() => setShowCriteria(true)}>Set criteria</button>
              </div>
            ))}

            {!setupMissing && (
              <>
                <div className="ats-stats">
                  {STAT_ORDER.filter((k) => counts[k]).map((k) => (
                    <button key={k} type="button" className={`ats-stat ${filters.verdict === k ? 'active' : ''}`} onClick={() => setFilters((f) => ({ ...f, verdict: f.verdict === k ? '' : k }))}>
                      <span className="dot" style={{ background: STAT_COLOR[k] }} /><strong>{counts[k]}</strong>{ROW_STATES[k].label}
                    </button>
                  ))}
                </div>

                {progress && (
                  <div className="ats-progress">
                    <div className="spinner" style={{ width: 14, height: 14, borderWidth: 2 }} />
                    Screening resumes… {progress.done} of {progress.total}
                    <div className="ats-bar"><span style={{ width: `${Math.round((progress.done / progress.total) * 100)}%` }} /></div>
                  </div>
                )}

                <div className="filter-bar">
                  <input className="form-input" placeholder="Search name, email, phone or skill…" value={filters.q} onChange={(e) => setFilters({ ...filters, q: e.target.value })} />
                  <select className="form-select" value={filters.stage} onChange={(e) => setFilters({ ...filters, stage: e.target.value })}>
                    <option value="active">Active candidates</option>
                    <option value="Applied">Not yet shortlisted (Applied)</option>
                    <option value="all">All, incl. rejected</option>
                  </select>
                  <select className="form-select" value={filters.verdict} onChange={(e) => setFilters({ ...filters, verdict: e.target.value })}>
                    <option value="">Every match level</option>
                    {[...STAT_ORDER, 'no_criteria'].map((k) => <option key={k} value={k}>{ROW_STATES[k].label}</option>)}
                  </select>
                  <select className="form-select" value={filters.sort} onChange={(e) => setFilters({ ...filters, sort: e.target.value })}>
                    <option value="score">Best match first</option>
                    <option value="experience">Most experience first</option>
                    <option value="newest">Newest first</option>
                  </select>
                </div>

                {(selectedIds.length > 0 || strongApplied.length > 0) && (
                  <div className="ats-bulk">
                    {selectedIds.length > 0 ? (
                      <>
                        <strong>{selectedIds.length} selected</strong>
                        <button className="btn btn-primary btn-sm" disabled={busy} onClick={() => shortlist(selectedIds)}><i className="fas fa-check" style={{ marginRight: 4 }} />Shortlist</button>
                        <button className="btn btn-outline btn-sm" style={{ color: 'var(--danger)' }} disabled={busy} onClick={() => { setRejectReason(DEFAULT_REJECT); setRejectIds(selectedIds); }}>Reject</button>
                        <button className="ats-link" onClick={() => setSelected(new Set())}>Clear</button>
                      </>
                    ) : (
                      <>
                        <span>{strongApplied.length} strong match{strongApplied.length === 1 ? '' : 'es'} not yet shortlisted.</span>
                        <button className="btn btn-outline btn-sm" onClick={() => setSelected(new Set(strongApplied.map(({ r }) => r.id)))}>Select them</button>
                      </>
                    )}
                  </div>
                )}

                <div className="card">
                  <div className="table-wrap">
                    <table>
                      <thead>
                        <tr>
                          <th style={{ width: 36 }}><input type="checkbox" checked={allVisibleSelected} onChange={toggleAll} disabled={!visible.length} aria-label="Select all" /></th>
                          <th style={{ width: 28 }}>#</th>
                          <th>Candidate</th>
                          <th>Score</th>
                          <th>Must-haves</th>
                          <th>Experience</th>
                          <th>Education</th>
                          <th>Stage</th>
                          <th />
                        </tr>
                      </thead>
                      <tbody>
                        {jobLoading ? (
                          <tr><td colSpan={9} style={{ textAlign: 'center', padding: 40, color: 'var(--text-muted)' }}><div className="spinner" style={{ margin: '0 auto 12px' }} />Loading candidates…</td></tr>
                        ) : visible.length === 0 ? (
                          <tr><td colSpan={9} style={{ textAlign: 'center', padding: 40, color: 'var(--text-muted)' }}>
                            {jobCandidates.length === 0 ? 'No candidates for this job yet — use “Upload Resumes” or share the careers page.' : 'No candidates match these filters.'}
                          </td></tr>
                        ) : visible.map(({ r, s, state, score }, i) => {
                          const st = ROW_STATES[state] || ROW_STATES.no_criteria;
                          const must = s?.result?.must || [];
                          const missing = must.filter((m) => !m.matched).map((m) => m.label);
                          const years = s?.parsed?.experience?.years;
                          return (
                            <tr key={r.id}>
                              <td><input type="checkbox" checked={selected.has(r.id)} onChange={() => toggle(r.id)} aria-label={`Select ${r.candidate_name}`} /></td>
                              <td className="ats-rank">{filters.sort === 'score' && score !== null ? i + 1 : ''}</td>
                              <td>
                                <button type="button" className="ats-link" style={{ fontSize: 13, color: 'var(--text)' }} onClick={() => setReportFor(r.id)}>{r.candidate_name}</button>
                                <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{[r.candidate_email, r.candidate_phone].filter(Boolean).join(' · ') || '—'}</div>
                                <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{r.source || 'Referral'} · {fmt.date(r.created_at)}</div>
                              </td>
                              <td>
                                {score !== null ? (
                                  <div className="ats-score-cell">
                                    <span className="num">{score}</span>
                                    <div className={`ats-bar ${state}`}><span style={{ width: `${score}%` }} /></div>
                                  </div>
                                ) : null}
                                <span className={`badge ${st.badge}`} style={{ fontSize: 10 }} title={st.hint}>{st.label}</span>
                              </td>
                              <td style={{ fontSize: 12 }}>
                                {must.length ? (
                                  <>
                                    <strong>{must.length - missing.length}</strong>/{must.length}
                                    {missing.length > 0 && <div className="ats-missing" title={missing.join(', ')}>Missing: {missing.slice(0, 3).join(', ')}{missing.length > 3 ? ` +${missing.length - 3}` : ''}</div>}
                                  </>
                                ) : <span className="ats-muted">—</span>}
                              </td>
                              <td style={{ fontSize: 12 }}>{years !== null && years !== undefined ? `${years} yrs` : <span className="ats-muted">—</span>}</td>
                              <td style={{ fontSize: 12 }}>{s?.parsed?.education?.level || <span className="ats-muted">—</span>}</td>
                              <td><span className={`badge ${r.stage === 'Rejected' ? 'badge-danger' : r.stage === 'Applied' ? 'badge-secondary' : 'badge-info'}`} style={{ fontSize: 10 }}>{r.stage}</span></td>
                              <td style={{ whiteSpace: 'nowrap' }}>
                                {state === 'no_resume' ? (
                                  <button className="btn btn-outline btn-sm" disabled={busy} onClick={() => startAttach(r)}><i className="fas fa-paperclip" style={{ marginRight: 4 }} />Attach</button>
                                ) : (
                                  <button className="btn btn-outline btn-sm" onClick={() => setReportFor(r.id)}>Report</button>
                                )}
                                {r.stage === 'Applied' && state !== 'no_resume' && (
                                  <button className="btn btn-outline btn-sm" style={{ marginLeft: 6 }} disabled={busy} title="Shortlist" onClick={() => shortlist([r.id])}><i className="fas fa-check" /></button>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
                <p className="ats-muted" style={{ fontSize: 11, marginTop: 10 }}>
                  Scores are a guide for sorting, not a decision — they only see what is written on the resume. Open the report to see why, and check “Can't read” files by hand.
                </p>
              </>
            )}
          </>
        )}
      </div>

      <input ref={attachInput} type="file" accept={RESUME_ACCEPT} style={{ display: 'none' }} onChange={onAttachFile} />

      <AtsCriteriaModal show={showCriteria} onClose={() => setShowCriteria(false)} job={job}
        criteria={criteriaSet ? criteria : suggested || criteria} isNew={!criteriaSet}
        onSave={handleSaveCriteria} saving={savingCriteria} />

      <AtsReportModal show={!!report} onClose={closeReport} referral={report?.r} screening={report?.state === 'pending' ? null : report?.s} criteria={criteria}
        busy={busy}
        onOpenResume={() => report && openResume(report.r.resume_file_path)}
        onRescreen={() => report && rescreenOne(report.r)}
        onShortlist={() => report && shortlist([report.r.id])}
        onReject={() => { if (report) { setRejectReason(DEFAULT_REJECT); setRejectIds([report.r.id]); } }}
        onOpenPipeline={() => report && navigate(`/recruitment-pipeline?candidate=${report.r.id}`)} />

      <AtsBulkUploadModal show={showUpload} onClose={() => setShowUpload(false)} tenantId={tenant?.id} profileId={profile?.id}
        job={job} existing={jobCandidates} criteria={criteria}
        onDone={async (n) => {
          showToast(`${n} candidate${n === 1 ? '' : 's'} added and screened`, 'success');
          const [cands, { data: rowsNow }] = await Promise.all([loadCandidates(), listScreenings(jobId)]);
          const map = Object.fromEntries((rowsNow || []).map((x) => [x.referral_id, x]));
          setScreenings(map);
          runSync(criteria, cands.filter((c) => c.job_posting_id === jobId), map);
        }} />

      <Modal show={!!rejectIds} onClose={() => setRejectIds(null)} title={`Reject ${rejectIds?.length || 0} candidate${rejectIds?.length === 1 ? '' : 's'}`} width="480px"
        footer={<>
          <button className="btn btn-outline" onClick={() => setRejectIds(null)}>Cancel</button>
          <button className="btn btn-danger" disabled={busy} onClick={confirmReject}>{busy ? 'Rejecting…' : 'Reject'}</button>
        </>}
      >
        <div className="form-group">
          <label className="form-label">Reason (saved on each candidate)</label>
          <textarea className="form-input" rows={3} value={rejectReason} onChange={(e) => setRejectReason(e.target.value)} />
        </div>
        <div className="form-hint">They move to the “Rejected” stage in the Recruitment Pipeline. HR is notified as usual.</div>
      </Modal>
    </>
  );
}
