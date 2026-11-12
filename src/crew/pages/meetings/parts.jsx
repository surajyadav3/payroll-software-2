import { useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, ChevronRight, CircleDashed, ClipboardCopy, FileText, ListChecks, Loader2, Mic, MicOff, NotebookPen, RefreshCw, Sparkles } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Avatar, Badge, Button, Card, cx, Drawer, Field, Select, useToast } from '@/crew/components/ui';
import { api, ApiError } from '@/crew/lib/api';
import { useCrewFeatures } from '@/crew/lib/features';
import { clearLocal, finishMeeting, fmtClock, joinMeeting, linkActionTask, loadLocal, loadTranscript, saveLocal, transcriptText } from '@/crew/lib/meetings';
import { NoteTaker } from '@/crew/lib/noteTaker';

/**
 * The host's note-taking session: transcript segments, the agenda item in progress and the
 * host's own notes. Kept in this browser (survives a reload) until the notes are written.
 * `nameFor(seg)` turns a raw segment into a speaker name (online: who was talking in LiveKit).
 */
export function useHostSession(meeting, { firstToken, nameFor, onSegment } = {}) {
    const local = useMemo(() => loadLocal(meeting.id), [meeting.id]);
    const [segments, setSegments] = useState(local?.segments ?? []);
    const [hostNotes, setHostNotes] = useState(local?.hostNotes ?? meeting.hostNotes ?? '');
    const [agendaIndex, setAgendaIndex] = useState(local?.agendaIndex ?? 0);
    const [startedAt] = useState(() => local?.startedAt ?? (meeting.startedAt ? Date.parse(meeting.startedAt) : Date.now()));
    const [interim, setInterim] = useState('');
    const [status, setStatus] = useState({ state: 'idle' });
    const taker = useRef(null);
    const token = useRef(firstToken ?? null);
    const nameRef = useRef(nameFor);
    const segRef = useRef(onSegment);
    useEffect(() => {
        nameRef.current = nameFor;
        segRef.current = onSegment;
    });

    useEffect(() => {
        const t = setTimeout(() => saveLocal(meeting.id, { segments, hostNotes, agendaIndex, startedAt }), 600);
        return () => clearTimeout(t);
    }, [meeting.id, segments, hostNotes, agendaIndex, startedAt]);

    const start = useCallback(async () => {
        if (taker.current) return taker.current;
        const t = new NoteTaker({
            getToken: async (refresh) => {
                if (!refresh && token.current) {
                    const tok = token.current;
                    token.current = null;
                    return tok;
                }
                const r = await joinMeeting(meeting.id, true);
                if (!r.stt) throw new Error(r.sttReason || 'The note taker is not available.');
                return r.stt.token;
            },
            onInterim: setInterim,
            onStatus: (state, message) => setStatus({ state, message }),
            onSegment: (raw) => {
                const seg = { id: `${raw.at}-${raw.dz}`, at: raw.at, dz: raw.dz, text: raw.text, speaker: nameRef.current?.(raw) || `Speaker ${raw.dz + 1}` };
                setSegments((s) => [...s, seg]);
                segRef.current?.(seg);
            },
        });
        taker.current = t;
        await t.start();
        return t;
    }, [meeting.id]);

    useEffect(() => () => taker.current?.stop(), []);

    return {
        segments, setSegments, interim, hostNotes, setHostNotes, agendaIndex, setAgendaIndex, startedAt, status,
        start,
        taker,
        pause: () => taker.current?.pause(),
        resume: () => taker.current?.resume(),
        stop: () => {
            taker.current?.stop();
            taker.current = null;
        },
    };
}

const STATUS_TEXT = {
    idle: 'Note taker off', connecting: 'Starting the note taker…', listening: 'AI note taker is listening',
    reconnecting: 'Reconnecting the note taker…', paused: 'Note taker paused', error: 'Note taker problem',
};

export function NoteTakerStatus({ status, onPause, onResume }) {
    const on = status.state === 'listening';
    return (<div className={cx('flex items-center gap-2 rounded-xl px-3 py-2 text-xs', on ? 'bg-success-surface text-success-text' : status.state === 'error' ? 'bg-danger-surface text-danger-text' : 'bg-bg-subtle text-fg-muted')}>
      {on ? <span className="relative flex size-2"><span className="absolute inline-flex size-full animate-ping rounded-full bg-success-solid opacity-60"/><span className="relative inline-flex size-2 rounded-full bg-success-solid"/></span>
            : status.state === 'paused' ? <MicOff className="size-3.5"/> : <Loader2 className={cx('size-3.5', status.state !== 'error' && status.state !== 'idle' && 'animate-spin')}/>}
      <span className="flex-1 truncate" title={status.message}>{status.state === 'error' && status.message ? status.message : STATUS_TEXT[status.state]}</span>
      {on && onPause && <button onClick={onPause} className="font-medium underline">Pause</button>}
      {status.state === 'paused' && onResume && <button onClick={onResume} className="font-medium underline">Resume</button>}
    </div>);
}

/** Agenda · Live notes · My notes — beside the call (online) or as the page (in person). */
export function SidePanel({ meeting, isHost, segments, interim, agendaIndex, setAgendaIndex, hostNotes, setHostNotes, startedAt, status, onPause, onResume, className }) {
    const [tab, setTab] = useState('notes');
    const list = useRef(null);
    const stick = useRef(true);
    useEffect(() => {
        if (list.current && stick.current) list.current.scrollTop = list.current.scrollHeight;
    }, [segments.length, interim, tab]);
    const tabs = [['agenda', 'Agenda', ListChecks], ['notes', 'Live notes', Sparkles], ...(isHost ? [['mine', 'My notes', NotebookPen]] : [])];
    return (<div className={cx('flex min-h-0 flex-col bg-surface', className)}>
      <div className="flex gap-1 border-b border-border px-2 pt-2">
        {tabs.map(([id, label, I]) => (<button key={id} onClick={() => setTab(id)} className={cx('flex items-center gap-1.5 rounded-t-lg px-3 py-2 text-sm font-medium', tab === id ? 'bg-bg-subtle text-fg' : 'text-fg-muted hover:text-fg')}><I className="size-4"/>{label}</button>))}
      </div>
      {status && <div className="px-3 pt-3"><NoteTakerStatus status={status} onPause={onPause} onResume={onResume}/></div>}
      {tab === 'agenda' && (<ol className="min-h-0 flex-1 space-y-1 overflow-y-auto p-3 scroll-quiet">
          {meeting.agenda.map((a, i) => (<li key={i}>
              <button disabled={!isHost} onClick={() => setAgendaIndex?.(i)} className={cx('flex w-full items-start gap-2 rounded-xl border p-3 text-left transition', i === agendaIndex ? 'border-brand bg-brand-surface' : 'border-transparent hover:bg-bg-subtle', !isHost && 'cursor-default')}>
                {i < agendaIndex ? <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success-text"/> : i === agendaIndex ? <ChevronRight className="mt-0.5 size-4 shrink-0 text-brand-text"/> : <CircleDashed className="mt-0.5 size-4 shrink-0 text-fg-subtle"/>}
                <span className="min-w-0 flex-1">
                  <span className="flex items-baseline justify-between gap-2"><span className="text-sm font-medium text-fg">{a.title}</span><span className="shrink-0 text-xs text-fg-subtle">{a.minutes} min</span></span>
                  {a.guide && <span className="mt-0.5 block text-xs text-fg-muted">{a.guide}</span>}
                </span>
              </button>
            </li>))}
          {isHost && agendaIndex < meeting.agenda.length - 1 && <li className="pt-2"><Button size="sm" variant="secondary" className="w-full" onClick={() => setAgendaIndex(agendaIndex + 1)}>Next item: {meeting.agenda[agendaIndex + 1].title}</Button></li>}
        </ol>)}
      {tab === 'notes' && (<div ref={list} onScroll={(e) => { const el = e.currentTarget; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60; }} className="min-h-0 flex-1 space-y-2.5 overflow-y-auto p-3 scroll-quiet">
          {segments.length === 0 && !interim ? (<div className="px-4 py-10 text-center text-sm text-fg-muted">
              <Mic className="mx-auto mb-2 size-6 text-fg-subtle"/>
              What is said appears here as it is spoken. The AI writes the final notes when the host ends the meeting.
            </div>) : segments.map((s, i) => {
            const same = i > 0 && segments[i - 1].speaker === s.speaker && s.at - segments[i - 1].at < 60_000;
            return (<div key={s.id} className={cx('text-sm', same ? '-mt-1.5' : '')}>
                {!same && <div className="flex items-baseline gap-2"><span className="font-semibold text-fg">{s.speaker}</span><span className="text-[11px] text-fg-subtle">{fmtClock(s.at - startedAt)}</span></div>}
                <p className="leading-relaxed text-fg">{s.text}</p>
              </div>);
        })}
          {interim && <p className="text-sm italic text-fg-subtle">{interim}</p>}
        </div>)}
      {tab === 'mine' && (<div className="flex min-h-0 flex-1 flex-col p-3">
          <textarea value={hostNotes} onChange={(e) => setHostNotes(e.target.value)} maxLength={20000} placeholder="Jot down anything — names, numbers, decisions. The AI uses your notes to make the final notes more accurate." className="min-h-0 flex-1 resize-none rounded-xl border border-border bg-surface p-3 text-sm text-fg outline-none focus:border-brand"/>
          <p className="mt-1 text-right text-[11px] text-fg-subtle">Only you see these. Saved on this device.</p>
        </div>)}
    </div>);
}

/**
 * Host ends the meeting: in person — tick who was in the room; any "Speaker N" can be given
 * a name; then the transcript goes to the AI and the notes go to everyone who attended.
 */
export function FinishDrawer({ open, onClose, meeting, session, onFinished }) {
    const toast = useToast();
    const qc = useQueryClient();
    const [busy, setBusy] = useState(false);
    const others = meeting.participants.filter((p) => !p.isHost);
    const [attended, setAttended] = useState(() => new Set(others.map((p) => p.employeeId)));
    const labels = useMemo(() => [...new Set(session.segments.map((s) => s.speaker).filter((n) => /^Speaker \d+$/.test(n)))], [session.segments]);
    const [names, setNames] = useState({});
    const people = meeting.mode === 'in_person' ? meeting.participants.filter((p) => p.isHost || attended.has(p.employeeId)) : meeting.participants.filter((p) => p.isHost || p.joinedAt);

    async function finish() {
        setBusy(true);
        try {
            const segs = session.segments.map((s) => ({ ...s, speaker: names[s.speaker] || s.speaker }));
            const r = await finishMeeting({
                meeting_id: meeting.id,
                transcript: transcriptText(segs, session.startedAt),
                host_notes: session.hostNotes,
                attended: meeting.mode === 'in_person' ? [...attended] : [],
            });
            session.stop();
            clearLocal(meeting.id);
            if (r?.status === 'failed') toast('warning', r.error || 'The meeting ended without AI notes.');
            else toast('success', 'Meeting ended. The AI is writing the notes — everyone who attended will get them.');
            void qc.invalidateQueries({ queryKey: ['meetings'] });
            onFinished?.();
        }
        catch (e) {
            toast('danger', e instanceof ApiError ? e.message : 'Could not end the meeting.');
        }
        finally {
            setBusy(false);
        }
    }

    return (<Drawer open={open} onClose={onClose} title="End meeting and write notes" subtitle={`${session.segments.length} transcript lines · ${session.hostNotes.trim() ? 'with your notes' : 'no notes of your own'}`} footer={<><Button variant="secondary" onClick={onClose}>Keep meeting going</Button><Button loading={busy} onClick={() => void finish()} icon={<Sparkles className="size-4"/>}>End and write notes</Button></>}>
      <div className="space-y-6">
        {meeting.mode === 'in_person' ? (<Field label="Who was in the room?" hint="The notes are sent only to the people ticked here (and you).">
            <div className="space-y-1">
              {others.map((p) => (<label key={p.employeeId} className="flex items-center gap-3 rounded-lg px-2 py-1.5 hover:bg-bg-subtle">
                  <input type="checkbox" className="size-4 accent-[var(--color-brand)]" checked={attended.has(p.employeeId)} onChange={(e) => setAttended((s) => { const n = new Set(s); if (e.target.checked) n.add(p.employeeId); else n.delete(p.employeeId); return n; })}/>
                  <Avatar name={p.name} size="sm"/><span className="text-sm text-fg">{p.name}</span>
                </label>))}
            </div>
          </Field>) : (<Field label="Notes go to" hint="Only the people who joined the call receive the notes.">
            <div className="flex flex-wrap gap-1.5">{people.map((p) => <Badge key={p.employeeId} tone="brand">{p.name}</Badge>)}</div>
          </Field>)}
        {labels.length > 0 && (<Field label="Who is who?" hint="Give the voices the AI could not tell apart a name (optional).">
            <div className="space-y-2">
              {labels.map((l) => (<div key={l} className="flex items-center gap-3">
                  <span className="w-24 shrink-0 text-sm text-fg-muted">{l}</span>
                  <Select value={names[l] ?? ''} onChange={(e) => setNames((n) => ({ ...n, [l]: e.target.value }))} className="flex-1">
                    <option value="">Keep "{l}"</option>
                    {people.map((p) => <option key={p.employeeId} value={p.name}>{p.name}</option>)}
                  </Select>
                </div>))}
            </div>
          </Field>)}
        {session.segments.length === 0 && <p className="rounded-xl bg-warning-surface p-3 text-sm text-warning-text">Nothing was transcribed. You can still end the meeting; the AI writes notes only from what was said{session.hostNotes.trim() ? ' and your own notes' : ''}.</p>}
      </div>
    </Drawer>);
}

/** The AI notes of an ended meeting. */
export function NotesView({ meeting, onRetried }) {
    const toast = useToast();
    const qc = useQueryClient();
    const features = useCrewFeatures();
    const [transcript, setTranscript] = useState(null);
    const [loadingT, setLoadingT] = useState(false);
    const [busy, setBusy] = useState(null);
    const n = meeting.notes;

    async function showTranscript() {
        setLoadingT(true);
        try {
            setTranscript((await loadTranscript(meeting.id)) || '');
        }
        catch (e) {
            toast('danger', e instanceof ApiError ? e.message : 'Could not load the transcript.');
        }
        finally {
            setLoadingT(false);
        }
    }
    async function retry() {
        setBusy('retry');
        try {
            await finishMeeting({ meeting_id: meeting.id, retry: true });
            void qc.invalidateQueries({ queryKey: ['meetings', 'one', meeting.id] });
            onRetried?.();
        }
        catch (e) {
            toast('danger', e instanceof ApiError ? e.message : 'Could not try again.');
        }
        finally {
            setBusy(null);
        }
    }
    async function makeTask(a, i) {
        setBusy(`task-${i}`);
        try {
            const t = await api('/work/tasks', { method: 'POST', body: {
                title: a.title.slice(0, 250),
                description: `From meeting: ${meeting.title}`,
                ...(a.assignee_id ? { assigneeEmployeeId: a.assignee_id } : {}),
                priority: String(a.priority || 'Medium').toLowerCase(),
                dueDate: a.due_date || null,
            } });
            await linkActionTask(meeting.id, i, t.id);
            void qc.invalidateQueries({ queryKey: ['meetings', 'one', meeting.id] });
            toast('success', `${t.key ?? 'Task'} created.`);
        }
        catch (e) {
            toast('danger', e instanceof ApiError ? e.message : 'Could not create the task.');
        }
        finally {
            setBusy(null);
        }
    }
    function copy() {
        const lines = [meeting.title, '', n.summary, ''];
        if (n.decisions.length) lines.push('Key decisions', ...n.decisions.map((d) => `- ${d}`), '');
        for (const a of n.agenda) {
            lines.push(a.title + (a.covered ? '' : ' (not discussed)'), ...a.points.map((p) => `- ${p}`), ...a.decisions.map((d) => `- Decision: ${d}`), '');
        }
        for (const o of n.other_topics) lines.push(o.title, ...o.points.map((p) => `- ${p}`), '');
        if (n.action_items.length) lines.push('Action items', ...n.action_items.map((a) => `- ${a.title}${a.owner_name ? ` — ${a.owner_name}` : ''}${a.due_date ? ` (by ${a.due_date})` : ''}`), '');
        if (n.open_questions.length) lines.push('Open questions', ...n.open_questions.map((q) => `- ${q}`));
        void navigator.clipboard.writeText(lines.join('\n')).then(() => toast('success', 'Notes copied.'));
    }

    if (meeting.notesStatus === 'pending') {
        return (<Card className="flex flex-col items-center px-6 py-14 text-center">
        <span className="mb-3 rounded-2xl bg-brand-surface p-3 text-brand-text"><Sparkles className="size-6 animate-pulse"/></span>
        <p className="font-medium text-fg">The AI is writing the notes…</p>
        <p className="mt-1 max-w-sm text-sm text-fg-muted">This usually takes under a minute. Everyone who attended gets them in CrewCore, on the app and by e-mail.</p>
      </Card>);
    }
    if (meeting.notesStatus === 'failed') {
        return (<Card className="p-6">
        <p className="font-medium text-fg">No AI notes for this meeting</p>
        <p className="mt-1 text-sm text-fg-muted">{meeting.notesError || 'The notes could not be written.'}</p>
        {meeting.isHost && meeting.hasTranscript && <Button className="mt-4" variant="secondary" loading={busy === 'retry'} onClick={() => void retry()} icon={<RefreshCw className="size-4"/>}>Try again</Button>}
      </Card>);
    }
    if (!n) {
        return (<Card className="p-6 text-sm text-fg-muted">{meeting.status === 'cancelled' ? 'This meeting was cancelled.' : 'The notes are shared with the people who attended the meeting.'}</Card>);
    }
    return (<div className="space-y-4">
      <Card className="p-5">
        <div className="mb-2 flex items-center justify-between gap-2">
          <h2 className="flex items-center gap-2 font-semibold text-fg"><Sparkles className="size-4 text-brand-text"/>Summary</h2>
          <Button size="sm" variant="ghost" onClick={copy} icon={<ClipboardCopy className="size-4"/>}>Copy notes</Button>
        </div>
        <p className="text-sm leading-relaxed text-fg">{n.summary}</p>
        {n.decisions.length > 0 && (<div className="mt-4 rounded-xl bg-success-surface p-3">
            <div className="mb-1 text-xs font-semibold uppercase tracking-wider text-success-text">Key decisions</div>
            <ul className="list-disc space-y-0.5 pl-5 text-sm text-fg">{n.decisions.map((d, i) => <li key={i}>{d}</li>)}</ul>
          </div>)}
      </Card>

      {n.action_items.length > 0 && (<Card className="p-5">
          <h2 className="mb-3 font-semibold text-fg">Action items</h2>
          <div className="divide-y divide-border">
            {n.action_items.map((a, i) => (<div key={i} className="flex flex-wrap items-center gap-3 py-2.5">
                <span className="min-w-0 flex-1 text-sm text-fg">{a.title}</span>
                {a.owner_name && <span className="flex items-center gap-1.5 text-xs text-fg-muted"><Avatar name={a.owner_name} size="sm"/>{a.owner_name}</span>}
                {a.due_date && <Badge tone="warning">by {a.due_date}</Badge>}
                <Badge tone={a.priority === 'Urgent' || a.priority === 'High' ? 'danger' : 'neutral'}>{a.priority}</Badge>
                {a.task_id ? <Badge tone="success">Task created</Badge> : meeting.isHost && features.tasks && <Button size="sm" variant="secondary" loading={busy === `task-${i}`} onClick={() => void makeTask(a, i)}>Make a task</Button>}
              </div>))}
          </div>
        </Card>)}

      <Card className="p-5">
        <h2 className="mb-3 font-semibold text-fg">Notes by agenda</h2>
        <div className="space-y-5">
          {n.agenda.map((a, i) => (<section key={i}>
              <h3 className="flex items-center gap-2 text-sm font-semibold text-fg">{a.covered ? <CheckCircle2 className="size-4 text-success-text"/> : <CircleDashed className="size-4 text-fg-subtle"/>}{a.title}{!a.covered && <span className="font-normal text-fg-subtle">— not discussed</span>}</h3>
              {a.points.length > 0 && <ul className="mt-1.5 list-disc space-y-1 pl-10 text-sm text-fg">{a.points.map((p, j) => <li key={j}>{p}</li>)}</ul>}
              {a.decisions.length > 0 && <ul className="mt-1.5 space-y-1 pl-6 text-sm">{a.decisions.map((d, j) => <li key={j} className="flex gap-2"><span className="shrink-0 rounded bg-success-surface px-1.5 text-[11px] font-semibold text-success-text">Decision</span><span className="text-fg">{d}</span></li>)}</ul>}
            </section>))}
          {n.other_topics.map((o, i) => (<section key={`o${i}`}>
              <h3 className="text-sm font-semibold text-fg">{o.title} <span className="font-normal text-fg-subtle">— outside the agenda</span></h3>
              <ul className="mt-1.5 list-disc space-y-1 pl-10 text-sm text-fg">{o.points.map((p, j) => <li key={j}>{p}</li>)}</ul>
            </section>))}
        </div>
      </Card>

      {n.open_questions.length > 0 && (<Card className="p-5">
          <h2 className="mb-2 font-semibold text-fg">Open questions</h2>
          <ul className="list-disc space-y-1 pl-5 text-sm text-fg">{n.open_questions.map((q, i) => <li key={i}>{q}</li>)}</ul>
        </Card>)}

      {meeting.hasTranscript && (<Card className="p-5">
          <div className="flex items-center justify-between">
            <h2 className="flex items-center gap-2 font-semibold text-fg"><FileText className="size-4"/>Transcript</h2>
            {transcript === null && <Button size="sm" variant="ghost" loading={loadingT} onClick={() => void showTranscript()}>Show</Button>}
          </div>
          {transcript !== null && <pre className="mt-3 max-h-[28rem] overflow-y-auto whitespace-pre-wrap rounded-xl bg-bg-subtle p-3 font-sans text-sm leading-relaxed text-fg scroll-quiet">{transcript || 'The transcript is no longer kept (90 days).'}</pre>}
          <p className="mt-2 text-xs text-fg-subtle">Kept for 90 days for the people who attended. AI notes can contain mistakes — check important details here.</p>
        </Card>)}
    </div>);
}
