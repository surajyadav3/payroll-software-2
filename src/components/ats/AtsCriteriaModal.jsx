import { useEffect, useState } from 'react';
import Modal from '@/components/Modal';
import ChipInput from './ChipInput';
import { SKILL_NAMES } from '@/lib/ats/skillLibrary';
import {
  EDUCATION_LEVELS, DEFAULT_WEIGHTS, WEIGHT_LABELS, normalizeCriteria, suggestCriteriaFromJob, hasCriteria,
} from '@/lib/ats/atsEngine';

const toInput = (n) => (n === null || n === undefined ? '' : String(n));

/** Screening criteria for one job: what a good resume for it contains, and how much each part counts. */
export default function AtsCriteriaModal({ show, onClose, job, criteria, isNew, onSave, saving }) {
  const [draft, setDraft] = useState(() => normalizeCriteria(criteria));
  const [showWeights, setShowWeights] = useState(false);

  useEffect(() => {
    if (show) { setDraft(normalizeCriteria(criteria)); setShowWeights(false); }
  }, [show, criteria]);

  const set = (patch) => setDraft((d) => ({ ...d, ...patch }));
  const fillFromJob = () => {
    const s = suggestCriteriaFromJob(job);
    setDraft((d) => normalizeCriteria({ ...d, ...s, knockouts: d.knockouts, shortlist_score: d.shortlist_score, weights: d.weights }));
  };
  const totalWeight = Object.values(draft.weights).reduce((t, w) => t + (Number(w) || 0), 0);
  const ready = hasCriteria(draft);

  return (
    <Modal show={show} onClose={onClose} title={`Screening criteria — ${job?.title || ''}`} width="640px"
      footer={<>
        <button className="btn btn-outline" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={saving || !ready} onClick={() => onSave(normalizeCriteria(draft))}>
          {saving ? 'Saving…' : 'Save & rank candidates'}
        </button>
      </>}
    >
      <div className="ats-criteria-intro">
        <div>
          {isNew
            ? 'Filled in from the job description — check it, then save to rank every candidate for this job.'
            : 'Every candidate for this job is re-scored when you save.'}
        </div>
        <button type="button" className="btn btn-outline btn-sm" onClick={fillFromJob}>
          <i className="fas fa-wand-magic-sparkles" style={{ marginRight: 6 }} />Fill from job description
        </button>
      </div>

      <div className="form-group">
        <label className="form-label">Must-have skills</label>
        <ChipInput value={draft.must_have} onChange={(v) => set({ must_have: v })} suggestions={SKILL_NAMES} placeholder="e.g. Tally, GST, Customer Handling" />
        <div className="form-hint">Synonyms count — "Excel" also finds MS-Excel, Advanced Excel, VLOOKUP. Use <code>|</code> for either-or: <code>Tally | Busy</code>.</div>
      </div>
      <div className="form-group">
        <label className="form-label">Good-to-have skills</label>
        <ChipInput value={draft.nice_to_have} onChange={(v) => set({ nice_to_have: v })} suggestions={SKILL_NAMES} placeholder="Adds to the score, never rules anyone out" />
      </div>

      <div className="form-row">
        <div className="form-group">
          <label className="form-label">Experience (years)</label>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <input className="form-input" type="number" min="0" max="45" step="0.5" placeholder="Min" value={toInput(draft.min_experience)}
              onChange={(e) => set({ min_experience: e.target.value === '' ? null : Number(e.target.value) })} />
            <span style={{ color: 'var(--text-muted)' }}>to</span>
            <input className="form-input" type="number" min="0" max="45" step="0.5" placeholder="Max" value={toInput(draft.max_experience)}
              onChange={(e) => set({ max_experience: e.target.value === '' ? null : Number(e.target.value) })} />
          </div>
          <div className="form-hint">Leave Max empty for "or more". 0 = freshers welcome.</div>
        </div>
        <div className="form-group">
          <label className="form-label">Minimum education</label>
          <select className="form-select" value={draft.education} onChange={(e) => set({ education: e.target.value })}>
            {EDUCATION_LEVELS.map((l) => <option key={l} value={l}>{l === 'Any' ? 'Any / not needed' : l}</option>)}
          </select>
        </div>
      </div>

      <div className="form-group">
        <label className="form-label">Location</label>
        <ChipInput value={draft.locations} onChange={(v) => set({ locations: v })} placeholder="e.g. Jaipur" max={10} />
        <div className="form-hint">Candidates who mention the city score higher; "willing to relocate" gets part marks.</div>
      </div>

      <div className="form-group">
        <label className="form-label">Must-pass rules</label>
        <div className="ats-rule-list">
          <label><input type="checkbox" checked={draft.knockouts.must_have} disabled={!draft.must_have.length}
            onChange={(e) => set({ knockouts: { ...draft.knockouts, must_have: e.target.checked } })} /> Missing any must-have skill = <b>Not a match</b></label>
          <label><input type="checkbox" checked={draft.knockouts.experience} disabled={draft.min_experience === null}
            onChange={(e) => set({ knockouts: { ...draft.knockouts, experience: e.target.checked } })} /> Below minimum experience = <b>Not a match</b></label>
          <label><input type="checkbox" checked={draft.knockouts.education} disabled={draft.education === 'Any'}
            onChange={(e) => set({ knockouts: { ...draft.knockouts, education: e.target.checked } })} /> Below minimum education = <b>Not a match</b></label>
        </div>
        <div className="form-hint">Off by default: such candidates just score lower. When a resume doesn't say, it is never ruled out — it is flagged for you to check.</div>
      </div>

      <div className="form-group">
        <label className="form-label">Strong match from score</label>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <input type="range" min="40" max="95" step="5" value={draft.shortlist_score} style={{ flex: 1 }}
            onChange={(e) => set({ shortlist_score: Number(e.target.value) })} />
          <strong style={{ width: 40, textAlign: 'right' }}>{draft.shortlist_score}</strong>
        </div>
        <div className="form-hint">{draft.shortlist_score}+ = Strong match, {Math.max(0, draft.shortlist_score - 20)}–{draft.shortlist_score - 1} = Possible match, below = Weak match.</div>
      </div>

      <button type="button" className="ats-link" style={{ padding: 0 }} onClick={() => setShowWeights((v) => !v)}>
        <i className={`fas fa-chevron-${showWeights ? 'down' : 'right'}`} style={{ marginRight: 6 }} />How much each part counts
      </button>
      {showWeights && (
        <div className="ats-weights">
          {Object.keys(DEFAULT_WEIGHTS).map((k) => (
            <label key={k}>
              <span>{WEIGHT_LABELS[k]}</span>
              <input className="form-input" type="number" min="0" max="100" value={draft.weights[k]}
                onChange={(e) => set({ weights: { ...draft.weights, [k]: Math.max(0, Math.min(100, Number(e.target.value) || 0)) } })} />
            </label>
          ))}
          <div className="form-hint" style={{ gridColumn: '1 / -1' }}>
            Parts with nothing set are left out and the rest scaled to 100. Total now: {totalWeight}.
            <button type="button" className="ats-link" onClick={() => set({ weights: { ...DEFAULT_WEIGHTS } })}>Reset</button>
          </div>
        </div>
      )}
      {!ready && <div className="form-hint" style={{ color: 'var(--danger)', marginTop: 12 }}>Add at least one skill, experience, education or location to score against.</div>}
    </Modal>
  );
}
