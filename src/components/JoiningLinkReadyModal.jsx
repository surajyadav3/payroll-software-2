import Modal from '@/components/Modal';
import { showToast } from '@/components/Toast';
import { fmt } from '@/lib/helpers';
import { joiningLink, linkMessage, whatsappShareUrl } from '@/services/joiningService';

// The link HR just made (a new joiner's form, or an existing employee's
// document upload link) with Copy / WhatsApp / Email to send it.
export default function JoiningLinkReadyModal({ invite, company, onClose, reused = false }) {
  const isDocs = invite?.kind === 'documents';

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(joiningLink(invite.token));
      showToast('Link copied', 'success');
    } catch {
      window.prompt('Copy this link', joiningLink(invite.token));
    }
  };

  return (
    <Modal show={!!invite} onClose={onClose} title={isDocs ? 'Document upload link' : 'Joiner link ready'} width="480px"
      footer={<button className="btn btn-primary" onClick={onClose}>Done</button>}
    >
      {invite && (
        <>
          <div style={{ fontSize: 14, marginBottom: 8 }}>
            <b>{invite.full_name}</b>
            {isDocs
              ? <> · employee code <span className="badge badge-info">{invite.employee?.employee_id || '—'}</span> <span className="badge badge-secondary">{invite.temp_code}</span></>
              : <> · temporary code <span className="badge badge-info">{invite.temp_code}</span></>}
          </div>
          {reused && (
            <p style={{ fontSize: 12, color: 'var(--text-muted)', margin: '0 0 8px' }}>
              This employee already has an open document link, so it is shown again. Files they uploaded on it are kept.
            </p>
          )}
          <input className="form-input" readOnly value={joiningLink(invite.token)} onFocus={(e) => e.target.select()} style={{ fontSize: 12 }} />
          <div style={{ display: 'flex', gap: 8, marginTop: 12, flexWrap: 'wrap' }}>
            <button className="btn btn-outline" onClick={copy}><i className="fas fa-link" /> Copy link</button>
            <a className="btn btn-outline" href={whatsappShareUrl(invite, company)} target="_blank" rel="noopener noreferrer">
              <i className="fab fa-whatsapp" style={{ color: '#25D366' }} /> WhatsApp
            </a>
            {invite.email && (
              <a className="btn btn-outline" href={`mailto:${invite.email}?subject=${encodeURIComponent(`${isDocs ? 'Documents' : 'Joining form'} - ${company}`)}&body=${encodeURIComponent(linkMessage(invite, company))}`}>
                <i className="fas fa-envelope" /> Email
              </a>
            )}
          </div>
          <p style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 0 }}>
            Anyone with this link can upload {isDocs ? 'documents for this employee' : "this joiner's form"}, so send it only to them.
            It stays open till {fmt.date(invite.expires_at)}. {isDocs ? 'Uploads show on Joining Forms > Employee Documents.' : ''}
          </p>
        </>
      )}
    </Modal>
  );
}
