import { FileText, Loader2, Paperclip, SendHorizontal, X } from 'lucide-react';
import { useRef, useState } from 'react';
import { useDismiss } from '@/crew/lib/use-dismiss';
import { useDraft } from '@/crew/lib/use-draft';
import { useColleagues } from '@/crew/lib/work';
import { Avatar, cx } from '../ui';
/**
 * Message box with @mentions: type "@" and a name, pick a person, keep typing. Enter sends; Shift+Enter is a new
 * line. Only people whose "@Name" is still in the text when sent are mentioned.
 *
 * Messages (20261105_2): with `uploader` (file → attachment) it takes files and photos — the clip button,
 * pasting a screenshot or dropping files; up to 5 a message. `onTyping` is called while typing (throttled
 * by the caller). onSend(body, mentions, attachments).
 */
export function Composer({ onSend, placeholder, autoFocus, compact, disabled, draftKey, uploader, onTyping }) {
    // Unsent text survives closing the task, switching channels or reloading (cleared once sent).
    const [draft, setDraft, discardDraft] = useDraft(draftKey ? `composer:${draftKey}` : null, { text: '', picked: [] });
    const { text, picked } = draft;
    const setText = (v) => setDraft((d) => ({ ...d, text: v }));
    const setPicked = (f) => setDraft((d) => ({ ...d, picked: f(d.picked) }));
    const [query, setQuery] = useState(null);
    const [active, setActive] = useState(0);
    const [sending, setSending] = useState(false);
    const [files, setFiles] = useState([]);   // { key, name, status: 'uploading'|'ready'|'error', att, error }
    const [dragging, setDragging] = useState(false);
    const ref = useRef(null);
    const picker = useRef(null);
    function addFiles(list) {
        if (!uploader) return;
        const room = 5 - files.filter((f) => f.status !== 'error').length;
        const take = [...list].slice(0, Math.max(0, room));
        for (const file of take) {
            const key = crypto.randomUUID();
            setFiles((f) => [...f, { key, name: file.name, status: 'uploading' }]);
            uploader(file)
                .then((att) => setFiles((f) => f.map((x) => (x.key === key ? { ...x, status: 'ready', att, name: att.name } : x))))
                .catch((e) => setFiles((f) => f.map((x) => (x.key === key ? { ...x, status: 'error', error: e?.message || 'Upload failed' } : x))));
        }
    }
    const ready = files.filter((f) => f.status === 'ready').map((f) => f.att);
    const uploading = files.some((f) => f.status === 'uploading');
    const people = useColleagues(query ?? '');
    const suggestions = query === null ? [] : (people.data ?? []).slice(0, 6);
    const box = useDismiss(suggestions.length > 0, () => setQuery(null));
    function onChange(v) {
        setText(v);
        if (v.trim()) onTyping?.();
        const caret = ref.current?.selectionStart ?? v.length;
        const m = /(?:^|\s)@([\p{L}.'-]{0,30})$/u.exec(v.slice(0, caret));
        setQuery(m ? m[1] : null);
        setActive(0);
    }
    function choose(p) {
        const el = ref.current;
        const caret = el?.selectionStart ?? text.length;
        const before = text.slice(0, caret).replace(/@([\p{L}.'-]{0,30})$/u, `@${p.fullName} `);
        const next = before + text.slice(caret);
        setText(next);
        setPicked((s) => (s.some((x) => x.id === p.id) ? s : [...s, { id: p.id, name: p.fullName }]));
        setQuery(null);
        requestAnimationFrame(() => {
            el?.focus();
            el?.setSelectionRange(before.length, before.length);
        });
    }
    async function send() {
        const body = text.trim();
        if ((!body && !ready.length) || sending || uploading)
            return;
        const mentions = picked.filter((p) => body.includes(`@${p.name}`)).map((p) => p.id);
        setSending(true);
        try {
            await onSend(body, mentions, ready);
            discardDraft();
            setFiles([]);
        }
        finally {
            setSending(false);
            requestAnimationFrame(() => ref.current?.focus());
        }
    }
    function onKey(e) {
        if (suggestions.length) {
            if (e.key === 'ArrowDown') {
                e.preventDefault();
                setActive((a) => (a + 1) % suggestions.length);
                return;
            }
            if (e.key === 'ArrowUp') {
                e.preventDefault();
                setActive((a) => (a - 1 + suggestions.length) % suggestions.length);
                return;
            }
            if (e.key === 'Enter' || e.key === 'Tab') {
                e.preventDefault();
                choose(suggestions[active]);
                return;
            }
            if (e.key === 'Escape') {
                setQuery(null);
                return;
            }
        }
        if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            void send();
        }
    }
    return (<div ref={box} className="relative">
      {suggestions.length > 0 && (<div className="absolute bottom-full z-30 mb-2 w-72 overflow-hidden rounded-xl border border-border bg-surface p-1 shadow-3">
          <div className="px-2 py-1 text-[11px] font-semibold uppercase tracking-wider text-fg-subtle">Mention</div>
          {suggestions.map((p, i) => (<button key={p.id} type="button" onMouseDown={(e) => { e.preventDefault(); choose(p); }} className={cx('flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm', i === active ? 'bg-brand-surface text-brand-text' : 'text-fg hover:bg-bg-subtle')}>
              <Avatar name={p.fullName} size="sm"/>
              <span className="truncate">{p.fullName}</span>
              {p.designation?.name && <span className="ml-auto truncate text-xs text-fg-subtle">{p.designation.name}</span>}
            </button>))}
        </div>)}
      <div onDragOver={uploader ? (e) => { e.preventDefault(); setDragging(true); } : undefined} onDragLeave={() => setDragging(false)} onDrop={uploader ? (e) => { e.preventDefault(); setDragging(false); addFiles(e.dataTransfer.files); } : undefined} className={cx('rounded-2xl border bg-surface p-2 shadow-1 focus-within:border-brand focus-within:ring-2 focus-within:ring-focus-ring/30', dragging ? 'border-brand ring-2 ring-focus-ring/30' : 'border-border')}>
        {files.length > 0 && (<div className="flex flex-wrap gap-1.5 px-1 pb-2">
            {files.map((f) => (<span key={f.key} title={f.error} className={cx('flex max-w-56 items-center gap-1.5 rounded-lg border px-2 py-1 text-xs', f.status === 'error' ? 'border-danger-border bg-danger-surface text-danger-text' : 'border-border bg-bg-subtle text-fg')}>
                {f.status === 'uploading' ? <Loader2 className="size-3.5 animate-spin"/> : <FileText className="size-3.5"/>}
                <span className="truncate">{f.status === 'error' ? f.error : f.name}</span>
                <button type="button" onClick={() => setFiles((x) => x.filter((y) => y.key !== f.key))} aria-label={`Remove ${f.name}`}><X className="size-3.5"/></button>
              </span>))}
          </div>)}
        <div className="flex items-end gap-2">
        {uploader && (<>
            <input ref={picker} type="file" multiple hidden accept="image/jpeg,image/png,image/webp,image/gif,application/pdf,text/plain,text/csv,.doc,.docx,.xls,.xlsx,.ppt,.pptx" onChange={(e) => { addFiles(e.target.files); e.target.value = ''; }}/>
            <button type="button" onClick={() => picker.current?.click()} disabled={disabled} className="rounded-xl p-2 text-fg-muted transition hover:bg-bg-subtle hover:text-fg" aria-label="Attach files or photos" title="Attach files or photos (5 MB each)"><Paperclip className="size-4"/></button>
          </>)}
        <textarea ref={ref} value={text} onChange={(e) => onChange(e.target.value)} onKeyDown={onKey} onPaste={uploader ? (e) => { if (e.clipboardData.files.length) { e.preventDefault(); addFiles(e.clipboardData.files); } } : undefined} rows={compact ? 1 : 2} maxLength={8000} autoFocus={autoFocus} disabled={disabled} placeholder={placeholder ?? 'Write a message — @ to mention someone'} className="max-h-48 min-h-9 flex-1 resize-none bg-transparent px-2 py-1.5 text-sm text-fg outline-none placeholder:text-fg-subtle"/>
        <button type="button" onClick={() => void send()} disabled={(!text.trim() && !ready.length) || uploading || sending || disabled} className="rounded-xl bg-brand p-2 text-on-brand transition hover:bg-brand-hover disabled:opacity-40" aria-label="Send">
          <SendHorizontal className="size-4"/>
        </button>
        </div>
      </div>
    </div>);
}
/** Message text with @mentions and links highlighted. */
export function RichText({ body, mentioned }) {
    const names = mentioned.map((m) => m.name).filter(Boolean).sort((a, b) => b.length - a.length);
    const escaped = names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const re = new RegExp(`(https?://[^\\s]+${escaped.length ? `|@(?:${escaped.join('|')})` : ''})`, 'g');
    const parts = body.split(re);
    return (<span className="whitespace-pre-wrap break-words">
      {parts.map((p, i) => p.startsWith('http') ? <a key={i} href={p} target="_blank" rel="noreferrer noopener" className="text-brand-text underline underline-offset-2">{p}</a>
            : p.startsWith('@') && names.includes(p.slice(1)) ? <span key={i} className="rounded bg-brand-surface px-1 font-medium text-brand-text">{p}</span>
                : <span key={i}>{p}</span>)}
    </span>);
}
