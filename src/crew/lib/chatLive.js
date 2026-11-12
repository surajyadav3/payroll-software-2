import { useCallback, useEffect, useRef, useState } from 'react';
import { supabase } from '@/lib/supabase';
import { useAuth } from './auth';

/**
 * Messages: "typing…", "seen" and "online" (migration 20261105_2). None of it is written to the
 * database — it travels on private Realtime topics whose policies (realtime.messages) let only
 * people who can see the conversation (or work in the company) listen and send:
 *   chat-room:<channel>      broadcast  { type: 'typing' | 'read', employeeId, name, at }
 *   chat-presence:<tenant>   presence   who has Messages open right now
 * Request-lean: a room topic is open only while that conversation is on screen; typing is sent
 * at most every 3 s; presence only while the Messages page is open.
 */

/** Who has Messages open right now (Set of employee ids). */
export function useOnline(enabled = true) {
    const { me } = useAuth();
    const tenant = me?.tenant.id;
    const myId = me?.employee?.id;
    const [online, setOnline] = useState(() => new Set());
    useEffect(() => {
        if (!enabled || !tenant || !myId) return undefined;
        const ch = supabase.channel(`chat-presence:${tenant}`, { config: { private: true, presence: { key: myId } } });
        ch.on('presence', { event: 'sync' }, () => setOnline(new Set(Object.keys(ch.presenceState()))))
            .subscribe((status) => {
            if (status === 'SUBSCRIBED') void ch.track({ at: Date.now() });
        });
        return () => {
            void supabase.removeChannel(ch);
        };
    }, [enabled, tenant, myId]);
    return online;
}

/** One conversation's live signals: who is typing, and read receipts as they happen. */
export function useRoomSignals(channelId) {
    const { me } = useAuth();
    const myId = me?.employee?.id;
    const myName = me?.user.displayName ?? '';
    const [typing, setTyping] = useState({});   // employeeId -> { name, until }
    const [reads, setReads] = useState({});     // employeeId -> ISO
    const chRef = useRef(null);
    const lastTyping = useRef(0);

    useEffect(() => {
        if (!channelId || !myId) return undefined;
        setTyping({});
        setReads({});
        const ch = supabase.channel(`chat-room:${channelId}`, { config: { private: true, broadcast: { self: false } } });
        ch.on('broadcast', { event: 'signal' }, ({ payload }) => {
            if (!payload || payload.employeeId === myId) return;
            if (payload.type === 'typing') setTyping((t) => ({ ...t, [payload.employeeId]: { name: payload.name, until: Date.now() + 4000 } }));
            if (payload.type === 'read') setReads((r) => ({ ...r, [payload.employeeId]: payload.at }));
            if (payload.type === 'sent') setTyping((t) => {
                const n = { ...t };
                delete n[payload.employeeId];
                return n;
            });
        }).subscribe();
        chRef.current = ch;
        const sweep = setInterval(() => setTyping((t) => {
            const now = Date.now();
            const live = Object.fromEntries(Object.entries(t).filter(([, v]) => v.until > now));
            return Object.keys(live).length === Object.keys(t).length ? t : live;
        }), 1500);
        return () => {
            clearInterval(sweep);
            chRef.current = null;
            void supabase.removeChannel(ch);
        };
    }, [channelId, myId]);

    const signal = useCallback((type) => {
        const ch = chRef.current;
        if (!ch) return;
        if (type === 'typing') {
            if (Date.now() - lastTyping.current < 3000) return;
            lastTyping.current = Date.now();
        }
        void ch.send({ type: 'broadcast', event: 'signal', payload: { type, employeeId: myId, name: myName, at: new Date().toISOString() } });
    }, [myId, myName]);

    const typingNames = Object.values(typing).filter((v) => v.until > Date.now()).map((v) => v.name);
    return { typingNames, reads, signal };
}

// ── files ──────────────────────────────────────────────────────────────────
export const MAX_FILE = 5 * 1024 * 1024;
export const ACCEPT = 'image/jpeg,image/png,image/webp,image/gif,application/pdf,text/plain,text/csv,.doc,.docx,.xls,.xlsx,.ppt,.pptx';

/** Photos are shrunk in the browser (longest side 1600 px, JPEG) before upload — size-lean. */
async function shrink(file) {
    if (!/^image\/(jpeg|png|webp)$/.test(file.type)) return { blob: file, type: file.type, name: file.name };
    const bmp = await createImageBitmap(file).catch(() => null);
    if (!bmp) return { blob: file, type: file.type, name: file.name };
    const scale = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
    if (scale === 1 && file.size < 700_000) return { blob: file, type: file.type, name: file.name, w: bmp.width, h: bmp.height };
    const w = Math.round(bmp.width * scale);
    const h = Math.round(bmp.height * scale);
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(bmp, 0, 0, w, h);
    const blob = await new Promise((res) => canvas.toBlob(res, 'image/jpeg', 0.82));
    return { blob: blob ?? file, type: blob ? 'image/jpeg' : file.type, name: blob ? file.name.replace(/\.(png|webp|jpe?g)$/i, '') + '.jpg' : file.name, w, h };
}

const MIME_BY_EXT = { doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', csv: 'text/csv', txt: 'text/plain', pdf: 'application/pdf' };

/** Upload one file into the conversation's folder → the attachment to send with the message. */
export async function uploadChatFile(tenantId, channelId, file) {
    if (file.size > 20 * 1024 * 1024) throw new Error(`${file.name} is larger than 5 MB.`);
    const s = await shrink(file);
    if (s.blob.size > MAX_FILE) throw new Error(`${file.name} is larger than 5 MB.`);
    const type = s.type || MIME_BY_EXT[file.name.split('.').pop()?.toLowerCase()] || 'application/octet-stream';
    const safe = s.name.normalize('NFKD').replace(/[^\w.-]+/g, '_').slice(-80) || 'file';
    const path = `${tenantId}/${channelId}/${crypto.randomUUID()}-${safe}`;
    const { error } = await supabase.storage.from('chat-files').upload(path, s.blob, { contentType: type, upsert: false });
    if (error) throw new Error(/mime|type/i.test(error.message) ? `${file.name}: this kind of file cannot be shared.` : `Could not upload ${file.name}.`);
    return { path, name: s.name, size: s.blob.size, type, w: s.w, h: s.h };
}

export async function removeChatFiles(paths) {
    if (paths.length) await supabase.storage.from('chat-files').remove(paths).catch(() => {});
}

// Signed links for private files, fetched in one batch per screen and reused for 50 minutes.
const urlCache = new Map();
let pending = null;
export function fileUrl(path) {
    const hit = urlCache.get(path);
    if (hit && hit.exp > Date.now()) return Promise.resolve(hit.url);
    if (!pending) {
        pending = { paths: new Set(), promise: null };
        pending.promise = new Promise((resolve) => setTimeout(async () => {
            const batch = [...pending.paths];
            pending = null;
            const { data } = await supabase.storage.from('chat-files').createSignedUrls(batch, 3600);
            for (const d of data ?? []) if (d.signedUrl) urlCache.set(d.path, { url: d.signedUrl, exp: Date.now() + 50 * 60_000 });
            resolve();
        }, 30));
    }
    pending.paths.add(path);
    return pending.promise.then(() => urlCache.get(path)?.url ?? null);
}

export const fmtSize = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
