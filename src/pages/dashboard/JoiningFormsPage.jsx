import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import Header from '@/components/Header';
import Modal from '@/components/Modal';
import { showToast } from '@/components/Toast';
import { useAuth } from '@/context/AuthContext';
import { useOutletView } from '@/context/OutletViewContext';
import { fmt, matchesSearch } from '@/lib/helpers';
import { JOINING_SECTIONS, JOINING_EXPORT_FIELDS, missingFields, missingSummary } from '@/lib/joiningFields';
import {
  listDocumentTypes, addDocumentType, addSuggestedDocumentTypes, updateDocumentType, deleteDocumentType,
  listInvites, createInvite, updateInvite, requestChanges, extendInvite,
  getDocumentUrl, hrSetDocumentRemoved, listSubmissions, activeDocuments, purgeOrphanFiles, employeePrefillFromInvite,
  setInviteDocuments, docSnapshot,
  joiningLink, whatsappShareUrl, JOINING_STATUS_BADGE, JOINING_LINK_DAYS,
} from '@/services/joiningService';
import { exportRequestSheet, fmtExportDateTime } from '@/lib/requestExport';
import JoiningLinkReadyModal from '@/components/JoiningLinkReadyModal';

// Joining Forms (20261114_1): HR sends a new joiner a link to fill personal
// details and upload the documents ticked for them, with a temporary code
// (TMP-0001 …). All joining documents live here. "Finalise & Create Employee"
// opens Add Employee prefilled; HR gives the ESSL code there and the record
// becomes Joined.

const STATUSES = ['All', 'Sent', 'Submitted', 'Changes Requested', 'Joined', 'Cancelled'];
const EMPTY_INVITE = {
  full_name: '', phone: '', email: '', department: '', designation: '', outlet_id: '',
  expected_join_date: '', valid_days: JOINING_LINK_DAYS, docs: {},
};

const isDocs = (inv) => inv?.kind === 'documents';
const isExpired = (inv) => ['Sent', 'Changes Requested'].includes(inv.status) && new Date(inv.expires_at) <= new Date();
const docProgress = (inv) => {
  const asked = inv.required_docs || [];
  const have = new Set(activeDocuments(inv).map((d) => d.doc_type_id));
  return { done: asked.filter((d) => have.has(d.id)).length, total: asked.length };
};
/** Documents asked for that have no live file yet. */
const missingDocs = (inv) => {
  const have = new Set(activeDocuments(inv).map((d) => d.doc_type_id));
  return (inv.required_docs || []).filter((d) => !have.has(d.id));
};
// The joiner has handed the form in (or HR has it back to fix): what is still
// missing then is worth flagging. While a link is just Sent, the joiner is
// still filling it; once Joined, HR completes the employee record instead.
const flagsMissing = (inv) => !isDocs(inv) && ['Submitted', 'Changes Requested'].includes(inv.status);

// What the joiner typed, by section (the current form and every saved version).
// Every field is listed so HR sees what was skipped: required and HR-needed
// ones (bank details, PAN) show "Not filled" in red, the rest a dash.
function DetailsView({ details }) {
  const d = details || {};
  if (!Object.keys(d).length) return <p style={{ fontSize: 13, color: 'var(--text-muted)' }}>The joiner hasn't filled anything yet.</p>;
  return JOINING_SECTIONS.map((section) => {
    const rows = section.fields.filter(([, , opt = {}]) => !opt.showIf || opt.showIf(d));
    return (
      <div key={section.title} style={{ marginBottom: 12 }}>
        <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: 0.4, marginBottom: 4 }}>{section.title}</div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '4px 16px' }}>
          {rows.map(([key, label, opt = {}]) => (
            <div key={key} style={{ fontSize: 13, ...(opt.full ? { gridColumn: '1 / -1' } : {}) }}>
              <span style={{ color: 'var(--text-muted)' }}>{label}: </span>
              {d[key] ? (
                <span style={{ whiteSpace: 'pre-wrap' }}>{opt.type === 'date' ? fmt.date(d[key]) : d[key]}</span>
              ) : opt.required || opt.needed ? (
                <span style={{ color: 'var(--danger)', fontWeight: 600 }}><i className="fas fa-circle-exclamation" style={{ marginRight: 4 }} />Not filled</span>
              ) : (
                <span style={{ color: 'var(--text-muted)' }}>—</span>
              )}
            </div>
          ))}
        </div>
      </div>
    );
  });
}

// Tick the documents a joiner must upload, each required or optional. A
// document missing from `value` counts as ticked with its default, so one HR
// adds here is asked for straight away. Documents in `lockedIds` already have
// files and stay ticked. `onAdd` adds a new document to the company's list.
function DocPicker({ options, value, onChange, lockedIds = new Set(), onAdd, onAddSuggested }) {
  const [name, setName] = useState('');
  const [adding, setAdding] = useState(false);
  const add = async () => {
    if (!name.trim()) return showToast('Enter the document name', 'error');
    setAdding(true);
    const ok = await onAdd(name.trim());
    setAdding(false);
    if (ok) setName('');
  };
  return (
    <>
      {options.length === 0 && (
        <div style={{ fontSize: 13, background: 'var(--bg)', borderRadius: 8, padding: '10px 12px', marginBottom: 8 }}>
          <i className="fas fa-triangle-exclamation" style={{ color: 'var(--warning)', marginRight: 6 }} />
          Your document list is empty, so this link would not ask for any documents.{' '}
          {onAddSuggested && <button type="button" className="btn btn-outline btn-sm" style={{ marginLeft: 4 }} onClick={onAddSuggested}>Add suggested list</button>}
          <div style={{ color: 'var(--text-muted)', marginTop: 4 }}>Aadhaar, PAN, photo, bank proof, marksheets, experience letters. Or add your own below.</div>
        </div>
      )}
      {options.map((d) => {
        const sel = value[d.id] || { ask: true, required: d.required_default };
        const locked = lockedIds.has(d.id);
        const setSel = (patch) => onChange({ ...value, [d.id]: { ...sel, ...patch } });
        return (
          <div key={d.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '6px 0', borderBottom: '1px solid var(--border-light)' }}>
            <label style={{ display: 'flex', gap: 8, alignItems: 'center', flex: 1, fontSize: 13 }} title={locked ? 'Already has files, so it stays on this link' : undefined}>
              <input type="checkbox" checked={sel.ask || locked} disabled={locked} onChange={(e) => setSel({ ask: e.target.checked })} /> {d.name}
              {locked && <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>(has files)</span>}
            </label>
            {(sel.ask || locked) && (
              <select className="form-select" style={{ width: 120, padding: '4px 8px', fontSize: 12 }} value={sel.required ? 'req' : 'opt'} onChange={(e) => setSel({ required: e.target.value === 'req' })}>
                <option value="req">Required</option>
                <option value="opt">Optional</option>
              </select>
            )}
          </div>
        );
      })}
      <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
        <input className="form-input" placeholder="Another document, e.g. Driving Licence" maxLength={80} value={name}
          onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } }} />
        <button type="button" className="btn btn-outline btn-sm" onClick={add} disabled={adding}>{adding ? 'Adding…' : 'Add'}</button>
      </div>
      <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 4 }}>A document you add here is also saved to the Document List for future links.</div>
    </>
  );
}

export default function JoiningFormsPage() {
  const { tenant, profile } = useAuth();
  const { outlets } = useOutletView();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const [tab, setTab] = useState('joiners');
  const [invites, setInvites] = useState([]);
  const [docTypes, setDocTypes] = useState([]);
  const [loading, setLoading] = useState(true);
  const [status, setStatus] = useState('All');
  const [search, setSearch] = useState('');

  const [showNew, setShowNew] = useState(false);
  const [newForm, setNewForm] = useState(EMPTY_INVITE);
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState(null);

  const [viewId, setViewId] = useState(null);
  const [changeNote, setChangeNote] = useState('');
  const [showChanges, setShowChanges] = useState(false);
  const [sendingBack, setSendingBack] = useState(false);
  const [newDoc, setNewDoc] = useState({ name: '', description: '', required_default: true });
  const [versions, setVersions] = useState([]);
  const [openVersion, setOpenVersion] = useState(null);
  const [editDocs, setEditDocs] = useState(null); // { [docTypeId]: { ask, required } } while HR changes a link's documents
  const [savingDocs, setSavingDocs] = useState(false);

  const company = tenant?.company_name || '';
  const viewing = invites.find((i) => i.id === viewId) || null;

  // Submitted versions load only when a joiner is opened (one small query).
  const viewingSubmittedAt = viewing?.submitted_at;
  useEffect(() => {
    setOpenVersion(null);
    setEditDocs(null);
    if (!viewId) { setVersions([]); return; }
    listSubmissions(viewId).then(({ data }) => setVersions(data));
  }, [viewId, viewingSubmittedAt]);

  // quiet = background refresh: no spinner, no error toast.
  const fetchData = useCallback(async (quiet = false) => {
    if (!tenant) return;
    if (!quiet) setLoading(true);
    const [inv, dt] = await Promise.all([listInvites(tenant.id), listDocumentTypes(tenant.id)]);
    if (inv.error && !quiet) showToast('Could not load joining forms: ' + inv.error.message, 'error');
    if (!inv.error) setInvites(inv.data);
    if (!dt.error) setDocTypes(dt.data);
    setLoading(false);
  }, [tenant]);

  useEffect(() => { fetchData(); }, [fetchData]);

  // Stays in step with what joiners type/upload: refresh when HR comes back
  // to the tab, and every 20 s while the page is on screen (one small query
  // for this company only; nothing runs while the tab is hidden).
  useEffect(() => {
    const refresh = () => { if (document.visibilityState === 'visible') fetchData(true); };
    const timer = setInterval(refresh, 20000);
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [fetchData]);
  useEffect(() => { if (tenant?.id) purgeOrphanFiles(tenant.id); }, [tenant?.id]);

  // Deep link from a "Joining form submitted" notification: ?id=<invite id>.
  useEffect(() => {
    const id = searchParams.get('id');
    const hit = id && invites.find((i) => i.id === id);
    if (hit) {
      setTab(hit.kind === 'documents' ? 'employee_docs' : 'joiners');
      setStatus('All');
      setViewId(id);
      setSearchParams({}, { replace: true });
    }
  }, [searchParams, invites, setSearchParams]);

  // Joiners tab = new-joiner forms; Employee Documents tab = document links
  // sent to existing employees from the Employees page (20261115_4).
  const isDocsTab = tab === 'employee_docs';
  const tabInvites = useMemo(() => invites.filter((i) => (i.kind === 'documents') === isDocsTab), [invites, isDocsTab]);
  const docsCount = useMemo(() => invites.filter((i) => i.kind === 'documents').length, [invites]);

  const counts = useMemo(() => {
    const c = { All: tabInvites.length };
    tabInvites.forEach((i) => { c[i.status] = (c[i.status] || 0) + 1; });
    return c;
  }, [tabInvites]);

  const shown = useMemo(() => tabInvites.filter((i) => (status === 'All' || i.status === status)
    && matchesSearch(search, i.full_name, i.temp_code, i.employee?.employee_id, i.phone, i.designation, i.department, i.outlet?.name)), [tabInvites, status, search]);

  // Offline copy of every joiner's details (the list as shown), for HR's records.
  const exportShown = () => {
    if (!shown.length) return showToast('Nothing to export', 'error');
    exportRequestSheet(shown.map((i) => {
      const d = i.details || {};
      const row = {
        'Temp Code': i.temp_code, 'Employee Code': i.employee?.employee_id || '', Name: i.full_name, Status: i.status,
        Outlet: i.outlet?.name || '', Designation: i.designation, Department: i.department,
        'Expected Joining Date': i.expected_join_date || '', 'Actual Joining Date': i.employee?.join_date || '',
        Submitted: fmtExportDateTime(i.submitted_at), Joined: fmtExportDateTime(i.joined_at),
      };
      if (!isDocsTab) {
        row['Details Not Filled'] = missingSummary(missingFields(d));
        JOINING_EXPORT_FIELDS.forEach(([key, label]) => { row[label] = d[key] || ''; });
      }
      row.Documents = activeDocuments(i).map((f) => `${f.doc_name}: ${f.file_name}`).join('; ');
      row['Documents Not Uploaded'] = missingDocs(i).map((x) => `${x.name}${x.required ? '' : ' (optional)'}`).join(', ');
      return row;
    }), isDocsTab
      ? { sheet: 'Employee Documents', file: `employee_documents_${status}` }
      : { sheet: 'Joining Forms', file: `joining_forms_${status}` });
  };

  const activeDocTypes = docTypes.filter((d) => d.active);

  const openNew = () => {
    const docs = {};
    activeDocTypes.forEach((d) => { docs[d.id] = { ask: true, required: d.required_default }; });
    setNewForm({ ...EMPTY_INVITE, docs });
    setShowNew(true);
  };

  const handleCreate = async () => {
    if (newForm.full_name.trim().length < 2) return showToast('Enter the joiner\'s name', 'error');
    const digits = newForm.phone.replace(/\D/g, '');
    if (digits && digits.length !== 10) return showToast('Mobile number must be 10 digits', 'error');
    setCreating(true);
    const docs = {};
    activeDocTypes.forEach((d) => { docs[d.id] = newForm.docs[d.id] || { ask: true, required: d.required_default }; });
    const { data, error } = await createInvite(tenant.id, profile.id, { ...newForm, phone: digits, docs }, activeDocTypes);
    setCreating(false);
    if (error) return showToast('Could not create the link: ' + error.message, 'error');
    setShowNew(false);
    setCreated(data);
    fetchData();
  };

  const copyLink = async (inv) => {
    try {
      await navigator.clipboard.writeText(joiningLink(inv.token));
      showToast('Link copied', 'success');
    } catch {
      window.prompt('Copy this link', joiningLink(inv.token));
    }
  };

  const openDoc = async (doc, download = false) => {
    const { url, error } = await getDocumentUrl(doc.file_path, download);
    if (error || !url) return showToast('Could not open the document', 'error');
    window.open(url, '_blank', 'noopener');
  };

  // Nothing is ever deleted: a removed file is kept and can be restored.
  const setDocRemoved = async (doc, removed) => {
    if (removed && !window.confirm(`Remove ${doc.file_name}? It stays saved in this joiner's record and you can restore it any time.`)) return;
    const { error } = await hrSetDocumentRemoved(doc, removed);
    if (error) return showToast('Failed: ' + error.message, 'error');
    showToast(removed ? 'Removed (kept in records)' : 'Restored', 'success');
    fetchData(true);
  };

  const act = async (promise, okMsg) => {
    const { error } = await promise;
    if (error) return showToast('Failed: ' + error.message, 'error');
    showToast(okMsg, 'success');
    fetchData();
  };

  const finalise = (inv) => {
    navigate('/employees', { state: { prefillFromJoining: employeePrefillFromInvite(inv) } });
  };

  const handleAddDocType = async () => {
    if (!newDoc.name.trim()) return showToast('Enter the document name', 'error');
    const { error } = await addDocumentType(tenant.id, newDoc, (docTypes.length + 1) * 10);
    if (error) return showToast(error.code === '23505' ? 'That document is already in the list' : 'Failed: ' + error.message, 'error');
    setNewDoc({ name: '', description: '', required_default: true });
    fetchData();
  };

  // From the New Joiner / Change documents pickers: saved to the company list
  // and ticked (the picker treats a document it has no entry for as ticked).
  const addDocFromPicker = async (name) => {
    const { error } = await addDocumentType(tenant.id, { name, description: '', required_default: true }, (docTypes.length + 1) * 10);
    if (error) { showToast(error.code === '23505' ? 'That document is already in the list' : 'Failed: ' + error.message, 'error'); return false; }
    await fetchData(true);
    return true;
  };
  const addSuggestedFromPicker = async () => {
    const { error } = await addSuggestedDocumentTypes(tenant.id);
    if (error) return showToast('Failed: ' + error.message, 'error');
    fetchData(true);
  };

  // Change documents on a link already sent: what it asks now, plus the rest
  // of the company list (unticked).
  const docOptions = (inv) => {
    const asked = inv.required_docs || [];
    const askedIds = new Set(asked.map((d) => d.id));
    return [
      ...asked.map((d) => ({ id: d.id, name: d.name, description: d.description, required_default: d.required })),
      ...activeDocTypes.filter((d) => !askedIds.has(d.id)),
    ];
  };
  const startEditDocs = (inv) => {
    const v = {};
    (inv.required_docs || []).forEach((d) => { v[d.id] = { ask: true, required: !!d.required }; });
    activeDocTypes.forEach((d) => { if (!v[d.id]) v[d.id] = { ask: false, required: d.required_default }; });
    setEditDocs(v);
  };
  const saveDocs = async (inv) => {
    const locked = new Set((inv.documents || []).map((f) => f.doc_type_id));
    const list = docOptions(inv).filter((d) => (editDocs[d.id]?.ask ?? true) || locked.has(d.id))
      .map((d) => docSnapshot(d, editDocs[d.id]?.required ?? d.required_default));
    if (inv.status === 'Submitted'
      && !window.confirm('This form is already submitted. Saving sends it back to the joiner so they can upload the documents, then they submit again. Continue?')) return;
    setSavingDocs(true);
    const { error } = await setInviteDocuments(inv, list);
    setSavingDocs(false);
    if (error) return showToast('Failed: ' + error.message, 'error');
    showToast(inv.status === 'Submitted' ? 'Documents updated and sent back to the joiner, send them the link again' : 'Documents updated, the joiner sees them on the same link', 'success');
    setEditDocs(null);
    fetchData(true);
  };

  const linkActions = (inv, size = 'btn-sm') => (
    <>
      <button className={`btn btn-outline ${size}`} onClick={() => copyLink(inv)} title="Copy link"><i className="fas fa-link" /> Copy link</button>
      <a className={`btn btn-outline ${size}`} href={whatsappShareUrl(inv, company)} target="_blank" rel="noopener noreferrer" title="Send on WhatsApp">
        <i className="fab fa-whatsapp" style={{ color: '#25D366' }} /> WhatsApp
      </a>
    </>
  );

  return (
    <>
      <Header title="Joining Forms" breadcrumb="New joiner details and documents before joining"
        actions={<button className="btn btn-primary" onClick={openNew}><i className="fas fa-plus" style={{ marginRight: 6 }} />New Joiner Link</button>}
      />
      <div className="page-content">
        <div className="filter-bar">
          <button className={`btn btn-sm ${tab === 'joiners' ? 'btn-primary' : 'btn-outline'}`} onClick={() => { setTab('joiners'); setStatus('All'); }}>Joiners</button>
          <button className={`btn btn-sm ${tab === 'employee_docs' ? 'btn-primary' : 'btn-outline'}`} onClick={() => { setTab('employee_docs'); setStatus('All'); }}
            title="Document links sent to existing employees from the Employees page">
            Employee Documents {docsCount ? <span style={{ opacity: 0.75 }}>({docsCount})</span> : null}
          </button>
          <button className={`btn btn-sm ${tab === 'documents' ? 'btn-primary' : 'btn-outline'}`} onClick={() => setTab('documents')}>Document List</button>
        </div>

        {loading ? (
          <div style={{ padding: 40, textAlign: 'center', color: 'var(--text-muted)' }}><div className="spinner" style={{ margin: '0 auto 16px' }} />Loading…</div>
        ) : tab === 'documents' ? (
          <div className="card">
            <div className="card-header">
              <h3>Documents a joiner can be asked for</h3>
              {docTypes.length === 0 && (
                <button className="btn btn-outline btn-sm" onClick={async () => { await addSuggestedDocumentTypes(tenant.id); fetchData(); }}>Add suggested list</button>
              )}
            </div>
            <div className="card-body">
              <p style={{ fontSize: 13, color: 'var(--text-muted)', marginTop: 0 }}>
                When you make a joiner link, these are ticked for you. You can untick any, or mark one optional, for that joiner only.
              </p>
              <div style={{ display: 'flex', gap: 8, marginBottom: 12, flexWrap: 'wrap', alignItems: 'center' }}>
                <input className="form-input" placeholder="Document name, e.g. Aadhaar Card" style={{ flex: '2 1 200px' }} value={newDoc.name} onChange={(e) => setNewDoc({ ...newDoc, name: e.target.value })} />
                <input className="form-input" placeholder="Hint for the joiner (optional)" style={{ flex: '2 1 200px' }} value={newDoc.description} onChange={(e) => setNewDoc({ ...newDoc, description: e.target.value })} />
                <label style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 13 }}>
                  <input type="checkbox" checked={newDoc.required_default} onChange={(e) => setNewDoc({ ...newDoc, required_default: e.target.checked })} /> Required
                </label>
                <button className="btn btn-primary btn-sm" onClick={handleAddDocType}>Add</button>
              </div>
              {docTypes.length === 0 ? (
                <p style={{ color: 'var(--text-muted)', fontSize: 13 }}>No documents yet. Add your own, or press "Add suggested list" (Aadhaar, PAN, photo, bank proof, marksheets, experience letters).</p>
              ) : docTypes.map((d) => (
                <div key={d.id} className="settings-list-row" style={{ opacity: d.active ? 1 : 0.55 }}>
                  <div>
                    <div style={{ fontSize: 13, fontWeight: 600 }}>
                      {d.name} <span className={`badge ${d.required_default ? 'badge-warning' : 'badge-secondary'}`} style={{ marginLeft: 6 }}>{d.required_default ? 'Required' : 'Optional'}</span>
                      {!d.active && <span className="badge badge-secondary" style={{ marginLeft: 6 }}>Hidden</span>}
                    </div>
                    {d.description && <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{d.description}</div>}
                  </div>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button className="btn btn-outline btn-sm" onClick={() => act(updateDocumentType(d.id, { required_default: !d.required_default }), 'Updated')}>
                      Make {d.required_default ? 'optional' : 'required'}
                    </button>
                    <button className="btn btn-outline btn-sm" onClick={() => act(updateDocumentType(d.id, { active: !d.active }), d.active ? 'Hidden from new links' : 'Shown again')}>
                      {d.active ? 'Hide' : 'Show'}
                    </button>
                    <button className="btn btn-outline btn-icon btn-sm" style={{ color: 'var(--danger)' }} title="Delete"
                      onClick={() => { if (window.confirm(`Delete "${d.name}" from the list? Links already sent keep it.`)) act(deleteDocumentType(d.id), 'Deleted'); }}>
                      <i className="fas fa-trash" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        ) : (
          <>
            {!isDocsTab && activeDocTypes.length === 0 && (
              <div className="card" style={{ marginBottom: 12, borderLeft: '4px solid var(--warning)' }}><div className="card-body" style={{ fontSize: 13, display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
                <span style={{ flex: '1 1 300px' }}>
                  <i className="fas fa-triangle-exclamation" style={{ color: 'var(--warning)', marginRight: 6 }} />
                  <b>No documents set up.</b> Joiner links don't ask for any documents until you add them to the Document List.
                  Links already sent can be given documents from <b>View &gt; Change documents</b>.
                </span>
                <button className="btn btn-primary btn-sm" onClick={addSuggestedFromPicker}>Add suggested list</button>
                <button className="btn btn-outline btn-sm" onClick={() => setTab('documents')}>Open Document List</button>
              </div></div>
            )}
            <div className="filter-bar" style={{ flexWrap: 'wrap' }}>
              {STATUSES.filter((s) => !(isDocsTab && s === 'Joined')).map((s) => (
                <button key={s} className={`btn btn-sm ${status === s ? 'btn-primary' : 'btn-outline'}`} onClick={() => setStatus(s)}>
                  {s} {counts[s] ? <span style={{ opacity: 0.75 }}>({counts[s]})</span> : null}
                </button>
              ))}
              <input className="form-input" style={{ maxWidth: 260, marginLeft: 'auto' }} placeholder="Search name, code, phone" value={search} onChange={(e) => setSearch(e.target.value)} />
              <button className="btn btn-outline btn-sm" onClick={exportShown} title="Download every joiner shown, with all details, as Excel">
                <i className="fas fa-file-excel" style={{ marginRight: 6 }} />Export
              </button>
            </div>
            <div className="card">
              <div className="table-wrap">
                <table>
                  <thead><tr>
                    <th>{isDocsTab ? 'Emp Code' : 'Temp Code'}</th><th>Name</th><th>Phone</th><th>Role / Outlet</th>
                    <th>{isDocsTab ? 'Sent' : 'Expected joining'}</th><th>Status</th><th>Documents</th><th>Link till</th><th>Actions</th>
                  </tr></thead>
                  <tbody>
                    {shown.length === 0 ? (
                      <tr><td colSpan={9} style={{ textAlign: 'center', color: 'var(--text-muted)', padding: 40 }}>
                        {tabInvites.length ? 'Nothing matches.' : isDocsTab
                          ? 'No employee document links yet. On the Employees page, press the upload icon next to an employee\'s name.'
                          : 'No joiner links yet. Press "New Joiner Link" to send one.'}
                      </td></tr>
                    ) : shown.map((inv) => {
                      const p = docProgress(inv);
                      const flag = flagsMissing(inv);
                      const missF = flag ? missingFields(inv.details) : [];
                      const missReqDocs = flag ? missingDocs(inv).filter((x) => x.required).length : 0;
                      return (
                        <tr key={inv.id}>
                          <td style={{ fontWeight: 600, whiteSpace: 'nowrap' }}>
                            {isDocs(inv) ? (
                              <>
                                {inv.employee?.employee_id || '—'}
                                <div style={{ fontSize: 11, fontWeight: 400, color: 'var(--text-muted)' }}>{inv.temp_code}</div>
                              </>
                            ) : (
                              <>
                                {inv.temp_code}
                                {inv.employee?.employee_id && <div style={{ fontSize: 11, fontWeight: 400, color: 'var(--text-muted)' }}>Emp {inv.employee.employee_id}</div>}
                              </>
                            )}
                          </td>
                          <td>{inv.full_name}</td>
                          <td>{inv.phone || '—'}</td>
                          <td style={{ fontSize: 12 }}>{[inv.designation, inv.outlet?.name].filter(Boolean).join(' · ') || '—'}</td>
                          <td style={{ whiteSpace: 'nowrap' }}>
                            {isDocs(inv) ? fmt.date(inv.created_at) : inv.expected_join_date ? fmt.date(inv.expected_join_date) : '—'}
                            {!isDocs(inv) && inv.status === 'Joined' && inv.employee?.join_date && (
                              <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>Joined {fmt.date(inv.employee.join_date)}</div>
                            )}
                          </td>
                          <td>
                            <span className={`badge ${JOINING_STATUS_BADGE[inv.status]}`}>{inv.status}</span>
                            {isExpired(inv) && <span className="badge badge-danger" style={{ marginLeft: 4 }}>Expired</span>}
                            {inv.status === 'Sent' && !inv.opened_at && <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>Not opened yet</div>}
                            {missF.length > 0 && (
                              <div style={{ fontSize: 11, color: 'var(--danger)', fontWeight: 600 }} title={`Not filled: ${missingSummary(missF)}`}>
                                <i className="fas fa-circle-exclamation" /> {missF.length} detail{missF.length > 1 ? 's' : ''} not filled
                              </div>
                            )}
                          </td>
                          <td style={missReqDocs ? { color: 'var(--danger)', fontWeight: 600 } : undefined} title={missReqDocs ? `${missReqDocs} required document(s) not uploaded` : undefined}>
                            {p.total ? `${p.done}/${p.total}` : '—'} <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>{activeDocuments(inv).length ? `(${activeDocuments(inv).length} files)` : ''}</span></td>
                          <td style={{ whiteSpace: 'nowrap' }}>{['Sent', 'Changes Requested'].includes(inv.status) ? fmt.date(inv.expires_at) : '—'}</td>
                          <td style={{ whiteSpace: 'nowrap' }}>
                            <button className="btn btn-primary btn-sm" onClick={() => setViewId(inv.id)}>View</button>{' '}
                            {['Sent', 'Changes Requested'].includes(inv.status) && (
                              <button className="btn btn-outline btn-icon btn-sm" title="Copy link" onClick={() => copyLink(inv)}><i className="fas fa-link" /></button>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          </>
        )}
      </div>

      {/* New joiner link */}
      <Modal show={showNew} onClose={() => setShowNew(false)} title="New Joiner Link" width="560px"
        footer={<>
          <button className="btn btn-outline" onClick={() => setShowNew(false)}>Cancel</button>
          <button className="btn btn-primary" onClick={handleCreate} disabled={creating}>{creating ? 'Creating…' : 'Create link'}</button>
        </>}
      >
        <p style={{ fontSize: 13, color: 'var(--text-muted)', marginTop: 0 }}>
          The joiner gets a temporary code (TMP-…) now. The ESSL code is given later, when you finalise the joining.
        </p>
        <div className="form-group"><label className="form-label">Joiner's full name *</label>
          <input className="form-input" maxLength={120} value={newForm.full_name} onChange={(e) => setNewForm({ ...newForm, full_name: e.target.value })} /></div>
        <div className="form-row">
          <div className="form-group"><label className="form-label">Mobile (for WhatsApp)</label>
            <input className="form-input" type="tel" maxLength={14} value={newForm.phone} onChange={(e) => setNewForm({ ...newForm, phone: e.target.value })} placeholder="10-digit mobile" /></div>
          <div className="form-group"><label className="form-label">Email</label>
            <input className="form-input" type="email" maxLength={254} value={newForm.email} onChange={(e) => setNewForm({ ...newForm, email: e.target.value })} /></div>
        </div>
        <div className="form-row">
          <div className="form-group"><label className="form-label">Designation</label>
            <input className="form-input" maxLength={100} value={newForm.designation} onChange={(e) => setNewForm({ ...newForm, designation: e.target.value })} /></div>
          <div className="form-group"><label className="form-label">Department</label>
            <input className="form-input" maxLength={100} value={newForm.department} onChange={(e) => setNewForm({ ...newForm, department: e.target.value })} /></div>
        </div>
        <div className="form-row">
          {outlets.length > 0 && (
            <div className="form-group"><label className="form-label">Outlet</label>
              <select className="form-select" value={newForm.outlet_id} onChange={(e) => setNewForm({ ...newForm, outlet_id: e.target.value })}>
                <option value="">Select outlet</option>
                {outlets.filter((o) => o.is_active !== false).map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
              </select></div>
          )}
          <div className="form-group"><label className="form-label">Expected joining date</label>
            <input className="form-input" type="date" value={newForm.expected_join_date} onChange={(e) => setNewForm({ ...newForm, expected_join_date: e.target.value })} /></div>
        </div>
        <div className="form-group"><label className="form-label">Link open for (days)</label>
          <input className="form-input" type="number" min={1} max={90} style={{ maxWidth: 120 }} value={newForm.valid_days} onChange={(e) => setNewForm({ ...newForm, valid_days: e.target.value })} /></div>

        <div className="form-group">
          <label className="form-label">Documents to upload</label>
          <DocPicker options={activeDocTypes} value={newForm.docs} onChange={(docs) => setNewForm((f) => ({ ...f, docs }))}
            onAdd={addDocFromPicker} onAddSuggested={addSuggestedFromPicker} />
        </div>
      </Modal>

      {/* Link ready */}
      <JoiningLinkReadyModal invite={created} company={company} onClose={() => setCreated(null)} />

      {/* View one joiner */}
      <Modal show={!!viewing} onClose={() => { setViewId(null); setShowChanges(false); }} width="720px"
        title={viewing ? (isDocs(viewing)
          ? `${viewing.employee?.employee_id || viewing.temp_code} · ${viewing.full_name} · documents`
          : `${viewing.temp_code} · ${viewing.full_name}`) : ''}
        footer={viewing && (showChanges && viewing.status === 'Submitted' ? (
          // The note box sits in the footer, which never scrolls: HR is usually
          // at the bottom of a filled form, so a box at the top of the body
          // opened out of sight and "Ask for changes" looked dead.
          <div style={{ width: '100%' }}>
            <label className="form-label">What should {isDocs(viewing) ? 'the employee' : 'the joiner'} fix? They see this note on the form.</label>
            <textarea className="form-input" rows={3} maxLength={1000} autoFocus value={changeNote}
              onChange={(e) => setChangeNote(e.target.value)} placeholder="e.g. Aadhaar photo is blurred, upload again" />
            <div style={{ display: 'flex', gap: 8, marginTop: 8, justifyContent: 'flex-end' }}>
              <button className="btn btn-outline" disabled={sendingBack} onClick={() => { setShowChanges(false); setChangeNote(''); }}>Cancel</button>
              <button className="btn btn-primary" disabled={sendingBack} onClick={async () => {
                if (!changeNote.trim()) return showToast('Write what needs changing', 'error');
                setSendingBack(true);
                const { error } = await requestChanges(viewing, changeNote);
                setSendingBack(false);
                if (error) return showToast('Failed: ' + error.message, 'error');
                showToast(`Sent back to the ${isDocs(viewing) ? 'employee' : 'joiner'}, send them the link again`, 'success');
                setShowChanges(false); setChangeNote('');
                fetchData(true);
              }}>{sendingBack ? 'Sending…' : 'Send back'}</button>
            </div>
          </div>
        ) : <>
          <button className="btn btn-outline" onClick={() => { setViewId(null); setShowChanges(false); }}>Close</button>
          {['Sent', 'Submitted', 'Changes Requested'].includes(viewing.status) && (
            <button className="btn btn-outline" style={{ color: 'var(--danger)' }}
              onClick={() => { if (window.confirm(`Cancel this link? ${isDocs(viewing) ? 'The employee' : 'The joiner'} will not be able to open it. Files already uploaded stay saved.`)) act(updateInvite(viewing.id, { status: 'Cancelled' }), 'Link cancelled'); }}>
              Cancel link
            </button>
          )}
          {viewing.status === 'Submitted' && (
            <>
              <button className="btn btn-outline" onClick={() => {
                // Start the note with what is missing, so HR only has to send it.
                const mf = isDocs(viewing) ? [] : missingFields(viewing.details);
                const md = missingDocs(viewing);
                const lines = [
                  mf.length ? `Please fill: ${mf.map((m) => m.label).join(', ')}` : '',
                  md.length ? `Please upload: ${md.map((x) => x.name).join(', ')}` : '',
                ].filter(Boolean);
                if (lines.length && !changeNote.trim()) setChangeNote(lines.join('\n'));
                setShowChanges(true);
              }}>Ask for changes</button>
              {!isDocs(viewing) && <button className="btn btn-primary" onClick={() => finalise(viewing)}>Finalise &amp; Create Employee</button>}
            </>
          )}
        </>)}
      >
        {viewing && (() => {
          const d = viewing.details || {};
          const p = docProgress(viewing);
          return (
            <>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', marginBottom: 12 }}>
                <span className={`badge ${JOINING_STATUS_BADGE[viewing.status]}`}>{viewing.status}</span>
                {isExpired(viewing) && <span className="badge badge-danger">Link expired</span>}
                {[viewing.designation, viewing.department, viewing.outlet?.name].filter(Boolean).map((t) => <span key={t} className="badge badge-secondary">{t}</span>)}
                {viewing.expected_join_date && <span className="badge badge-secondary">Expected joining {fmt.date(viewing.expected_join_date)}</span>}
                {viewing.status === 'Joined' && viewing.employee?.join_date && <span className="badge badge-success">Actual joining {fmt.date(viewing.employee.join_date)}</span>}
              </div>
              <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 12 }}>
                Sent {fmt.date(viewing.created_at)}
                {viewing.opened_at ? ` · opened ${fmt.date(viewing.opened_at)}` : ' · not opened yet'}
                {viewing.submitted_at ? ` · submitted ${fmt.date(viewing.submitted_at)}` : ''}
                {viewing.joined_at ? ` · joined ${fmt.date(viewing.joined_at)}` : ''}
              </div>

              {isDocs(viewing) && viewing.profile_id && (
                <div className="card" style={{ marginBottom: 12, borderLeft: '4px solid var(--primary)' }}><div className="card-body" style={{ fontSize: 13 }}>
                  Document upload link for employee {viewing.employee?.employee_id ? <b>{viewing.employee.employee_id}</b> : ''}. Every file stays saved here.{' '}
                  <a href={`/employees?edit=${viewing.profile_id}`} onClick={(e) => { e.preventDefault(); navigate(`/employees?edit=${viewing.profile_id}`); }}>Open employee</a>
                </div></div>
              )}

              {viewing.status === 'Joined' && viewing.profile_id && (
                <div className="card" style={{ marginBottom: 12, borderLeft: '4px solid var(--success)' }}><div className="card-body" style={{ fontSize: 13 }}>
                  Employee {viewing.employee?.employee_id ? <b>{viewing.employee.employee_id}</b> : ''} created from this form. Everything below stays saved here. <a href={`/employees?edit=${viewing.profile_id}`} onClick={(e) => { e.preventDefault(); navigate(`/employees?edit=${viewing.profile_id}`); }}>Open employee</a>
                </div></div>
              )}

              {['Sent', 'Changes Requested'].includes(viewing.status) && (
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 14 }}>
                  {linkActions(viewing)}
                  <button className="btn btn-outline btn-sm" onClick={() => act(extendInvite(viewing), `Link open ${JOINING_LINK_DAYS} more days`)}>
                    <i className="fas fa-clock-rotate-left" /> Extend {JOINING_LINK_DAYS} days
                  </button>
                  <span style={{ fontSize: 12, color: 'var(--text-muted)', alignSelf: 'center' }}>Open till {fmt.date(viewing.expires_at)}</span>
                </div>
              )}

              {viewing.status === 'Changes Requested' && viewing.hr_note && (
                <div style={{ fontSize: 13, background: 'var(--bg)', borderRadius: 8, padding: '8px 12px', marginBottom: 12 }}>
                  <b>Asked for changes:</b> {viewing.hr_note}
                </div>
              )}

              {(() => {
                // What the joiner skipped, at the top so HR can't miss it.
                if (isDocs(viewing) || !(flagsMissing(viewing) || (viewing.status === 'Sent' && Object.keys(d).length))) return null;
                const mf = missingFields(d);
                const md = missingDocs(viewing);
                if (!mf.length && !md.length) {
                  return flagsMissing(viewing) ? (
                    <div style={{ fontSize: 13, color: 'var(--success)', marginBottom: 12 }}><i className="fas fa-circle-check" style={{ marginRight: 6 }} />All required details{(viewing.required_docs || []).length ? ' and documents' : ''} are in.</div>
                  ) : null;
                }
                const bySection = new Map();
                mf.forEach((m) => bySection.set(m.section, [...(bySection.get(m.section) || []), m.label]));
                return (
                  <div className="card" style={{ marginBottom: 12, borderLeft: '4px solid var(--danger)' }}><div className="card-body" style={{ fontSize: 13 }}>
                    <div style={{ fontWeight: 700, marginBottom: 6 }}>
                      <i className="fas fa-circle-exclamation" style={{ color: 'var(--danger)', marginRight: 6 }} />
                      {viewing.status === 'Sent' ? 'Not filled yet (the joiner is still filling the form)' : 'Pending from the joiner'}
                    </div>
                    {[...bySection].map(([section, labels]) => (
                      <div key={section}><span style={{ color: 'var(--text-muted)' }}>{section}:</span> {labels.join(', ')}</div>
                    ))}
                    {md.length > 0 && (
                      <div><span style={{ color: 'var(--text-muted)' }}>Documents not uploaded:</span> {md.map((x) => `${x.name}${x.required ? '' : ' (optional)'}`).join(', ')}</div>
                    )}
                    {viewing.status === 'Submitted' && <div style={{ color: 'var(--text-muted)', marginTop: 6, fontSize: 12 }}>Press "Ask for changes" to send the form back with this list.</div>}
                  </div></div>
                );
              })()}

              <div style={{ display: 'flex', alignItems: 'center', gap: 8, margin: '4px 0 8px' }}>
                <h4 style={{ margin: 0, fontSize: 14, flex: 1 }}>Documents {p.total ? `(${p.done}/${p.total} uploaded)` : ''}</h4>
                {['Sent', 'Changes Requested', 'Submitted'].includes(viewing.status) && !editDocs && (
                  <button className="btn btn-outline btn-sm" onClick={() => startEditDocs(viewing)}><i className="fas fa-pen" style={{ marginRight: 6 }} />Change documents</button>
                )}
              </div>
              {editDocs ? (
                <div style={{ border: '1px solid var(--border-light)', borderRadius: 8, padding: 12, marginBottom: 12 }}>
                  <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 6 }}>
                    {viewing.status === 'Submitted'
                      ? 'Tick what this joiner must upload. Saving sends the form back to them with a note listing the new documents.'
                      : `Tick what this ${isDocs(viewing) ? 'employee' : 'joiner'} must upload. They see the change on the same link.`}
                  </div>
                  <DocPicker options={docOptions(viewing)} value={editDocs} onChange={setEditDocs}
                    lockedIds={new Set((viewing.documents || []).map((f) => f.doc_type_id))}
                    onAdd={addDocFromPicker} onAddSuggested={addSuggestedFromPicker} />
                  <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 10 }}>
                    <button className="btn btn-outline btn-sm" disabled={savingDocs} onClick={() => setEditDocs(null)}>Cancel</button>
                    <button className="btn btn-primary btn-sm" disabled={savingDocs} onClick={() => saveDocs(viewing)}>
                      {savingDocs ? 'Saving…' : viewing.status === 'Submitted' ? 'Save and send back' : 'Save documents'}
                    </button>
                  </div>
                </div>
              ) : (viewing.required_docs || []).length === 0 && !(viewing.documents || []).length ? (
                <p style={{ fontSize: 13, color: 'var(--text-muted)' }}>
                  No documents were asked for.
                  {['Sent', 'Changes Requested', 'Submitted'].includes(viewing.status) && ' Press "Change documents" to ask for some.'}
                </p>
              ) : (viewing.required_docs || []).map((rd) => {
                const files = (viewing.documents || []).filter((f) => f.doc_type_id === rd.id)
                  .sort((a, b) => (!!a.removed_at - !!b.removed_at) || a.uploaded_at.localeCompare(b.uploaded_at));
                const live = files.filter((f) => !f.removed_at);
                return (
                  <div key={rd.id} style={{ padding: '8px 0', borderBottom: '1px solid var(--border-light)' }}>
                    <div style={{ fontSize: 13, fontWeight: 600 }}>
                      {live.length ? <i className="fas fa-circle-check" style={{ color: 'var(--success)', marginRight: 6 }} /> : <i className="fas fa-circle" style={{ color: 'var(--border)', marginRight: 6 }} />}
                      {rd.name} <span style={{ fontWeight: 400, fontSize: 12, color: 'var(--text-muted)' }}>{rd.required ? 'required' : 'optional'}</span>
                    </div>
                    {live.length === 0 && (
                      <div style={{ fontSize: 12, marginLeft: 20, color: rd.required && flagsMissing(viewing) ? 'var(--danger)' : 'var(--text-muted)' }}>Not uploaded</div>
                    )}
                    {files.map((f) => (
                      <div key={f.id} style={{ display: 'flex', alignItems: 'center', gap: 8, marginLeft: 20, marginTop: 4, fontSize: 12, opacity: f.removed_at ? 0.6 : 1 }}>
                        <i className={`fas ${f.mime_type === 'application/pdf' ? 'fa-file-pdf' : 'fa-file-image'}`} style={{ color: 'var(--text-muted)' }} />
                        <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          <span style={f.removed_at ? { textDecoration: 'line-through' } : undefined}>{f.file_name}</span>
                          {f.removed_at && <span style={{ marginLeft: 6, color: 'var(--text-muted)' }}>removed by {f.removed_by === 'hr' ? 'HR' : 'joiner'} on {fmt.date(f.removed_at)}, kept</span>}
                        </span>
                        <button className="btn btn-outline btn-sm" onClick={() => openDoc(f)}>View</button>
                        <button className="btn btn-outline btn-sm" onClick={() => openDoc(f, true)} title="Download"><i className="fas fa-download" /></button>
                        {f.removed_at ? (
                          <button className="btn btn-outline btn-sm" onClick={() => setDocRemoved(f, false)} title="Show this file again">Restore</button>
                        ) : (
                          <button className="btn btn-outline btn-icon btn-sm" style={{ color: 'var(--danger)' }} title="Remove (kept in records)" onClick={() => setDocRemoved(f, true)}><i className="fas fa-eye-slash" /></button>
                        )}
                      </div>
                    ))}
                  </div>
                );
              })}

              {!isDocs(viewing) && (
                <>
                  <h4 style={{ margin: '18px 0 8px', fontSize: 14 }}>Details</h4>
                  <DetailsView details={d} />
                </>
              )}

              {versions.length > 0 && (
                <>
                  <h4 style={{ margin: '18px 0 4px', fontSize: 14 }}>Submitted versions</h4>
                  <p style={{ fontSize: 12, color: 'var(--text-muted)', margin: '0 0 8px' }}>
                    {isDocs(viewing)
                      ? 'Every time the employee submits, a copy of their file list is saved here for good.'
                      : 'Every time the joiner submits, a copy of their details and file list is saved here for good.'}
                  </p>
                  {versions.map((v) => (
                    <div key={v.id} style={{ border: '1px solid var(--border-light)', borderRadius: 8, marginBottom: 6 }}>
                      <button type="button" className="btn btn-sm" style={{ width: '100%', justifyContent: 'space-between', display: 'flex', background: 'none' }}
                        onClick={() => setOpenVersion(openVersion === v.id ? null : v.id)}>
                        <span><b>Version {v.version}</b> · submitted {fmtExportDateTime(v.submitted_at)} · {(v.documents || []).length} files</span>
                        <i className={`fas fa-chevron-${openVersion === v.id ? 'up' : 'down'}`} />
                      </button>
                      {openVersion === v.id && (
                        <div style={{ padding: '4px 12px 10px' }}>
                          {!isDocs(viewing) && <DetailsView details={v.details} />}
                          {(v.documents || []).length > 0 && (
                            <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                              Files: {v.documents.map((f) => `${f.doc_name} (${f.file_name})`).join(', ')}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  ))}
                </>
              )}
            </>
          );
        })()}
      </Modal>
    </>
  );
}
