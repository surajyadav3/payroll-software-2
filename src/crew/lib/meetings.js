import { useQuery } from '@tanstack/react-query';
import { callFunction, rpc } from './api';

/**
 * Meeting Room data (migration 20261105_1). Every rule is in the database functions
 * (meeting_*); the edge functions mint the video/speech tokens (meeting-join) and write the
 * AI notes (meeting-finish). Request-lean: lists load once per visit; nothing polls except a
 * meeting whose notes are being written (every 4 s, for at most a few minutes).
 */

export const HOST_ROLES = new Set(['admin', 'superadmin', 'manager', 'hod', 'management']);

export const useMeetings = (scope) => useQuery({ queryKey: ['meetings', 'list', scope], queryFn: () => rpc('meeting_list', { p_scope: scope }) });
export const useMeetingTemplates = () => useQuery({ queryKey: ['meetings', 'templates'], queryFn: () => rpc('meeting_templates_list'), staleTime: 300_000 });

export function useMeeting(id) {
    return useQuery({
        queryKey: ['meetings', 'one', id],
        queryFn: () => rpc('meeting_get', { p_id: id }),
        enabled: !!id,
        // While the AI writes the notes, check back every few seconds (stops once ready or failed).
        refetchInterval: (q) => (q.state.data?.notesStatus === 'pending' ? 4000 : false),
    });
}

export const createMeeting = (body) => rpc('meeting_create', { p: body });
export const updateMeeting = (id, body) => rpc('meeting_update', { p_id: id, p: body });
export const cancelMeeting = (id) => rpc('meeting_cancel', { p_id: id });
export const loadTranscript = (id) => rpc('meeting_transcript', { p_id: id });
export const linkActionTask = (id, index, taskId) => rpc('meeting_link_task', { p_id: id, p_index: index, p_task: taskId });
export const saveTemplate = (body) => rpc('meeting_template_save', { p: body });
export const archiveTemplate = (id) => rpc('meeting_template_archive', { p_id: id });

/** { mode, title, isHost, livekit: {url, token}|null, stt: {token, expiresIn}|null, sttReason? } */
/** `notes`: a quick call from Messages is transcribed only when its host asks for AI notes. */
export const joinMeeting = (id, sttOnly = false, notes = false) => callFunction('meeting-join', { meeting_id: id, stt_only: sttOnly, notes });
export const finishMeeting = (body) => callFunction('meeting-finish', body);

export const fmtWhen = (iso) => new Date(iso).toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
export const fmtClock = (ms) => {
    const s = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(s / 3600);
    const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
    const ss = String(s % 60).padStart(2, '0');
    return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
};

/** Transcript segments → the text stored and sent to the AI: "[mm:ss] Name: text". */
export function transcriptText(segments, startedAt) {
    return segments.map((s) => `[${fmtClock(s.at - startedAt)}] ${s.speaker}: ${s.text}`).join('\n');
}

/** The host's in-progress meeting survives a reload or a crash (this browser only). */
const KEY = (id) => `crewcore:meeting:${id}`;
export function loadLocal(id) {
    try {
        const raw = localStorage.getItem(KEY(id));
        return raw ? JSON.parse(raw) : null;
    }
    catch {
        return null;
    }
}
export function saveLocal(id, state) {
    try {
        localStorage.setItem(KEY(id), JSON.stringify(state));
    }
    catch {
        // storage full or blocked: the meeting still works, only reload-recovery is lost
    }
}
export function clearLocal(id) {
    try {
        localStorage.removeItem(KEY(id));
    }
    catch {
        // ignore
    }
}
