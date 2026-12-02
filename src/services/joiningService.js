import { supabase } from '@/lib/supabase';

// Joining Forms (20261114_1): HR sends a new joiner a private link
// (/join/<token>); the joiner fills personal details and uploads the
// documents HR ticked, with no login. Each joiner carries a temporary code
// (TMP-0001 …) until HR finalises the joining and gives the ESSL code on the
// Add Employee form. Public calls go through token-gated RPCs; files go to the
// private `joining-documents` bucket under {token}/.

export const JOINING_BUCKET = 'joining-documents';
export const JOINING_MAX_BYTES = 5 * 1024 * 1024;
export const JOINING_ACCEPT = 'application/pdf,image/jpeg,image/png,image/webp';
export const JOINING_LINK_DAYS = 15;

export const JOINING_STATUS_BADGE = {
  Sent: 'badge-info',
  Submitted: 'badge-warning',
  'Changes Requested': 'badge-secondary',
  Joined: 'badge-success',
  Cancelled: 'badge-danger',
};

/** Suggested list for a company that has none yet — HR edits it freely. */
export const SUGGESTED_DOCUMENTS = [
  { name: 'Aadhaar Card', description: 'Front and back', required_default: true },
  { name: 'PAN Card', description: '', required_default: true },
  { name: 'Passport-size Photo', description: 'Recent photo, plain background', required_default: true },
  { name: 'Bank Passbook / Cancelled Cheque', description: 'Showing account number and IFSC', required_default: true },
  { name: '10th Marksheet', description: '', required_default: false },
  { name: '12th Marksheet', description: '', required_default: false },
  { name: 'Highest Degree / Diploma', description: '', required_default: false },
  { name: 'Previous Experience / Relieving Letter', description: 'If you worked before', required_default: false },
  { name: 'Last 3 Salary Slips', description: 'If you worked before', required_default: false },
  { name: 'Address Proof', description: 'If different from Aadhaar', required_default: false },
];

export const joiningLink = (token) => `${window.location.origin}/join/${token}`;

/** The message HR sends with a link (joiner form or employee document upload). */
export function linkMessage(invite, companyName) {
  if (invite.kind === 'documents') {
    return [
      `Hello ${invite.full_name},`,
      `${companyName || 'HR'} needs a copy of your documents for your employee record. Please upload them here:`,
      joiningLink(invite.token),
      invite.employee?.employee_id ? `Your employee code: ${invite.employee.employee_id}` : '',
    ].filter(Boolean).join('\n');
  }
  return [
    `Hello ${invite.full_name},`,
    `Welcome to ${companyName || 'our company'}! Please fill your joining details and upload your documents here:`,
    joiningLink(invite.token),
    `Your temporary code: ${invite.temp_code}`,
  ].join('\n');
}

/** WhatsApp share link that opens HR's own WhatsApp with the message ready. */
export function whatsappShareUrl(invite, companyName) {
  const digits = String(invite.phone || '').replace(/\D/g, '').slice(-10);
  return `https://wa.me/${digits ? `91${digits}` : ''}?text=${encodeURIComponent(linkMessage(invite, companyName))}`;
}

// ── HR: preset document list ────────────────────────────────────────────────
export async function listDocumentTypes(tenantId) {
  const { data, error } = await supabase.from('joining_document_types')
    .select('*').eq('tenant_id', tenantId).order('sort_order').order('created_at');
  return { data: data || [], error };
}

export async function addDocumentType(tenantId, { name, description = '', required_default = true }, sortOrder = 0) {
  const { error } = await supabase.from('joining_document_types').insert([{
    tenant_id: tenantId, name: name.trim(), description: description.trim(), required_default, sort_order: sortOrder,
  }]);
  return { error };
}

export async function addSuggestedDocumentTypes(tenantId) {
  const rows = SUGGESTED_DOCUMENTS.map((d, i) => ({ tenant_id: tenantId, ...d, sort_order: (i + 1) * 10 }));
  const { error } = await supabase.from('joining_document_types')
    .upsert(rows, { onConflict: 'tenant_id,name', ignoreDuplicates: true });
  return { error };
}

export async function updateDocumentType(id, patch) {
  const { error } = await supabase.from('joining_document_types').update(patch).eq('id', id);
  return { error };
}

export async function deleteDocumentType(id) {
  const { error } = await supabase.from('joining_document_types').delete().eq('id', id);
  return { error };
}

// ── HR: joiner links ────────────────────────────────────────────────────────
const INVITE_COLUMNS = 'id, kind, token, temp_code, full_name, phone, email, department, designation, outlet_id, expected_join_date, required_docs, details, status, hr_note, expires_at, opened_at, submitted_at, joined_at, profile_id, created_at, outlet:outlets(name), employee:profiles!joining_invites_profile_id_fkey(employee_id, join_date), documents:joining_invite_documents(id, doc_type_id, doc_name, file_path, file_name, mime_type, size_bytes, uploaded_at, removed_at, removed_by)';

/** Files the joiner/HR removed stay recorded (20261115_3); these are the live ones. */
export const activeDocuments = (invite) => (invite.documents || []).filter((d) => !d.removed_at);

export async function listInvites(tenantId) {
  const { data, error } = await supabase.from('joining_invites')
    .select(INVITE_COLUMNS).eq('tenant_id', tenantId).order('created_at', { ascending: false });
  return { data: data || [], error };
}

export async function createInvite(tenantId, createdBy, form, docTypes) {
  const expires = new Date(Date.now() + (Number(form.valid_days) || JOINING_LINK_DAYS) * 86400000);
  const requiredDocs = docTypes
    .filter((d) => form.docs[d.id]?.ask)
    .map((d) => docSnapshot(d, form.docs[d.id]?.required));
  const { data, error } = await supabase.from('joining_invites').insert([{
    tenant_id: tenantId,
    created_by: createdBy,
    full_name: form.full_name.trim(),
    phone: form.phone,
    email: form.email,
    department: form.department.trim(),
    designation: form.designation.trim(),
    outlet_id: form.outlet_id || null,
    expected_join_date: form.expected_join_date || null,
    required_docs: requiredDocs,
    expires_at: expires.toISOString(),
  }]).select(INVITE_COLUMNS).single();
  return { data, error };
}

export async function updateInvite(id, patch) {
  const { error } = await supabase.from('joining_invites').update(patch).eq('id', id);
  return { error };
}

/** Sends the form back to the joiner with a note; the link gets fresh days if it ran out. */
export async function requestChanges(invite, note) {
  const minExpiry = new Date(Date.now() + 7 * 86400000);
  const patch = { status: 'Changes Requested', hr_note: note.trim().slice(0, 1000) };
  if (new Date(invite.expires_at) < minExpiry) patch.expires_at = minExpiry.toISOString();
  return updateInvite(invite.id, patch);
}

/** Snapshot of a document for a link: what the joiner sees and must upload. */
export const docSnapshot = (d, required) => ({ id: d.id, name: d.name, description: d.description || '', required: !!required });

/**
 * Changes which documents a link asks for (20261121_6). A submitted form goes
 * back to the joiner in the same update so they can upload the new ones; the
 * DB refuses to drop a document that already has files.
 */
export async function setInviteDocuments(invite, requiredDocs) {
  const patch = { required_docs: requiredDocs };
  if (invite.status === 'Submitted') {
    const before = new Set((invite.required_docs || []).map((d) => d.id));
    const added = requiredDocs.filter((d) => !before.has(d.id)).map((d) => d.name);
    patch.status = 'Changes Requested';
    patch.hr_note = (added.length ? `Please upload: ${added.join(', ')}` : 'HR changed the documents asked for. Please check and submit again.').slice(0, 1000);
  }
  const minExpiry = new Date(Date.now() + 7 * 86400000);
  if (patch.status && new Date(invite.expires_at) < minExpiry) patch.expires_at = minExpiry.toISOString();
  return updateInvite(invite.id, patch);
}

export async function extendInvite(invite, days = JOINING_LINK_DAYS) {
  const base = Math.max(Date.now(), new Date(invite.expires_at).getTime());
  return updateInvite(invite.id, { expires_at: new Date(base + days * 86400000).toISOString() });
}

export async function getDocumentUrl(path, download = false) {
  const { data, error } = await supabase.storage.from(JOINING_BUCKET).createSignedUrl(path, 600, download ? { download: true } : undefined);
  return { url: data?.signedUrl || null, error };
}

/** Deletes files joiners removed (queued by the DB) — runs when HR opens Joining Forms. */
export async function purgeOrphanFiles(tenantId) {
  const { data } = await supabase.from('joining_orphan_files').select('file_path').eq('tenant_id', tenantId).limit(200);
  const paths = (data || []).map((r) => r.file_path);
  if (!paths.length) return;
  const { error } = await supabase.storage.from(JOINING_BUCKET).remove(paths);
  if (!error) await supabase.from('joining_orphan_files').delete().in('file_path', paths);
}

/**
 * Joining records are never deleted (20261115_3): HR "Remove" only hides a
 * file, which stays in storage and can be restored any time.
 */
export async function hrSetDocumentRemoved(doc, removed) {
  const { error } = await supabase.rpc('joining_hr_set_document_removed', { p_doc_id: doc.id, p_removed: removed });
  return { error };
}

/** Every version the joiner submitted (details + file list), newest first. */
export async function listSubmissions(inviteId) {
  const { data, error } = await supabase.from('joining_invite_submissions')
    .select('id, version, details, documents, submitted_at').eq('invite_id', inviteId).order('version', { ascending: false });
  return { data: data || [], error };
}

/** Joining form + document links of one employee, newest first (Edit Employee). */
export async function listInvitesForEmployee(profileId) {
  const { data } = await supabase.from('joining_invites')
    .select('id, kind, temp_code, status, submitted_at').eq('profile_id', profileId).order('created_at', { ascending: false });
  return data || [];
}

/**
 * Employee page "Document link" (20261115_4): a documents-only link for an
 * existing employee, tied to their record. If they already have an open one,
 * that link is returned again (refreshed if it ran out) instead of a new one.
 * Every active document on the company's list is asked for, with its default
 * required/optional setting.
 */
export async function getOrCreateDocumentLink(tenantId, createdBy, employeeId) {
  const findOpen = () => supabase.from('joining_invites').select(INVITE_COLUMNS)
    .eq('profile_id', employeeId).eq('kind', 'documents').in('status', ['Sent', 'Changes Requested'])
    .limit(1).maybeSingle();
  const { data: open, error: findErr } = await findOpen();
  if (findErr) return { error: findErr };
  if (open) {
    if (new Date(open.expires_at) > new Date()) return { data: open, reused: true };
    const { error } = await extendInvite(open);
    if (error) return { error };
    const { data: fresh } = await findOpen();
    return { data: fresh || open, reused: true };
  }

  const { data: types, error: typeErr } = await listDocumentTypes(tenantId);
  if (typeErr) return { error: typeErr };
  const active = types.filter((d) => d.active);
  if (!active.length) return { error: { message: 'No document list yet. Add documents on Joining Forms > Document List first.' } };

  const { data, error } = await supabase.from('joining_invites').insert([{
    tenant_id: tenantId,
    created_by: createdBy,
    kind: 'documents',
    profile_id: employeeId,
    full_name: 'Employee', // the DB copies the real name, phone and outlet from the employee
    required_docs: active.map((d) => ({ id: d.id, name: d.name, description: d.description || '', required: !!d.required_default })),
    expires_at: new Date(Date.now() + JOINING_LINK_DAYS * 86400000).toISOString(),
  }]).select(INVITE_COLUMNS).single();
  if (error?.code === '23505') { // made a moment ago in another tab
    const { data: again } = await findOpen();
    if (again) return { data: again, reused: true };
  }
  return { data, error };
}

/**
 * Add Employee prefill from what the joiner typed (only fields the form has).
 * join_date starts as the EXPECTED joining date; Add Employee asks HR to set
 * the actual one.
 */
export function employeePrefillFromInvite(invite) {
  const d = invite.details || {};
  const [first, ...rest] = invite.full_name.split(/\s+/);
  return {
    joining_invite_id: invite.id,
    first_name: d.first_name || first || '',
    middle_name: d.middle_name || '',
    last_name: d.last_name || (d.first_name ? '' : rest.join(' ')),
    email: d.personal_email || invite.email || '',
    phone: String(d.phone || invite.phone || '').replace(/\D/g, '').slice(-10),
    department: invite.department || '',
    designation: invite.designation || '',
    ...(invite.outlet_id ? { outlet_id: invite.outlet_id } : {}),
    join_date: invite.expected_join_date || '',
    date_of_birth: d.date_of_birth || '',
    bank_acc: d.bank_acc || '',
    bank_name: d.bank_name || '',
    ifsc_code: (d.ifsc_code || '').toUpperCase(),
    pan: (d.pan || '').toUpperCase(),
    aadhar: String(d.aadhar || '').replace(/\s/g, ''),
    pf_number: d.uan || '',
    esic_number: d.esic_number || '',
  };
}

export async function markInviteJoined(inviteId, profileId) {
  return updateInvite(inviteId, { status: 'Joined', profile_id: profileId });
}

// ── Public page (no login) ──────────────────────────────────────────────────
const rpcError = (error) => (error ? (error.message || 'Something went wrong. Please try again.') : null);

export async function getJoiningForm(token) {
  const { data, error } = await supabase.rpc('joining_form_get', { p_token: token });
  return { data: data || null, error: rpcError(error) };
}

export async function saveJoiningForm(token, details) {
  const { error } = await supabase.rpc('joining_form_save', { p_token: token, p_details: details });
  return { error: rpcError(error) };
}

export async function submitJoiningForm(token, details) {
  const { error } = await supabase.rpc('joining_form_submit', { p_token: token, p_details: details });
  return { error: rpcError(error) };
}

/** Phone photos are often 3–8 MB; shrink images to ≤1600 px JPEG before upload. */
async function shrinkImage(file) {
  if (!file.type.startsWith('image/') || file.size < 700 * 1024) return file;
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.82));
    if (!blob || blob.size >= file.size) return file;
    return new File([blob], file.name.replace(/\.[^.]+$/, '') + '.jpg', { type: 'image/jpeg' });
  } catch {
    return file;
  }
}

const EXT = { 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };

export async function uploadJoiningDocument(token, docTypeId, original) {
  const file = await shrinkImage(original);
  const ext = EXT[file.type];
  if (!ext) return { error: 'Please upload a PDF or a photo (JPG/PNG).' };
  if (file.size > JOINING_MAX_BYTES) return { error: 'File must be 5 MB or smaller.' };
  const path = `${token}/${crypto.randomUUID()}.${ext}`;
  const { error: upErr } = await supabase.storage.from(JOINING_BUCKET).upload(path, file, { contentType: file.type, upsert: false });
  if (upErr) return { error: 'Upload failed. Please try again.' };
  const { data, error } = await supabase.rpc('joining_form_add_document', {
    p_token: token, p_doc_type_id: docTypeId, p_path: path, p_file_name: original.name,
  });
  if (error) return { error: rpcError(error) };
  if (data?.error) return { error: data.error }; // refused; the DB queued the file for cleanup
  return { data, error: null };
}

export async function removeJoiningDocument(token, docId) {
  // The joiner can't delete from storage (no read access to the bucket); the
  // DB queues the file and HR's page removes it (purgeOrphanFiles).
  const { error } = await supabase.rpc('joining_form_remove_document', { p_token: token, p_doc_id: docId });
  return { error: rpcError(error) };
}
