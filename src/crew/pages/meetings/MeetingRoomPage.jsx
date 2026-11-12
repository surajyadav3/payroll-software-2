import { useQueryClient } from '@tanstack/react-query';
import { ArrowDown, ArrowUp, CalendarClock, Copy, LayoutTemplate, Plus, Sparkles, Trash2, Users, Video } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Navigate, useNavigate, useSearchParams } from 'react-router-dom';
import { PeoplePicker } from '@/crew/components/work/PeoplePicker';
import { Badge, Button, Card, cx, Drawer, EmptyState, ErrorState, Field, Input, PageHeader, Skeleton, Tabs, TextField, useToast } from '@/crew/components/ui';
import { ApiError } from '@/crew/lib/api';
import { useAuth } from '@/crew/lib/auth';
import { archiveTemplate, createMeeting, fmtWhen, HOST_ROLES, saveTemplate, useMeetings, useMeetingTemplates } from '@/crew/lib/meetings';
import { MeetingStatusBadge } from './MeetingPage';

/** Meeting Room: upcoming and past meetings, a new meeting on a fixed agenda, and (HR) templates. */
export function MeetingRoomPage() {
    const { me } = useAuth();
    const [params, setParams] = useSearchParams();
    const hr = me?.role === 'admin' || me?.role === 'superadmin';
    const canHost = HOST_ROLES.has(me?.role);
    const tab = params.get('tab') ?? 'upcoming';
    const [creating, setCreating] = useState(false);
    // Notifications link here with ?id=<meeting>.
    const deep = params.get('id');
    if (deep) return <Navigate to={`/meeting-room/${deep}`} replace/>;
    const tabs = [
        { id: 'upcoming', label: 'Upcoming' },
        { id: 'past', label: 'Past' },
        ...(hr ? [{ id: 'company', label: 'All company' }] : []),
        { id: 'templates', label: 'Agenda templates' },
    ];
    return (<div>
      <PageHeader eyebrow="Work" title="Meeting Room" subtitle="Online or in-person meetings on a fixed agenda — the AI note taker writes the notes and sends them to everyone who attended." actions={canHost && <Button icon={<Plus className="size-4"/>} onClick={() => setCreating(true)}>New meeting</Button>}/>
      <div className="mb-5"><Tabs tabs={tabs} value={tab} onChange={(t) => setParams(t === 'upcoming' ? {} : { tab: t })}/></div>
      {tab === 'templates' ? <TemplatesTab hr={hr}/> : <MeetingList scope={tab} canHost={canHost} onNew={() => setCreating(true)}/>}
      {canHost && <NewMeeting open={creating} onClose={() => setCreating(false)}/>}
    </div>);
}

function MeetingList({ scope, canHost, onNew }) {
    const q = useMeetings(scope);
    const navigate = useNavigate();
    if (q.isLoading) return <div className="space-y-3">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-20"/>)}</div>;
    if (q.error) return <ErrorState error={q.error} retry={() => void q.refetch()}/>;
    const rows = q.data ?? [];
    if (!rows.length) {
        return (<Card><EmptyState icon={<CalendarClock className="size-6"/>} title={scope === 'upcoming' ? 'No upcoming meetings' : 'No past meetings yet'} body={scope === 'upcoming' ? (canHost ? 'Set up a meeting with your team on one of the agenda templates.' : 'Meetings you are invited to appear here.') : 'Ended meetings and their AI notes appear here.'} action={scope === 'upcoming' && canHost && <Button icon={<Plus className="size-4"/>} onClick={onNew}>New meeting</Button>}/></Card>);
    }
    return (<div className="space-y-2">
      {rows.map((m) => (<button key={m.id} onClick={() => navigate(`/meeting-room/${m.id}`)} className="w-full text-left">
          <Card className={cx('flex flex-wrap items-center gap-4 p-4 transition hover:border-brand', m.status === 'live' && 'border-danger-border')}>
            <span className={cx('rounded-xl p-2.5', m.mode === 'online' ? 'bg-brand-surface text-brand-text' : 'bg-aqua-100 text-aqua-700')}>{m.mode === 'online' ? <Video className="size-5"/> : <Users className="size-5"/>}</span>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2"><span className="truncate font-medium text-fg">{m.title}</span><MeetingStatusBadge m={m}/></div>
              <div className="mt-0.5 text-sm text-fg-muted">{fmtWhen(m.startedAt ?? m.scheduledAt)} · {m.templateName} · {m.mode === 'online' ? 'Online' : `In person${m.location ? ` · ${m.location}` : ''}`}</div>
            </div>
            <div className="text-right text-xs text-fg-muted"><div>Host: {m.isHost ? 'you' : m.host.name}</div><div>{m.participantCount} people</div></div>
            {m.status === 'live' && m.mode === 'online' && <Badge tone="danger">Join now</Badge>}
          </Card>
        </button>))}
    </div>);
}

const toLocalInput = (d) => new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);

function NewMeeting({ open, onClose }) {
    const templates = useMeetingTemplates();
    const navigate = useNavigate();
    const qc = useQueryClient();
    const toast = useToast();
    const list = templates.data ?? [];
    const [f, setF] = useState({ templateId: '', title: '', mode: 'online', now: true, when: '', durationMin: '', location: '' });
    const [people, setPeople] = useState([]);
    const [busy, setBusy] = useState(false);
    useEffect(() => {
        if (open) setF((x) => ({ ...x, when: x.when || toLocalInput(new Date(Date.now() + 3600_000)) }));
    }, [open]);
    const tpl = list.find((t) => t.id === f.templateId) ?? null;

    async function submit(e) {
        e.preventDefault();
        if (!tpl) return toast('danger', 'Pick an agenda template.');
        setBusy(true);
        try {
            const id = await createMeeting({
                templateId: tpl.id,
                title: f.title.trim() || tpl.name,
                mode: f.mode,
                scheduledAt: f.now ? null : new Date(f.when).toISOString(),
                durationMin: Number(f.durationMin) || tpl.defaultMinutes,
                location: f.mode === 'in_person' ? f.location : null,
                participantIds: people.map((p) => p.id),
            });
            void qc.invalidateQueries({ queryKey: ['meetings'] });
            toast('success', f.now ? 'Meeting created — starting it now.' : 'Meeting scheduled. Everyone invited was notified.');
            setF({ templateId: '', title: '', mode: 'online', now: true, when: '', durationMin: '', location: '' });
            setPeople([]);
            onClose();
            navigate(`/meeting-room/${id}${f.now ? '?start=1' : ''}`);
        }
        catch (err) {
            toast('danger', err instanceof ApiError ? err.message : 'Could not create the meeting.');
        }
        finally {
            setBusy(false);
        }
    }

    return (<Drawer open={open} onClose={onClose} width="max-w-2xl" title="New meeting" subtitle="Pick a fixed agenda, choose online or in person, and invite your team." footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button type="submit" form="new-meeting" loading={busy} disabled={!tpl || !people.length}>{f.now ? 'Create and start' : 'Schedule'}</Button></>}>
      <form id="new-meeting" onSubmit={submit} className="space-y-5">
        <Field label="Agenda template">
          {templates.isLoading ? <Skeleton className="h-24"/> : (<div className="grid gap-2 sm:grid-cols-2">
              {list.map((t) => (<button type="button" key={t.id} onClick={() => setF({ ...f, templateId: t.id, durationMin: String(t.defaultMinutes) })} className={cx('rounded-xl border p-3 text-left transition', f.templateId === t.id ? 'border-brand bg-brand-surface' : 'border-border hover:border-border-strong')}>
                  <div className="flex items-center justify-between gap-2"><span className="text-sm font-medium text-fg">{t.name}</span><span className="text-xs text-fg-subtle">{t.defaultMinutes} min</span></div>
                  <p className="mt-0.5 line-clamp-2 text-xs text-fg-muted">{t.purpose || `${t.agenda.length} agenda items`}</p>
                  {!t.builtIn && <span className="mt-1 inline-block text-[11px] font-medium text-brand-text">Company template</span>}
                </button>))}
            </div>)}
        </Field>
        {tpl && (<div className="rounded-xl bg-bg-subtle p-3">
            <div className="mb-1.5 text-xs font-semibold uppercase tracking-wider text-fg-subtle">Fixed agenda</div>
            <ol className="list-decimal space-y-0.5 pl-5 text-sm text-fg">{tpl.agenda.map((a, i) => <li key={i}>{a.title} <span className="text-fg-subtle">· {a.minutes} min</span></li>)}</ol>
          </div>)}
        <TextField label="Title" value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} placeholder={tpl?.name ?? 'e.g. Weekly Team Sync — Sales'} maxLength={200}/>
        <Field label="Where">
          <div className="grid grid-cols-2 gap-2">
            {[['online', 'Online video', Video, 'Everyone joins from CrewCore'], ['in_person', 'In person', Users, 'Your device takes notes in the room']].map(([k, l, I, d]) => (<button type="button" key={k} onClick={() => setF({ ...f, mode: k })} className={cx('rounded-xl border p-3 text-left', f.mode === k ? 'border-brand bg-brand-surface' : 'border-border')}>
                <span className="flex items-center gap-1.5 text-sm font-medium text-fg"><I className="size-4"/>{l}</span>
                <span className="text-xs text-fg-muted">{d}</span>
              </button>))}
          </div>
        </Field>
        {f.mode === 'in_person' && <TextField label="Room / place" value={f.location} onChange={(e) => setF({ ...f, location: e.target.value })} placeholder="e.g. Conference room, Delhi outlet" maxLength={200}/>}
        <Field label="When">
          <div className="flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-2 text-sm text-fg"><input type="radio" checked={f.now} onChange={() => setF({ ...f, now: true })}/>Start now</label>
            <label className="flex items-center gap-2 text-sm text-fg"><input type="radio" checked={!f.now} onChange={() => setF({ ...f, now: false })}/>Schedule for</label>
            {!f.now && <Input type="datetime-local" value={f.when} onChange={(e) => setF({ ...f, when: e.target.value })} className="w-56" required/>}
            <Input type="number" min={5} max={480} value={f.durationMin} onChange={(e) => setF({ ...f, durationMin: e.target.value })} className="w-24" aria-label="Minutes"/><span className="text-sm text-fg-muted">min</span>
          </div>
        </Field>
        <Field label="Invite" hint="Managers can invite their team (and HR); HR can invite anyone.">
          <PeoplePicker value={people} onChange={setPeople} max={100} placeholder="Add team members…"/>
        </Field>
        <p className="flex items-start gap-2 rounded-xl bg-brand-surface p-3 text-xs text-brand-text"><Sparkles className="mt-0.5 size-4 shrink-0"/>The AI note taker listens during the meeting and writes notes under each agenda item, with decisions and action items. Only the people who join get them.</p>
      </form>
    </Drawer>);
}

function TemplatesTab({ hr }) {
    const q = useMeetingTemplates();
    const qc = useQueryClient();
    const toast = useToast();
    const [edit, setEdit] = useState(null);
    async function archive(t) {
        try {
            await archiveTemplate(t.id);
            void qc.invalidateQueries({ queryKey: ['meetings', 'templates'] });
            toast('success', 'Template removed.');
        }
        catch (e) {
            toast('danger', e instanceof ApiError ? e.message : 'Could not remove it.');
        }
    }
    if (q.isLoading) return <Skeleton className="h-64"/>;
    if (q.error) return <ErrorState error={q.error}/>;
    return (<div>
      {hr && <div className="mb-4 flex justify-end"><Button icon={<Plus className="size-4"/>} onClick={() => setEdit({ name: '', purpose: '', defaultMinutes: 30, agenda: [{ title: '', minutes: 5, guide: '' }] })}>New template</Button></div>}
      <div className="grid gap-3 md:grid-cols-2">
        {(q.data ?? []).map((t) => (<Card key={t.id} className="flex flex-col p-4">
            <div className="flex items-start gap-2">
              <LayoutTemplate className="mt-0.5 size-4 text-brand-text"/>
              <div className="min-w-0 flex-1"><div className="font-medium text-fg">{t.name}</div><p className="text-xs text-fg-muted">{t.purpose}</p></div>
              <Badge tone={t.builtIn ? 'neutral' : 'brand'}>{t.builtIn ? 'Built-in' : 'Company'}</Badge>
            </div>
            <ol className="mt-3 flex-1 list-decimal space-y-0.5 pl-9 text-sm text-fg">{t.agenda.map((a, i) => <li key={i}>{a.title} <span className="text-fg-subtle">· {a.minutes} min</span></li>)}</ol>
            {hr && (<div className="mt-3 flex gap-2 border-t border-border pt-3">
                {t.canEdit && <Button size="sm" variant="secondary" onClick={() => setEdit(t)}>Edit</Button>}
                <Button size="sm" variant="ghost" icon={<Copy className="size-4"/>} onClick={() => setEdit({ ...t, id: undefined, name: `${t.name} (copy)` })}>Copy</Button>
                {t.canEdit && <Button size="sm" variant="ghost" className="ml-auto text-danger-text" icon={<Trash2 className="size-4"/>} onClick={() => void archive(t)}>Remove</Button>}
              </div>)}
          </Card>))}
      </div>
      <TemplateEditor value={edit} onClose={() => setEdit(null)}/>
    </div>);
}

function TemplateEditor({ value, onClose }) {
    const qc = useQueryClient();
    const toast = useToast();
    const [f, setF] = useState(null);
    const [busy, setBusy] = useState(false);
    const [was, setWas] = useState(null);
    if (value !== was) {
        setWas(value);
        setF(value ? { ...value, agenda: value.agenda.map((a) => ({ ...a })) } : null);
    }
    const setItem = (i, patch) => setF((x) => ({ ...x, agenda: x.agenda.map((a, j) => (j === i ? { ...a, ...patch } : a)) }));
    const move = (i, d) => setF((x) => {
        const a = [...x.agenda];
        [a[i], a[i + d]] = [a[i + d], a[i]];
        return { ...x, agenda: a };
    });
    async function save(e) {
        e.preventDefault();
        setBusy(true);
        try {
            await saveTemplate({ id: f.id, name: f.name, purpose: f.purpose, defaultMinutes: Number(f.defaultMinutes) || 30, agenda: f.agenda });
            void qc.invalidateQueries({ queryKey: ['meetings', 'templates'] });
            toast('success', 'Template saved.');
            onClose();
        }
        catch (err) {
            toast('danger', err instanceof ApiError ? err.message : 'Could not save the template.');
        }
        finally {
            setBusy(false);
        }
    }
    return (<Drawer open={!!f} onClose={onClose} width="max-w-2xl" title={f?.id ? 'Edit template' : 'New agenda template'} subtitle="Every meeting on this template follows this agenda; the AI files its notes under each item." footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button type="submit" form="tpl-form" loading={busy}>Save template</Button></>}>
      {f && (<form id="tpl-form" onSubmit={save} className="space-y-4">
          <TextField label="Name" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} maxLength={80} required/>
          <TextField label="Purpose" value={f.purpose} onChange={(e) => setF({ ...f, purpose: e.target.value })} maxLength={300}/>
          <TextField label="Usual length (minutes)" type="number" min={5} max={480} value={f.defaultMinutes} onChange={(e) => setF({ ...f, defaultMinutes: e.target.value })}/>
          <Field label="Agenda items" hint="Up to 15. 'What to capture' tells the AI what matters in that part.">
            <div className="space-y-2">
              {f.agenda.map((a, i) => (<div key={i} className="rounded-xl border border-border p-3">
                  <div className="flex items-center gap-2">
                    <span className="w-5 text-sm font-semibold text-fg-subtle">{i + 1}.</span>
                    <Input value={a.title} onChange={(e) => setItem(i, { title: e.target.value })} placeholder="Agenda item" maxLength={120} className="flex-1"/>
                    <Input type="number" min={1} max={120} value={a.minutes} onChange={(e) => setItem(i, { minutes: e.target.value })} className="w-20" aria-label="Minutes"/>
                    <button type="button" disabled={i === 0} onClick={() => move(i, -1)} className="rounded p-1 text-fg-muted hover:bg-bg-subtle disabled:opacity-30" aria-label="Move up"><ArrowUp className="size-4"/></button>
                    <button type="button" disabled={i === f.agenda.length - 1} onClick={() => move(i, 1)} className="rounded p-1 text-fg-muted hover:bg-bg-subtle disabled:opacity-30" aria-label="Move down"><ArrowDown className="size-4"/></button>
                    <button type="button" disabled={f.agenda.length === 1} onClick={() => setF({ ...f, agenda: f.agenda.filter((_, j) => j !== i) })} className="rounded p-1 text-fg-muted hover:bg-bg-subtle disabled:opacity-30" aria-label="Remove"><Trash2 className="size-4"/></button>
                  </div>
                  <Input value={a.guide} onChange={(e) => setItem(i, { guide: e.target.value })} placeholder="What to capture (optional)" maxLength={300} className="mt-2"/>
                </div>))}
              {f.agenda.length < 15 && <Button type="button" size="sm" variant="secondary" icon={<Plus className="size-4"/>} onClick={() => setF({ ...f, agenda: [...f.agenda, { title: '', minutes: 5, guide: '' }] })}>Add item</Button>}
            </div>
          </Field>
        </form>)}
    </Drawer>);
}
