import { useEffect, useState } from 'react';
import Modal from '@/components/Modal';
import { readResume } from '@/lib/ats/resumeTextBrowser';
import { analyzeResume } from '@/lib/ats/atsEngine';
import { addCandidate, MANUAL_SOURCES, RESUME_ACCEPT, RESUME_MAX_BYTES } from '@/services/hiringService';
import { screenFromText } from '@/services/atsService';

const MAX_FILES = 50;

/** "Rahul_Sharma_Resume (1).pdf" → "Rahul Sharma" */
function nameFromFile(fileName) {
  return fileName
    .replace(/\.[a-z0-9]+$/i, '')
    .replace(/\(\d+\)/g, ' ')
    .replace(/\b(resume|résumé|cv|curriculum vitae|biodata|bio data|updated|latest|final|new|naukri|profile)\b/gi, ' ')
    .replace(/[_\-.\d]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
    .replace(/(^|\s)([a-z])/g, (_, p, c) => p + c.toUpperCase())
    .slice(0, 100);
}

/**
 * Many resumes at once (a Naukri download, an agency's batch, walk-ins):
 * each becomes a candidate on this job with name / email / phone read from
 * the resume, and is screened straight away. Someone already on this job
 * with the same email or phone is skipped, not duplicated.
 */
export default function AtsBulkUploadModal({ show, onClose, tenantId, profileId, job, existing, criteria, onDone }) {
  const [files, setFiles] = useState([]);
  const [source, setSource] = useState('Job Portal');
  const [rows, setRows] = useState([]);
  const [running, setRunning] = useState(false);

  useEffect(() => { if (show) { setFiles([]); setRows([]); setRunning(false); } }, [show]);

  const pick = (list) => {
    const arr = [...(list || [])].slice(0, MAX_FILES);
    setFiles(arr);
    setRows(arr.map((f) => ({
      name: f.name,
      state: f.size > RESUME_MAX_BYTES ? 'error' : 'waiting',
      note: f.size > RESUME_MAX_BYTES ? 'Larger than 5 MB' : '',
    })));
  };

  const run = async () => {
    setRunning(true);
    const seenEmails = new Set(existing.map((r) => (r.candidate_email || '').toLowerCase()).filter(Boolean));
    const seenPhones = new Set(existing.map((r) => (r.candidate_phone || '').replace(/\D/g, '').slice(-10)).filter(Boolean));
    let added = 0;
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      if (rows[i]?.state === 'error') continue;
      const update = (patch) => setRows((rs) => rs.map((r, j) => (j === i ? { ...r, ...patch } : r)));
      update({ state: 'working', note: 'Reading…' });
      try {
        const read = await readResume(f);
        const parsed = analyzeResume(read.text);
        const email = parsed.contacts.emails[0] || '';
        const phone = parsed.contacts.phones[0] || '';
        const name = parsed.name || nameFromFile(f.name) || 'Candidate';
        if ((email && seenEmails.has(email)) || (phone && seenPhones.has(phone))) {
          update({ state: 'skipped', note: `${name} is already a candidate for this job` });
          continue;
        }
        update({ note: 'Adding…' });
        const { data: referral, error } = await addCandidate(tenantId, profileId, {
          job_posting_id: job.id,
          candidate_name: name,
          candidate_email: email,
          candidate_phone: phone,
          source,
          notes: `Added by bulk resume upload (${f.name})`,
        }, f);
        if (error || !referral) throw new Error(error?.message || 'Could not add the candidate');
        if (email) seenEmails.add(email);
        if (phone) seenPhones.add(phone);
        const { error: scrErr } = await screenFromText(tenantId, referral, profileId, read, criteria);
        added++;
        const missing = [!email && 'email', !phone && 'phone'].filter(Boolean);
        update({
          state: 'done',
          note: `${name}${missing.length ? ` — no ${missing.join(' or ')} found on the resume` : ''}${scrErr ? ' — added, but the screening could not be saved' : ''}${!parsed.readable ? ' — no readable text (scanned?)' : ''}`,
        });
      } catch (e) {
        update({ state: 'error', note: String(e?.message || e).slice(0, 160) });
      }
    }
    setRunning(false);
    if (added) onDone?.(added);
  };

  const finished = rows.length > 0 && rows.every((r) => !['waiting', 'working'].includes(r.state));
  const icon = { waiting: 'fa-clock', working: 'fa-spinner fa-spin', done: 'fa-circle-check', skipped: 'fa-forward', error: 'fa-circle-xmark' };

  return (
    <Modal show={show} onClose={running ? () => {} : onClose} title={`Upload resumes — ${job?.title || ''}`} width="600px"
      footer={<>
        <button className="btn btn-outline" disabled={running} onClick={onClose}>{finished ? 'Close' : 'Cancel'}</button>
        {!finished && <button className="btn btn-primary" disabled={running || !files.length} onClick={run}>{running ? 'Working…' : `Add & screen ${files.length || ''}`}</button>}
      </>}
    >
      <p className="ats-muted" style={{ marginTop: 0 }}>
        Each resume becomes a candidate on this job. Name, email and phone are read from the resume, and it is screened straight away.
        Anyone already on this job with the same email or phone is skipped.
      </p>
      <div className="form-row">
        <div className="form-group">
          <label className="form-label">Resumes (PDF / Word, up to {MAX_FILES}, 5 MB each)</label>
          <input className="form-input" type="file" multiple accept={RESUME_ACCEPT} disabled={running} onChange={(e) => pick(e.target.files)} />
        </div>
        <div className="form-group" style={{ maxWidth: 180 }}>
          <label className="form-label">Source</label>
          <select className="form-select" value={source} disabled={running} onChange={(e) => setSource(e.target.value)}>
            {MANUAL_SOURCES.filter((s) => s !== 'Referral').map((s) => <option key={s}>{s}</option>)}
          </select>
        </div>
      </div>
      {rows.length > 0 && (
        <ul className="ats-upload-list">
          {rows.map((r, i) => (
            <li key={`${r.name}-${i}`} className={r.state}>
              <i className={`fas ${icon[r.state]}`} />
              <div>
                <div className="ats-upload-file">{r.name}</div>
                {r.note && <div className="ats-muted" style={{ fontSize: 11 }}>{r.note}</div>}
              </div>
            </li>
          ))}
        </ul>
      )}
    </Modal>
  );
}
