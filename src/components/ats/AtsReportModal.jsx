import { useEffect, useState } from 'react';
import Modal from '@/components/Modal';
import { VERDICTS, EDUCATION_LEVELS } from '@/lib/ats/atsEngine';
import { getScreeningTexts } from '@/services/atsService';
import { TERMINAL_STAGES } from '@/services/hiringService';

export function ScoreRing({ score, verdict, size = 64 }) {
  const stroke = 6;
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const pct = score === null || score === undefined ? 0 : score / 100;
  const color = verdict === 'strong' ? 'var(--success)' : verdict === 'possible' ? 'var(--primary)' : verdict === 'weak' ? 'var(--warning)' : 'var(--danger)';
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} role="img" aria-label={score === null ? 'No score' : `Score ${score} of 100`}>
      <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--border)" strokeWidth={stroke} />
      {score !== null && score !== undefined && (
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={color} strokeWidth={stroke} strokeLinecap="round"
          strokeDasharray={c} strokeDashoffset={c * (1 - pct)} transform={`rotate(-90 ${size / 2} ${size / 2})`} />
      )}
      <text x="50%" y="50%" dominantBaseline="central" textAnchor="middle" fontSize={size * 0.3} fontWeight="700" fill="var(--text)">
        {score === null || score === undefined ? '—' : score}
      </text>
    </svg>
  );
}

function SkillList({ title, items }) {
  if (!items?.length) return null;
  return (
    <div className="ats-report-block">
      <h4>{title} <span className="ats-muted">({items.filter((m) => m.matched).length}/{items.length})</span></h4>
      <ul className="ats-skill-list">
        {items.map((m) => (
          <li key={m.label} className={m.matched ? 'hit' : 'miss'}>
            <i className={`fas ${m.matched ? 'fa-circle-check' : 'fa-circle-xmark'}`} />
            <div>
              <strong>{m.label}</strong>
              {m.partial && <span className="badge badge-secondary" style={{ marginLeft: 6, fontSize: 10 }}>close match</span>}
              {m.matched && m.hits > 1 && <span className="ats-muted"> · mentioned {m.hits}×</span>}
              {m.evidence && <div className="ats-evidence">“{m.evidence}”</div>}
              {!m.matched && <div className="ats-muted">Not found on the resume</div>}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Why a candidate scored what they did: every part of the score with the words from the resume behind it. */
export default function AtsReportModal({ show, onClose, referral, screening, criteria, onOpenResume, onRescreen, onShortlist, onReject, onOpenPipeline, busy }) {
  const [text, setText] = useState(null);
  const [showText, setShowText] = useState(false);

  useEffect(() => { setText(null); setShowText(false); }, [referral?.id, screening?.screened_at]);

  const loadText = async () => {
    setShowText((v) => !v);
    if (text === null && referral) {
      const { data } = await getScreeningTexts([referral.id]);
      setText(data.get(referral.id) || '');
    }
  };

  if (!referral) return null;
  const parsed = screening?.parsed || {};
  const result = screening?.result || {};
  const exp = parsed.experience || {};
  const edu = parsed.education || {};
  const v = VERDICTS[screening?.verdict] || VERDICTS.no_criteria;
  const isTerminal = TERMINAL_STAGES.includes(referral.stage);
  const otherSkills = (parsed.skills_found || []).filter((s) => ![...(result.must || []), ...(result.nice || [])].some((m) => m.label.toLowerCase() === s.toLowerCase()));

  return (
    <Modal show={show} onClose={onClose} title={`Resume report — ${referral.candidate_name}`} width="680px"
      footer={<>
        {onOpenPipeline && <button className="btn btn-outline" onClick={onOpenPipeline}>Open in Pipeline</button>}
        {!isTerminal && <button className="btn btn-outline" style={{ color: 'var(--danger)' }} disabled={busy} onClick={onReject}>Reject</button>}
        {referral.stage === 'Applied' && <button className="btn btn-primary" disabled={busy} onClick={onShortlist}><i className="fas fa-check" style={{ marginRight: 6 }} />Shortlist</button>}
      </>}
    >
      <div className="ats-report-head">
        <ScoreRing score={screening?.score ?? null} verdict={screening?.verdict} size={76} />
        <div style={{ flex: 1, minWidth: 0 }}>
          <span className={`badge ${v.badge}`} style={{ fontSize: 12 }}>{v.label}</span>
          <div className="ats-muted" style={{ marginTop: 4 }}>{v.hint}</div>
          <div style={{ fontSize: 12, marginTop: 6, display: 'flex', gap: 10, flexWrap: 'wrap' }}>
            <span><i className="fas fa-briefcase" style={{ marginRight: 4 }} />{referral.job_postings?.title || '—'}</span>
            <span className="badge badge-secondary">{referral.stage}</span>
            {screening?.file_kind && <span className="ats-muted">{screening.file_kind.toUpperCase()} file</span>}
          </div>
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {referral.resume_file_path && <button className="btn btn-outline btn-sm" onClick={onOpenResume}><i className="fas fa-file-lines" style={{ marginRight: 4 }} />Resume</button>}
          {referral.resume_file_path && <button className="btn btn-outline btn-sm" disabled={busy} onClick={onRescreen}><i className="fas fa-rotate" style={{ marginRight: 4 }} />Re-read</button>}
        </div>
      </div>

      {!referral.resume_file_path && <div className="ats-alert">No resume attached to this candidate, so there is nothing to screen.</div>}
      {screening?.status === 'error' && <div className="ats-alert">{screening.error || 'The resume could not be read.'} Try “Re-read”, or open it and check by hand.</div>}
      {screening?.status === 'unreadable' && <div className="ats-alert">No readable text in this file — it is probably a scanned image or photo. Open it and check by hand, or ask the candidate for a PDF/Word copy.</div>}

      {result.knockouts?.length > 0 && (
        <div className="ats-alert danger">
          <strong>Fails a must-pass rule</strong>
          <ul>{result.knockouts.map((k) => <li key={k}>{k}</li>)}</ul>
        </div>
      )}

      {result.components?.length > 0 && (
        <div className="ats-report-block">
          <h4>Score breakdown</h4>
          <table className="ats-breakdown">
            <tbody>
              {result.components.map((c) => (
                <tr key={c.key}>
                  <td style={{ width: 150 }}>{c.label}</td>
                  <td>
                    <div className="ats-bar"><span style={{ width: `${Math.round(c.ratio * 100)}%` }} /></div>
                    <div className="ats-muted" style={{ fontSize: 11 }}>{c.detail}</div>
                  </td>
                  <td style={{ width: 70, textAlign: 'right', whiteSpace: 'nowrap' }}><strong>{c.points}</strong><span className="ats-muted"> pts</span></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <SkillList title="Must-have skills" items={result.must} />
      <SkillList title="Good-to-have skills" items={result.nice} />

      {screening?.status === 'ok' && (
        <div className="ats-report-grid">
          <div className="ats-report-block">
            <h4>Experience</h4>
            <div style={{ fontSize: 13 }}>
              {exp.years === null || exp.years === undefined ? <span className="ats-muted">Not found</span> : <strong>{exp.years} yrs</strong>}
              {exp.source === 'stated' && <span className="ats-muted"> — as stated on the resume</span>}
              {exp.source === 'dates' && <span className="ats-muted"> — added up from job dates</span>}
              {exp.source === 'fresher' && <span className="ats-muted"> — fresher</span>}
            </div>
            {exp.stated !== null && exp.from_dates !== null && exp.stated !== undefined && <div className="ats-muted" style={{ fontSize: 11 }}>Job dates add up to {exp.from_dates} yrs</div>}
            {exp.jobs?.length > 0 && (
              <ul className="ats-periods">
                {exp.jobs.slice(0, 8).map((j, i) => <li key={i}><strong>{j.from} – {j.to}</strong> <span className="ats-muted">({Math.floor(j.months / 12) ? `${Math.floor(j.months / 12)}y ` : ''}{j.months % 12}m)</span><div className="ats-evidence">{j.text}</div></li>)}
              </ul>
            )}
          </div>
          <div className="ats-report-block">
            <h4>Education</h4>
            <div style={{ fontSize: 13 }}>{edu.level ? <strong>{edu.level}</strong> : <span className="ats-muted">Not found</span>}
              {criteria?.education && criteria.education !== 'Any' && edu.level && (
                <span className="ats-muted"> — {EDUCATION_LEVELS.indexOf(edu.level) >= EDUCATION_LEVELS.indexOf(criteria.education) ? 'meets' : 'below'} {criteria.education}</span>
              )}
            </div>
            {edu.found?.length > 0 && <div className="ats-muted" style={{ fontSize: 12 }}>{edu.found.join(', ')}</div>}
            {result.location && (
              <>
                <h4 style={{ marginTop: 14 }}>Location</h4>
                <div style={{ fontSize: 13 }}>{result.location.detail}</div>
              </>
            )}
            <h4 style={{ marginTop: 14 }}>Contact on resume</h4>
            <div style={{ fontSize: 12 }}>
              {[...(parsed.contacts?.emails || []), ...(parsed.contacts?.phones || [])].join(' · ') || <span className="ats-muted">None found</span>}
              {parsed.contacts?.linkedin && <div><a href={/^https?:/.test(parsed.contacts.linkedin) ? parsed.contacts.linkedin : `https://${parsed.contacts.linkedin}`} target="_blank" rel="noopener noreferrer">LinkedIn</a></div>}
            </div>
          </div>
        </div>
      )}

      {result.flags?.length > 0 && (
        <div className="ats-report-block">
          <h4>Worth checking</h4>
          <ul className="ats-flags">{result.flags.map((f) => <li key={f}><i className="fas fa-triangle-exclamation" />{f}</li>)}</ul>
        </div>
      )}

      {otherSkills.length > 0 && (
        <div className="ats-report-block">
          <h4>Other skills on the resume</h4>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>{otherSkills.map((s) => <span key={s} className="ats-chip static">{s}</span>)}</div>
        </div>
      )}

      {screening?.status === 'ok' && (
        <div className="ats-report-block">
          <button type="button" className="ats-link" style={{ padding: 0 }} onClick={loadText}>
            <i className={`fas fa-chevron-${showText ? 'down' : 'right'}`} style={{ marginRight: 6 }} />Text read from the resume
          </button>
          {showText && <pre className="ats-resume-text">{text === null ? 'Loading…' : text || '(empty)'}</pre>}
        </div>
      )}
      {screening?.screened_at && <div className="ats-muted" style={{ fontSize: 11, marginTop: 8 }}>Screened {new Date(screening.screened_at).toLocaleString('en-IN')}</div>}
    </Modal>
  );
}
