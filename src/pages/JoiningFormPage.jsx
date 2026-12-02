import { useCallback, useEffect, useRef, useState } from 'react';
import { useParams } from 'react-router-dom';
import {
  getJoiningForm, saveJoiningForm, submitJoiningForm,
  uploadJoiningDocument, removeJoiningDocument, JOINING_ACCEPT,
} from '@/services/joiningService';
import { fmt } from '@/lib/helpers';
import { JOINING_SECTIONS as SECTIONS, SAME_ADDRESS_PAIRS, missingFields } from '@/lib/joiningFields';

// Public joining form (no login): /join/:token — the link HR sends a new
// joiner from Joining Forms. The joiner fills personal details and uploads the
// documents HR asked for; drafts save on their own. All checks live in the DB
// (20261114_1); this page only shows what the RPCs return.

const fileSize = (b) => (b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);

export default function JoiningFormPage() {
  const { token } = useParams();
  const [page, setPage] = useState(undefined); // undefined = loading
  const [details, setDetails] = useState({});
  const [docs, setDocs] = useState([]);
  const [sameAddress, setSameAddress] = useState(false);
  const [saveState, setSaveState] = useState(''); // '', 'saving', 'saved', 'error'
  const [busyDoc, setBusyDoc] = useState(null);
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [done, setDone] = useState(false);
  const saveTimer = useRef(null);

  useEffect(() => {
    getJoiningForm(token).then(({ data }) => {
      if (!data) return setPage({ state: 'invalid' });
      setPage(data);
      if (data.company) document.title = `${data.kind === 'documents' ? 'Documents' : 'Joining form'} · ${data.company}`;
      const d = data.details || {};
      if (!Object.keys(d).length && data.full_name) {
        const [first, ...rest] = data.full_name.split(/\s+/);
        Object.assign(d, { first_name: first, last_name: rest.join(' '), phone: data.phone || '', personal_email: data.email || '' });
      }
      setDetails(d);
      setSameAddress(!!d.current_address && SAME_ADDRESS_PAIRS.every(([from, to]) => (d[from] || '') === (d[to] || '')));
      setDocs(data.documents || []);
    });
  }, [token]);

  const editable = page?.state === 'open' && !done;
  // Documents-only link sent to an existing employee (20261115_4): no details form.
  const docsOnly = page?.kind === 'documents';

  const saveNow = useCallback(async (d) => {
    clearTimeout(saveTimer.current);
    setSaveState('saving');
    const { error: err } = await saveJoiningForm(token, d);
    setSaveState(err ? 'error' : 'saved');
  }, [token]);

  // Drafts save a moment after the joiner stops typing, so nothing is lost
  // if the phone locks or the tab closes.
  const setField = (key, value) => {
    setDetails((prev) => {
      const next = { ...prev, [key]: value };
      if (sameAddress) SAME_ADDRESS_PAIRS.forEach(([from, to]) => { if (key === from) next[to] = value; });
      clearTimeout(saveTimer.current);
      saveTimer.current = setTimeout(() => saveNow(next), 1500);
      return next;
    });
  };

  useEffect(() => () => clearTimeout(saveTimer.current), []);

  // Ticked: the permanent address (with its city, state, PIN) follows the current one.
  const toggleSameAddress = (checked) => {
    setSameAddress(checked);
    if (!checked) return;
    setDetails((prev) => {
      const next = { ...prev };
      SAME_ADDRESS_PAIRS.forEach(([from, to]) => { next[to] = prev[from] || ''; });
      clearTimeout(saveTimer.current);
      saveTimer.current = setTimeout(() => saveNow(next), 1500);
      return next;
    });
  };

  const handleUpload = async (docTypeId, fileList) => {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    setError('');
    setBusyDoc(docTypeId);
    for (const file of files) {
      const { data, error: err } = await uploadJoiningDocument(token, docTypeId, file);
      if (err) { setError(`${file.name}: ${err}`); break; }
      setDocs((prev) => [...prev, data]);
    }
    setBusyDoc(null);
  };

  const handleRemove = async (doc) => {
    setBusyDoc(doc.doc_type_id);
    const { error: err } = await removeJoiningDocument(token, doc.id);
    setBusyDoc(null);
    if (err) return setError(err);
    setDocs((prev) => prev.filter((x) => x.id !== doc.id));
  };

  const handleSubmit = async () => {
    setError('');
    // Bank details / PAN don't block (a joiner may not have them yet), but the
    // joiner is told HR needs them; HR also sees them as "Not filled".
    if (!docsOnly) {
      const skipped = missingFields(details).filter((m) => !m.required);
      if (skipped.length && !window.confirm(`You have not filled: ${skipped.map((m) => m.label).join(', ')}.

HR needs these for your salary. Press Cancel to fill them now, or OK to submit without them.`)) return;
    }
    clearTimeout(saveTimer.current);
    setSubmitting(true);
    const { error: err } = await submitJoiningForm(token, details);
    setSubmitting(false);
    if (err) {
      setError(err);
      window.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }
    setDone(true);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const shell = { minHeight: '100vh', background: 'var(--bg)', padding: '24px 16px 48px' };
  const wrap = { maxWidth: 760, margin: '0 auto' };

  if (page === undefined) {
    return <div style={shell}><div style={{ ...wrap, textAlign: 'center', color: 'var(--text-muted)', paddingTop: 80 }}><div className="spinner" style={{ margin: '0 auto 16px' }} />Loading…</div></div>;
  }

  const message = (icon, color, title, body) => (
    <div style={shell}><div className="card" style={{ ...wrap, maxWidth: 520 }}><div className="card-body" style={{ padding: 36, textAlign: 'center' }}>
      <i className={`fas ${icon}`} style={{ fontSize: 36, color, marginBottom: 12 }} />
      {page.company && <div style={{ fontSize: 13, color: 'var(--text-muted)', marginBottom: 4 }}>{page.company}</div>}
      <h2 style={{ margin: '0 0 8px' }}>{title}</h2>
      <p style={{ color: 'var(--text-muted)', margin: 0 }}>{body}</p>
      {page.kind === 'documents'
        ? page.employee_code && <div style={{ marginTop: 14 }}><span className="badge badge-info" style={{ fontSize: 13 }}>Employee code: {page.employee_code}</span></div>
        : page.temp_code && <div style={{ marginTop: 14 }}><span className="badge badge-info" style={{ fontSize: 13 }}>Temporary code: {page.temp_code}</span></div>}
    </div></div></div>
  );

  if (page.state === 'invalid') return message('fa-link-slash', 'var(--text-muted)', 'Link not found', 'This joining link is not valid. Please check the link HR sent you.');
  if (page.state === 'closed') return message('fa-ban', 'var(--danger)', 'Link closed', 'This joining link is no longer active. Please contact HR.');
  if (page.state === 'expired') return message('fa-hourglass-end', 'var(--warning)', 'Link expired', 'This joining link has expired. Please ask HR to send you a new one.');
  if (page.state === 'joined') return message('fa-circle-check', 'var(--success)', 'Joining completed', `Welcome to ${page.company}! Your joining is complete, so this form is closed.`);
  if (page.state === 'submitted' || done) {
    return docsOnly
      ? message('fa-circle-check', 'var(--success)', 'Documents submitted', 'Thank you. HR has your documents and will contact you if anything else is needed.')
      : message('fa-circle-check', 'var(--success)', 'Form submitted', 'Thank you. HR will check your details and documents and contact you if anything else is needed.');
  }

  const requiredDocs = page.required_docs || [];

  return (
    <div style={shell}>
      <div style={wrap}>
        <div style={{ marginBottom: 18 }}>
          <div style={{ fontSize: 12, color: 'var(--primary)', fontWeight: 700, letterSpacing: 0.5 }}>{docsOnly ? 'EMPLOYEE DOCUMENTS' : 'JOINING FORM'}</div>
          <h1 style={{ margin: '4px 0 6px', fontSize: 24 }}>{docsOnly ? `Hello ${page.full_name}` : `Welcome to ${page.company}`}</h1>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
            {docsOnly
              ? page.employee_code && <span className="badge badge-info">Employee code: {page.employee_code}</span>
              : <span className="badge badge-info">Temporary code: {page.temp_code}</span>}
            {[page.designation, page.department, page.outlet].filter(Boolean).map((t) => <span key={t} className="badge badge-secondary">{t}</span>)}
            {page.expected_join_date && <span className="badge badge-secondary">Expected joining {fmt.date(page.expected_join_date)}</span>}
          </div>
          <p style={{ color: 'var(--text-secondary)', fontSize: 14, margin: '10px 0 0' }}>
            {docsOnly
              ? `${page.company} needs a copy of your documents for your employee record. Please upload them below and press Submit. Each file is saved as soon as it uploads, so you can come back later using the same link`
              : 'Please fill your details and upload the documents below. Fields marked * are required. Your answers save on their own as you type, so you can come back later using the same link'}
            {page.expires_at ? ` (open till ${fmt.date(page.expires_at)})` : ''}.
          </p>
        </div>

        {page.hr_note && (
          <div className="card" style={{ marginBottom: 14, borderLeft: '4px solid var(--warning)' }}><div className="card-body">
            <div style={{ fontWeight: 700, marginBottom: 4 }}><i className="fas fa-comment-dots" style={{ marginRight: 6 }} />HR asked for changes</div>
            <div style={{ whiteSpace: 'pre-wrap', fontSize: 14 }}>{page.hr_note}</div>
          </div></div>
        )}

        {error && (
          <div className="badge-danger" style={{ padding: '10px 12px', borderRadius: 8, marginBottom: 14, fontSize: 13 }}>
            <i className="fas fa-circle-exclamation" style={{ marginRight: 6 }} />{error}
          </div>
        )}

        {!docsOnly && SECTIONS.map((section) => (
          <div key={section.title} className="card" style={{ marginBottom: 14 }}>
            <div className="card-header"><h3 style={{ fontSize: 15 }}><i className={`fas ${section.icon}`} style={{ marginRight: 8, color: 'var(--primary)' }} />{section.title}</h3></div>
            <div className="card-body" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '0 14px' }}>
              {section.note && <p style={{ gridColumn: '1 / -1', fontSize: 13, color: 'var(--text-muted)', margin: '0 0 12px' }}>{section.note}</p>}
              {section.sameAsLabel && (
                <label style={{ gridColumn: '1 / -1', display: 'flex', gap: 6, alignItems: 'center', fontSize: 13, marginBottom: 12 }}>
                  <input type="checkbox" checked={sameAddress} onChange={(e) => toggleSameAddress(e.target.checked)} disabled={!editable} />
                  {section.sameAsLabel}
                </label>
              )}
              {section.fields.map(([key, label, opt = {}]) => {
                if (opt.showIf && !opt.showIf(details)) return null;
                const value = details[key] ?? '';
                const onChange = (e) => setField(key, opt.upper ? e.target.value.toUpperCase() : e.target.value);
                const locked = !editable || (opt.sameAs && sameAddress);
                return (
                  <div key={key} className="form-group" style={opt.full ? { gridColumn: '1 / -1' } : undefined}>
                    <label className="form-label">{label}{opt.required ? ' *' : ''}{opt.needed && !value ? <span style={{ fontWeight: 400, color: 'var(--warning)' }}> (needed by HR)</span> : ''}</label>
                    {opt.options ? (
                      <select className="form-select" value={value} onChange={onChange} disabled={locked}>
                        <option value="">Select</option>
                        {opt.options.map((o) => <option key={o} value={o}>{o}</option>)}
                      </select>
                    ) : opt.textarea ? (
                      <textarea className="form-input" rows={2} maxLength={500} value={value} onChange={onChange} disabled={locked} />
                    ) : (
                      <input className="form-input" type={opt.type || 'text'} inputMode={opt.inputMode} placeholder={opt.placeholder}
                        maxLength={opt.maxLength || 150} value={value} onChange={onChange} disabled={locked} />
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        ))}

        {requiredDocs.length > 0 && (
          <div className="card" style={{ marginBottom: 14 }}>
            <div className="card-header"><h3 style={{ fontSize: 15 }}><i className="fas fa-folder-open" style={{ marginRight: 8, color: 'var(--primary)' }} />Documents</h3></div>
            <div className="card-body">
              <p style={{ fontSize: 13, color: 'var(--text-muted)', margin: '0 0 12px' }}>PDF or a clear photo, up to 5 MB each. You can add more than one file per document (for example front and back).</p>
              {requiredDocs.map((rd) => {
                const files = docs.filter((x) => x.doc_type_id === rd.id);
                const busy = busyDoc === rd.id;
                return (
                  <div key={rd.id} style={{ padding: '12px 0', borderTop: '1px solid var(--border-light)' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10, alignItems: 'flex-start', flexWrap: 'wrap' }}>
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontWeight: 600, fontSize: 14 }}>
                          {files.length > 0 && <i className="fas fa-circle-check" style={{ color: 'var(--success)', marginRight: 6 }} />}
                          {rd.name} {rd.required ? <span style={{ color: 'var(--danger)' }}>*</span> : <span style={{ fontSize: 12, color: 'var(--text-muted)', fontWeight: 400 }}>(optional)</span>}
                        </div>
                        {rd.description && <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>{rd.description}</div>}
                      </div>
                      {editable && files.length < 5 && (
                        <label className="btn btn-outline btn-sm" style={{ cursor: busy ? 'wait' : 'pointer', opacity: busy ? 0.6 : 1 }}>
                          {busy ? <><i className="fas fa-spinner fa-spin" /> Uploading…</> : <><i className="fas fa-upload" style={{ marginRight: 6 }} />{files.length ? 'Add file' : 'Upload'}</>}
                          <input type="file" accept={JOINING_ACCEPT} multiple hidden disabled={busy}
                            onChange={(e) => { handleUpload(rd.id, e.target.files); e.target.value = ''; }} />
                        </label>
                      )}
                    </div>
                    {files.map((f) => (
                      <div key={f.id} style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 8, fontSize: 13, background: 'var(--bg)', borderRadius: 6, padding: '6px 10px' }}>
                        <i className="fas fa-file" style={{ color: 'var(--text-muted)' }} />
                        <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{f.file_name}</span>
                        <span style={{ color: 'var(--text-muted)', fontSize: 12 }}>{fileSize(f.size_bytes)}</span>
                        {editable && (
                          <button className="btn btn-outline btn-icon btn-sm" style={{ color: 'var(--danger)' }} disabled={busy} onClick={() => handleRemove(f)} aria-label={`Remove ${f.file_name}`}>
                            <i className="fas fa-trash" />
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                );
              })}
            </div>
          </div>
        )}

        <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
          <button className="btn btn-primary" onClick={handleSubmit} disabled={submitting || !!busyDoc}>
            {submitting ? 'Submitting…' : docsOnly ? 'Submit documents' : 'Submit joining form'}
          </button>
          {!docsOnly && (
            <>
              <button className="btn btn-outline" onClick={() => saveNow(details)} disabled={saveState === 'saving'}>Save draft</button>
              <span style={{ fontSize: 12, color: saveState === 'error' ? 'var(--danger)' : 'var(--text-muted)' }}>
                {saveState === 'saving' ? 'Saving…' : saveState === 'saved' ? 'Draft saved' : saveState === 'error' ? 'Could not save, check your internet' : ''}
              </span>
            </>
          )}
        </div>
        <p style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 12 }}>
          {docsOnly
            ? `Your documents are shared only with ${page.company}'s HR team for your employee record. After you submit, the link is locked; HR will contact you if anything needs changing.`
            : `Your details and documents are shared only with ${page.company}'s HR team for your joining. After you submit, the form is locked; HR will contact you if anything needs changing.`}
        </p>
      </div>
    </div>
  );
}
