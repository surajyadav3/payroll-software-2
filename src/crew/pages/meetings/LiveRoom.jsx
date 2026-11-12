import { Mic, MicOff, MonitorUp, PanelRightClose, PanelRightOpen, PhoneOff, Square, Video, VideoOff } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ConnectionState, DisconnectReason, Room, RoomEvent, Track } from 'livekit-client';
import { Avatar, Button, cx, useToast } from '@/crew/components/ui';
import { SpeakerTimeline } from '@/crew/lib/noteTaker';
import { FinishDrawer, SidePanel, useHostSession } from './parts';
import { api, ApiError } from '@/crew/lib/api';

/**
 * The online meeting (LiveKit). Everyone sees and hears each other; the host's browser also
 * runs the AI note taker on everyone's audio and shares the live notes with the room over
 * LiveKit's data channel (nothing goes through Supabase while the meeting runs).
 *
 * join = meeting-join's answer: { livekit: {url, token}, stt, sttReason, isHost }.
 */
const TOPIC = 'cc-notes';
const enc = new TextEncoder();
const dec = new TextDecoder();

export default function LiveRoom({ meeting, join, onLeft, onEnded }) {
    const toast = useToast();
    const isHost = !!join.isHost;
    const roomRef = useRef(null);
    const timeline = useRef(new SpeakerTimeline());
    const [, setTick] = useState(0);
    const rerender = useCallback(() => setTick((t) => t + 1), []);
    const [state, setState] = useState('connecting');
    const [panel, setPanel] = useState(true);
    const [finishing, setFinishing] = useState(false);
    // Participants (not the host) see the host's live notes here.
    const [remoteSegs, setRemoteSegs] = useState([]);
    const [remoteAgenda, setRemoteAgenda] = useState(0);

    const send = useCallback((msg, to) => {
        const room = roomRef.current;
        if (!room || room.state !== ConnectionState.Connected) return;
        void room.localParticipant.publishData(enc.encode(JSON.stringify(msg)), { reliable: true, topic: TOPIC, destinationIdentities: to }).catch(() => {});
    }, []);

    const session = useHostSession(meeting, {
        firstToken: join.stt?.token,
        nameFor: (seg) => {
            const id = timeline.current.who(seg.at, seg.end, seg.dz);
            const room = roomRef.current;
            if (!id || !room) return null;
            if (id === room.localParticipant.identity) return room.localParticipant.name;
            return room.remoteParticipants.get(id)?.name ?? null;
        },
        onSegment: (seg) => send({ t: 'seg', s: { id: seg.id, at: seg.at, speaker: seg.speaker, text: seg.text } }),
    });
    const sessionRef = useRef(session);
    useEffect(() => {
        sessionRef.current = session;
    });

    // Tell the room which agenda item is on.
    useEffect(() => {
        if (isHost) send({ t: 'agenda', i: session.agendaIndex });
    }, [isHost, session.agendaIndex, send]);

    useEffect(() => {
        const room = new Room({ adaptiveStream: true, dynacast: true });
        roomRef.current = room;
        let cancelled = false;
        const audioBox = document.createElement('div');
        audioBox.style.display = 'none';
        document.body.appendChild(audioBox);

        const feedNoteTaker = () => {
            if (!isHost) return;
            const s = sessionRef.current;
            const mic = room.localParticipant.getTrackPublication(Track.Source.Microphone)?.track;
            if (mic?.mediaStreamTrack) s.taker.current?.addTrack('local', mic.mediaStreamTrack);
            for (const p of room.remoteParticipants.values()) {
                for (const pub of p.audioTrackPublications.values()) {
                    if (pub.track?.mediaStreamTrack) s.taker.current?.addTrack(`${p.identity}:${pub.trackSid}`, pub.track.mediaStreamTrack);
                }
            }
        };

        room
            .on(RoomEvent.TrackSubscribed, (track, pub, p) => {
                if (track.kind === Track.Kind.Audio) {
                    audioBox.appendChild(track.attach());
                    if (isHost) sessionRef.current.taker.current?.addTrack(`${p.identity}:${pub.trackSid}`, track.mediaStreamTrack);
                }
                rerender();
            })
            .on(RoomEvent.TrackUnsubscribed, (track, pub, p) => {
                track.detach().forEach((el) => el.remove());
                if (isHost) sessionRef.current.taker.current?.removeTrack(`${p.identity}:${pub.trackSid}`);
                rerender();
            })
            .on(RoomEvent.LocalTrackPublished, () => {
                feedNoteTaker();
                rerender();
            })
            .on(RoomEvent.ParticipantConnected, (p) => {
                // Catch a late joiner up on the live notes so far.
                if (isHost) {
                    const segs = sessionRef.current.segments.map((s) => ({ id: s.id, at: s.at, speaker: s.speaker, text: s.text }));
                    for (let i = 0; i < segs.length; i += 40) send({ t: 'sync', segs: segs.slice(i, i + 40), first: i === 0, agenda: sessionRef.current.agendaIndex }, [p.identity]);
                    if (!segs.length) send({ t: 'agenda', i: sessionRef.current.agendaIndex }, [p.identity]);
                }
                rerender();
            })
            .on(RoomEvent.ParticipantDisconnected, rerender)
            .on(RoomEvent.TrackMuted, rerender)
            .on(RoomEvent.TrackUnmuted, rerender)
            .on(RoomEvent.LocalTrackUnpublished, rerender)
            .on(RoomEvent.ActiveSpeakersChanged, (speakers) => {
                timeline.current.mark(speakers.map((s) => s.identity));
                rerender();
            })
            .on(RoomEvent.DataReceived, (payload, _p, _kind, topic) => {
                if (topic !== TOPIC || isHost) return;
                let m;
                try {
                    m = JSON.parse(dec.decode(payload));
                }
                catch {
                    return;
                }
                if (m.t === 'seg') setRemoteSegs((s) => (s.some((x) => x.id === m.s.id) ? s : [...s, m.s]));
                else if (m.t === 'sync') {
                    setRemoteSegs((s) => {
                        const base = m.first ? [] : s;
                        const ids = new Set(base.map((x) => x.id));
                        return [...base, ...m.segs.filter((x) => !ids.has(x.id))];
                    });
                    setRemoteAgenda(m.agenda ?? 0);
                }
                else if (m.t === 'agenda') setRemoteAgenda(m.i);
            })
            .on(RoomEvent.ConnectionStateChanged, (s) => setState(s))
            .on(RoomEvent.Disconnected, (reason) => {
                if (cancelled) return;
                if (reason === DisconnectReason.ROOM_DELETED) onEnded?.();
                else if (reason !== DisconnectReason.CLIENT_INITIATED) toast('warning', 'You were disconnected from the meeting.');
                onLeft?.();
            });

        (async () => {
            try {
                await room.connect(join.livekit.url, join.livekit.token);
                if (cancelled) return;
                await room.localParticipant.setMicrophoneEnabled(true).catch(() => toast('warning', 'Microphone is blocked — allow it in the browser to be heard.'));
                await room.localParticipant.setCameraEnabled(true).catch(() => { /* no camera is fine */ });
                await room.startAudio().catch(() => {});
                if (isHost) {
                    if (join.stt) {
                        await sessionRef.current.start();
                        feedNoteTaker();
                    }
                    else toast('warning', join.sttReason || 'The AI note taker is not available; the meeting runs without notes.');
                }
                setState('connected');
            }
            catch (e) {
                if (!cancelled) {
                    toast('danger', 'Could not connect to the meeting. Check your connection and try again.');
                    console.error(e);
                    onLeft?.();
                }
            }
        })();

        return () => {
            cancelled = true;
            void room.disconnect();
            audioBox.remove();
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [join.livekit?.token]);

    const room = roomRef.current;
    const local = room?.localParticipant;
    const people = room ? [local, ...room.remoteParticipants.values()] : [];
    const screen = people.map((p) => ({ p, pub: p.getTrackPublication(Track.Source.ScreenShare) })).find((x) => x.pub?.track);
    const micOn = !!local?.isMicrophoneEnabled;
    const camOn = !!local?.isCameraEnabled;
    const sharing = !!local?.isScreenShareEnabled;

    const toggle = async (what) => {
        try {
            if (what === 'mic') await local.setMicrophoneEnabled(!micOn);
            if (what === 'cam') await local.setCameraEnabled(!camOn);
            if (what === 'screen') await local.setScreenShareEnabled(!sharing);
            if (what === 'mic' && isHost) {
                const mic = local.getTrackPublication(Track.Source.Microphone)?.track;
                if (mic?.mediaStreamTrack) session.taker.current?.addTrack('local', mic.mediaStreamTrack);
            }
        }
        catch {
            toast('danger', what === 'screen' ? 'Screen sharing was not started.' : 'Your browser blocked the device.');
        }
        rerender();
    };

    const leave = async () => {
        await room?.disconnect();
        onLeft?.();
    };

    // A quick call from Messages without AI notes just ends (nothing to summarise).
    const endCall = async () => {
        try {
            await api(`/work/calls/${meeting.id}/end`, { method: 'POST', body: {} });
        }
        catch (e) {
            toast('danger', e instanceof ApiError ? e.message : 'Could not end the call.');
            return;
        }
        await room?.disconnect();
        onEnded?.();
    };

    const segs = isHost ? session.segments : remoteSegs;
    const cols = people.length <= 1 ? 'grid-cols-1' : people.length <= 4 ? 'grid-cols-2' : people.length <= 9 ? 'grid-cols-3' : 'grid-cols-4';

    return (<div className="flex h-full min-h-0 flex-col bg-ink-950">
      <div className="flex min-h-0 flex-1">
        <div className="flex min-w-0 flex-1 flex-col p-3">
          {state !== 'connected' && <div className="mb-2 rounded-lg bg-white/10 px-3 py-1.5 text-center text-xs text-white/80">{state === 'reconnecting' ? 'Reconnecting…' : 'Connecting…'}</div>}
          {screen ? (<div className="flex min-h-0 flex-1 gap-3">
              <div className="min-w-0 flex-1"><VideoTile participant={screen.p} pub={screen.pub} label={`${screen.p.name || 'Someone'} is presenting`} contain/></div>
              <div className="flex w-48 shrink-0 flex-col gap-2 overflow-y-auto">{people.map((p) => <Tile key={p.identity} p={p} small/>)}</div>
            </div>) : (<div className={cx('grid min-h-0 flex-1 auto-rows-fr gap-3', cols)}>
              {people.map((p) => <Tile key={p.identity} p={p}/>)}
            </div>)}
        </div>
        {panel && (<SidePanel className="hidden w-96 shrink-0 border-l border-border md:flex" meeting={meeting} isHost={isHost} segments={segs} interim={isHost ? session.interim : ''} agendaIndex={isHost ? session.agendaIndex : remoteAgenda} setAgendaIndex={session.setAgendaIndex} hostNotes={session.hostNotes} setHostNotes={session.setHostNotes} startedAt={session.startedAt} status={isHost ? session.status : null} onPause={session.pause} onResume={session.resume}/>)}
      </div>
      <div className="flex flex-wrap items-center justify-center gap-2 border-t border-white/10 px-4 py-3">
        <CtrlButton on={micOn} onClick={() => void toggle('mic')} label={micOn ? 'Mute' : 'Unmute'} icon={micOn ? Mic : MicOff}/>
        <CtrlButton on={camOn} onClick={() => void toggle('cam')} label={camOn ? 'Stop video' : 'Start video'} icon={camOn ? Video : VideoOff}/>
        <CtrlButton on={!sharing} onClick={() => void toggle('screen')} label={sharing ? 'Stop sharing' : 'Share screen'} icon={sharing ? Square : MonitorUp}/>
        <CtrlButton on onClick={() => setPanel((v) => !v)} label={panel ? 'Hide notes' : 'Show notes'} icon={panel ? PanelRightClose : PanelRightOpen}/>
        <span className="mx-2 h-6 w-px bg-white/15"/>
        {isHost ? (<>
            <Button variant="secondary" onClick={() => void leave()}>Leave</Button>
            <Button variant="danger" onClick={() => (join.isCall && !session.segments.length ? void endCall() : setFinishing(true))} icon={<PhoneOff className="size-4"/>}>{join.isCall ? 'End call' : 'End meeting'}</Button>
          </>) : <Button variant="danger" onClick={() => void leave()} icon={<PhoneOff className="size-4"/>}>Leave</Button>}
      </div>
      {isHost && <FinishDrawer open={finishing} onClose={() => setFinishing(false)} meeting={meeting} session={session} onFinished={() => { setFinishing(false); void room?.disconnect(); onEnded?.(); }}/>}
    </div>);
}

function CtrlButton({ on, onClick, label, icon: I }) {
    return (<button onClick={onClick} title={label} aria-label={label} className={cx('flex size-11 items-center justify-center rounded-full transition', on ? 'bg-white/10 text-white hover:bg-white/20' : 'bg-danger-solid text-white hover:opacity-90')}>
      <I className="size-5"/>
    </button>);
}

function Tile({ p, small }) {
    const pub = p.getTrackPublication(Track.Source.Camera);
    const speaking = p.isSpeaking;
    const muted = !p.isMicrophoneEnabled;
    return (<div className={cx('relative overflow-hidden rounded-2xl bg-ink-900 ring-2 transition', speaking ? 'ring-success-solid' : 'ring-transparent', small ? 'aspect-video shrink-0' : 'min-h-0')}>
      {pub?.track && !pub.isMuted ? <VideoTile participant={p} pub={pub} mirror={p.isLocal}/> : (<div className="flex size-full items-center justify-center"><Avatar name={p.name || '?'} size={small ? 'md' : 'xl'}/></div>)}
      <div className="absolute bottom-2 left-2 flex items-center gap-1.5 rounded-lg bg-black/55 px-2 py-0.5 text-xs text-white">
        {muted && <MicOff className="size-3"/>}
        {p.name || 'Guest'}{p.isLocal ? ' (you)' : ''}
      </div>
    </div>);
}

function VideoTile({ pub, mirror, contain, label }) {
    const ref = useRef(null);
    useEffect(() => {
        const el = ref.current;
        const track = pub?.track;
        if (!el || !track) return undefined;
        track.attach(el);
        return () => {
            track.detach(el);
        };
    }, [pub?.track]);
    return (<div className="relative size-full">
      <video ref={ref} autoPlay playsInline muted className={cx('size-full', contain ? 'object-contain' : 'object-cover', mirror && '-scale-x-100')}/>
      {label && <div className="absolute left-2 top-2 rounded-lg bg-black/55 px-2 py-0.5 text-xs text-white">{label}</div>}
    </div>);
}
