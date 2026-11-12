import { useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, CalendarClock, MapPin, Mic, Pencil, PhoneOff, RefreshCw, Users, Video, XCircle } from 'lucide-react';
import { lazy, Suspense, useEffect, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { PeoplePicker } from '@/crew/components/work/PeoplePicker';
import { Avatar, Badge, Button, Card, cx, Drawer, ErrorState, Field, Input, Skeleton, TextField, useToast } from '@/crew/components/ui';
import { ApiError } from '@/crew/lib/api';
import { cancelMeeting, fmtWhen, joinMeeting, loadLocal, updateMeeting, useMeeting } from '@/crew/lib/meetings';
import { FinishDrawer, NotesView, SidePanel, useHostSession } from './parts';

const LiveRoom = lazy(() => import('./LiveRoom'));

export function MeetingStatusBadge({ m }) {
    if (m.status === 'live') return <Badge tone="danger" dot>Live</Badge>;
    if (m.status === 'scheduled') return <Badge tone="info">Scheduled</Badge>;
    if (m.status === 'cancelled') return <Badge tone="neutral">Cancelled</Badge>;
    if (m.notesStatus === 'pending') return <Badge tone="brand">Writing notes…</Badge>;
    return <Badge tone={m.hasNotes ? 'success' : 'neutral'}>{m.hasNotes ? 'Notes ready' : 'Ended'}</Badge>;
}

/** One meeting: lobby → the meeting (online call or in-person note taking) → the AI notes. */
export function MeetingPage() {
    const { id } = useParams();
    const navigate = useNavigate();
    const [params, setParams] = useSearchParams();
    const qc = useQueryClient();
    const toast = useToast();
    const q = useMeeting(id);
    const m = q.data;
    const [join, setJoin] = useState(null);       // meeting-join answer while in the meeting
    const [joining, setJoining] = useState(false);
    const [editing, setEditing] = useState(false);
    const refresh = () => void qc.invalidateQueries({ queryKey: ['meetings'] });

    async function enter(notes = false) {
        setJoining(true);
        try {
            const r = await joinMeeting(id, false, notes);
            setJoin(r);
            refresh();
        }
        catch (e) {
            toast('danger', e instanceof ApiError ? e.message : 'Could not join the meeting.');
            if (e instanceof ApiError && e.code === 'not_started') void q.refetch();
        }
        finally {
            setJoining(false);
        }
    }

    // "Start now" from the new-meeting form lands here with ?start=1; a call from Messages with ?join=1
    // (anyone in the conversation; ?notes=1 when its host asked for AI notes).
    useEffect(() => {
        const auto = (params.get('start') === '1' && m?.isHost) || (params.get('join') === '1' && m?.status === 'live');
        if (auto && m.status !== 'ended' && !join && !joining) {
            const notes = params.get('notes') === '1';
            setParams({}, { replace: true });
            void enter(notes);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [m?.id, m?.isHost]);

    if (q.isLoading) return <Skeleton className="h-96"/>;
    if (q.error) return <ErrorState error={q.error} retry={() => void q.refetch()}/>;
    if (!m) return null;

    // In the meeting: the call fills the screen; in person, the host's note-taking room.
    if (join) {
        const done = () => {
            setJoin(null);
            refresh();
        };
        if (join.mode === 'online') {
            return (<div className="fixed inset-0 z-[150] bg-ink-950">
          <Suspense fallback={<div className="flex h-full items-center justify-center text-white/70">Opening the meeting…</div>}>
            <LiveRoom meeting={m} join={join} onLeft={() => { done(); if (join.isCall && join.channelId) navigate(`/work/chat?c=${join.channelId}`); }} onEnded={() => { done(); toast('success', join.isCall ? 'The call has ended.' : 'The meeting has ended. Notes go to everyone who joined.'); if (join.isCall && join.channelId) navigate(`/work/chat?c=${join.channelId}`); }}/>
          </Suspense>
        </div>);
        }
        return <InPersonRoom meeting={m} join={join} onDone={done}/>;
    }

    const canJoin = m.status === 'live' && m.mode === 'online';
    const hostCanStart = m.isHost && (m.status === 'scheduled' || m.status === 'live');
    const unsaved = m.isHost && m.status === 'live' && loadLocal(m.id)?.segments?.length > 0;

    return (<div className="mx-auto max-w-4xl space-y-4">
      <button onClick={() => navigate('/meeting-room')} className="flex items-center gap-1 text-sm text-fg-muted hover:text-fg"><ArrowLeft className="size-4"/>All meetings</button>
      <Card className="p-5">
        <div className="flex flex-wrap items-start gap-4">
          <span className={cx('rounded-2xl p-3', m.mode === 'online' ? 'bg-brand-surface text-brand-text' : 'bg-aqua-100 text-aqua-700')}>{m.mode === 'online' ? <Video className="size-6"/> : <Users className="size-6"/>}</span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2"><h1 className="text-xl font-semibold text-fg">{m.title}</h1><MeetingStatusBadge m={m}/></div>
            <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-sm text-fg-muted">
              <span className="flex items-center gap-1.5"><CalendarClock className="size-4"/>{fmtWhen(m.startedAt ?? m.scheduledAt)} · {m.durationMin} min</span>
              <span>{m.templateName}</span>
              <span>{m.mode === 'online' ? 'Online' : 'In person'}</span>
              {m.location && <span className="flex items-center gap-1.5"><MapPin className="size-4"/>{m.location}</span>}
              <span>Host: {m.host.name}</span>
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            {m.canEdit && <Button variant="secondary" size="sm" icon={<Pencil className="size-4"/>} onClick={() => setEditing(true)}>Edit</Button>}
            {hostCanStart && <Button loading={joining} onClick={() => void enter()} icon={m.mode === 'online' ? <Video className="size-4"/> : <Mic className="size-4"/>}>{m.status === 'live' ? (m.mode === 'online' ? 'Rejoin' : 'Continue notes') : (m.mode === 'online' ? 'Start meeting' : 'Start taking notes')}</Button>}
            {!m.isHost && canJoin && <Button loading={joining} onClick={() => void enter()} icon={<Video className="size-4"/>}>Join meeting</Button>}
          </div>
        </div>
        {unsaved && <p className="mt-4 rounded-xl bg-warning-surface p-3 text-sm text-warning-text">This meeting is still running and its live notes are saved on this device. Continue it, then end it to send the notes.</p>}
        {!m.isHost && m.status === 'scheduled' && m.mode === 'online' && (<div className="mt-4 flex items-center justify-between gap-3 rounded-xl bg-bg-subtle p-3 text-sm text-fg-muted">
            You can join once {m.host.name} starts the meeting — you'll get a notification.
            <Button size="sm" variant="ghost" icon={<RefreshCw className="size-4"/>} onClick={() => void q.refetch()}>Check</Button>
          </div>)}
        {!m.isHost && m.mode === 'in_person' && m.status !== 'ended' && m.status !== 'cancelled' && (<p className="mt-4 rounded-xl bg-bg-subtle p-3 text-sm text-fg-muted">This meeting happens in person{m.location ? ` at ${m.location}` : ''}. The host's device takes the notes; you'll receive them if you attended.</p>)}
      </Card>

      {(m.status === 'ended' || m.status === 'cancelled') ? <NotesView meeting={m}/> : (<div className="grid gap-4 md:grid-cols-[1fr_18rem]">
          <Card className="p-5">
            <h2 className="mb-3 font-semibold text-fg">Agenda <span className="font-normal text-fg-subtle">· {m.templateName}</span></h2>
            <ol className="space-y-3">
              {m.agenda.map((a, i) => (<li key={i} className="flex gap-3">
                  <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-bg-subtle text-xs font-semibold text-fg-muted">{i + 1}</span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-baseline justify-between gap-2"><span className="text-sm font-medium text-fg">{a.title}</span><span className="text-xs text-fg-subtle">{a.minutes} min</span></div>
                    {a.guide && <p className="text-xs text-fg-muted">{a.guide}</p>}
                  </div>
                </li>))}
            </ol>
          </Card>
          <Card className="p-5">
            <h2 className="mb-3 font-semibold text-fg">People <span className="font-normal text-fg-subtle">· {m.participants.length}</span></h2>
            <ul className="space-y-2">
              {m.participants.map((p) => (<li key={p.employeeId} className="flex items-center gap-2 text-sm">
                  <Avatar name={p.name} size="sm"/>
                  <span className="min-w-0 flex-1 truncate text-fg">{p.name}</span>
                  {p.isHost ? <Badge tone="brand">Host</Badge> : p.joinedAt ? <Badge tone="success">Joined</Badge> : null}
                </li>))}
            </ul>
          </Card>
        </div>)}
      <EditMeeting meeting={m} open={editing} onClose={() => setEditing(false)} onCancelled={() => navigate('/meeting-room')}/>
    </div>);
}

/** In person: the host's device listens to the room; the agenda, live notes and own notes on screen. */
function InPersonRoom({ meeting, join, onDone }) {
    const toast = useToast();
    const session = useHostSession(meeting, { firstToken: join.stt?.token });
    const [finishing, setFinishing] = useState(false);
    const [mic, setMic] = useState(null);
    const [clock, setClock] = useState(Date.now());

    useEffect(() => {
        let stream = null;
        let cancelled = false;
        (async () => {
            if (!join.stt) {
                toast('warning', join.sttReason || 'The AI note taker is not available.');
                return;
            }
            try {
                stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
                if (cancelled) return stream.getTracks().forEach((t) => t.stop());
                setMic(stream);
                const t = await session.start();
                t.addTrack('room', stream.getAudioTracks()[0]);
            }
            catch {
                toast('danger', 'Allow the microphone so the note taker can listen to the room.');
            }
        })();
        const tick = setInterval(() => setClock(Date.now()), 1000);
        return () => {
            cancelled = true;
            clearInterval(tick);
            stream?.getTracks().forEach((t) => t.stop());
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const elapsed = Math.floor((clock - session.startedAt) / 60000);
    return (<div className="mx-auto flex h-[calc(100dvh-var(--header-h)-4rem)] max-w-5xl flex-col gap-3">
      <Card className="flex flex-wrap items-center gap-3 p-4">
        <span className="rounded-2xl bg-aqua-100 p-2.5 text-aqua-700"><Mic className="size-5"/></span>
        <div className="min-w-0 flex-1">
          <div className="font-semibold text-fg">{meeting.title}</div>
          <div className="text-xs text-fg-muted">In person{meeting.location ? ` · ${meeting.location}` : ''} · {elapsed} min · keep this device near the people talking</div>
        </div>
        <Button variant="secondary" onClick={() => { session.stop(); mic?.getTracks().forEach((t) => t.stop()); onDone(); }}>Leave for now</Button>
        <Button variant="danger" icon={<PhoneOff className="size-4"/>} onClick={() => setFinishing(true)}>End meeting</Button>
      </Card>
      <Card className="min-h-0 flex-1 overflow-hidden">
        <SidePanel className="h-full" meeting={meeting} isHost segments={session.segments} interim={session.interim} agendaIndex={session.agendaIndex} setAgendaIndex={session.setAgendaIndex} hostNotes={session.hostNotes} setHostNotes={session.setHostNotes} startedAt={session.startedAt} status={session.status} onPause={session.pause} onResume={session.resume}/>
      </Card>
      <FinishDrawer open={finishing} onClose={() => setFinishing(false)} meeting={meeting} session={session} onFinished={() => { setFinishing(false); mic?.getTracks().forEach((t) => t.stop()); onDone(); }}/>
    </div>);
}

/** Host/HR before the meeting starts: time, title, place, people; or cancel it. */
function EditMeeting({ meeting, open, onClose, onCancelled }) {
    const qc = useQueryClient();
    const toast = useToast();
    const toLocal = (iso) => {
        const d = new Date(iso);
        return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    };
    const [f, setF] = useState(() => ({ title: meeting.title, when: toLocal(meeting.scheduledAt), durationMin: meeting.durationMin, location: meeting.location ?? '' }));
    const [add, setAdd] = useState([]);
    const [remove, setRemove] = useState(new Set());
    const [busy, setBusy] = useState(null);
    async function save(e) {
        e.preventDefault();
        setBusy('save');
        try {
            const body = { title: f.title, durationMin: Number(f.durationMin), location: f.location, addIds: add.map((p) => p.id), removeIds: [...remove] };
            if (toLocal(meeting.scheduledAt) !== f.when) body.scheduledAt = new Date(f.when).toISOString();
            await updateMeeting(meeting.id, body);
            void qc.invalidateQueries({ queryKey: ['meetings'] });
            setAdd([]);
            setRemove(new Set());
            toast('success', 'Meeting updated.');
            onClose();
        }
        catch (err) {
            toast('danger', err instanceof ApiError ? err.message : 'Could not save.');
        }
        finally {
            setBusy(null);
        }
    }
    async function cancel() {
        setBusy('cancel');
        try {
            await cancelMeeting(meeting.id);
            void qc.invalidateQueries({ queryKey: ['meetings'] });
            toast('success', 'Meeting cancelled. Everyone invited was told.');
            onCancelled();
        }
        catch (err) {
            toast('danger', err instanceof ApiError ? err.message : 'Could not cancel.');
        }
        finally {
            setBusy(null);
        }
    }
    return (<Drawer open={open} onClose={onClose} title="Edit meeting" footer={<><Button variant="ghost" className="mr-auto text-danger-text" loading={busy === 'cancel'} onClick={() => void cancel()} icon={<XCircle className="size-4"/>}>Cancel meeting</Button><Button variant="secondary" onClick={onClose}>Close</Button><Button type="submit" form="edit-meeting" loading={busy === 'save'}>Save</Button></>}>
      <form id="edit-meeting" onSubmit={save} className="space-y-4">
        <TextField label="Title" value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} maxLength={200} required/>
        <div className="grid grid-cols-2 gap-4">
          <Field label="When"><Input type="datetime-local" value={f.when} onChange={(e) => setF({ ...f, when: e.target.value })} required/></Field>
          <TextField label="Minutes" type="number" min={5} max={480} value={f.durationMin} onChange={(e) => setF({ ...f, durationMin: e.target.value })}/>
        </div>
        {meeting.mode === 'in_person' && <TextField label="Where" value={f.location} onChange={(e) => setF({ ...f, location: e.target.value })} maxLength={200}/>}
        <Field label="People">
          <ul className="mb-2 space-y-1">
            {meeting.participants.filter((p) => !p.isHost).map((p) => (<li key={p.employeeId} className={cx('flex items-center gap-2 text-sm', remove.has(p.employeeId) && 'line-through opacity-50')}>
                <Avatar name={p.name} size="sm"/><span className="flex-1">{p.name}</span>
                <button type="button" className="text-xs text-fg-muted underline" onClick={() => setRemove((s) => { const n = new Set(s); if (n.has(p.employeeId)) n.delete(p.employeeId); else n.add(p.employeeId); return n; })}>{remove.has(p.employeeId) ? 'Keep' : 'Remove'}</button>
              </li>))}
          </ul>
          <PeoplePicker value={add} onChange={setAdd} exclude={meeting.participants.map((p) => p.employeeId)} placeholder="Invite more people…"/>
        </Field>
      </form>
    </Drawer>);
}
