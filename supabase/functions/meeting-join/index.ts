import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { AccessToken } from "npm:livekit-server-sdk@2.19.1";
import { corsHeaders, json } from "../_shared/ai.ts";

// Meeting Room: join a meeting (migration 20261105_1).
// POST { meeting_id, stt_only?: boolean }
//  -> { mode, title, isHost, livekit: { url, token } | null, stt: { token, expiresIn } | null, sttReason? }
//
// Who may join is decided in the DB (meeting_join_check): invited, meeting live (or the host
// starting it), Meeting Room switched on. The call also marks the person as joined — that is
// who the notes are sent to. Only the host's browser transcribes (one Deepgram stream per
// meeting), so only the host gets a speech-to-text token. `stt_only` refreshes that token after
// a dropped connection without counting as a new join.
//
// Secrets: LIVEKIT_URL (wss://<project>.livekit.cloud), LIVEKIT_API_KEY, LIVEKIT_API_SECRET,
// DEEPGRAM_API_KEY. Missing secrets answer "not configured" instead of failing silently.

const STT_TTL_SECONDS = 600;

async function deepgramToken(): Promise<{ token: string; expiresIn: number } | { reason: string }> {
  const key = Deno.env.get("DEEPGRAM_API_KEY");
  if (!key) return { reason: "The AI note taker is not configured yet (speech-to-text key missing)." };
  try {
    const res = await fetch("https://api.deepgram.com/v1/auth/grant", {
      method: "POST",
      headers: { Authorization: `Token ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ ttl_seconds: STT_TTL_SECONDS }),
    });
    if (!res.ok) {
      console.error("deepgram grant", res.status, (await res.text()).slice(0, 300));
      return { reason: "The note taker could not start (speech-to-text service refused the key)." };
    }
    const body = await res.json();
    return { token: String(body.access_token), expiresIn: Number(body.expires_in) || STT_TTL_SECONDS };
  } catch (e) {
    console.error("deepgram grant", e);
    return { reason: "The note taker could not reach the speech-to-text service." };
  }
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  const body = await req.json().catch(() => ({}));
  const meetingId = String(body?.meeting_id || "");
  const sttOnly = body?.stt_only === true;
  if (!/^[0-9a-f-]{36}$/i.test(meetingId)) return json({ error: "Which meeting?" }, 400);

  const url = Deno.env.get("SUPABASE_URL")!;
  const admin = createClient(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { autoRefreshToken: false, persistSession: false } });
  const userClient = createClient(url, Deno.env.get("SUPABASE_ANON_KEY")!, {
    global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } },
    auth: { autoRefreshToken: false, persistSession: false },
  });
  const { data: { user } } = await userClient.auth.getUser();
  if (!user) return json({ error: "Not authenticated." }, 401);

  const { data: check, error } = await admin.rpc("meeting_join_check", { p_meeting: meetingId, p_profile: user.id, p_mark: !sttOnly });
  if (error) {
    console.error("meeting_join_check", error);
    return json({ error: "Could not join the meeting. Please try again." }, 500);
  }
  if (!check?.ok) return json({ error: check?.error || "You cannot join this meeting.", code: check?.code }, check?.status || 403);

  let livekit: { url: string; token: string } | null = null;
  if (check.mode === "online" && !sttOnly) {
    const lkUrl = Deno.env.get("LIVEKIT_URL"), lkKey = Deno.env.get("LIVEKIT_API_KEY"), lkSecret = Deno.env.get("LIVEKIT_API_SECRET");
    if (!lkUrl || !lkKey || !lkSecret) {
      return json({ error: "Online meetings are not configured yet. Ask your CrewCore administrator to add the video keys.", code: "not_configured" }, 503);
    }
    const at = new AccessToken(lkKey, lkSecret, {
      identity: user.id,
      name: check.name || "Guest",
      ttl: "6h",
      metadata: JSON.stringify({ host: !!check.isHost }),
    });
    at.addGrant({
      room: check.room,
      roomJoin: true,
      canPublish: true,
      canSubscribe: true,
      canPublishData: true,
      roomAdmin: !!check.isHost,
    });
    livekit = { url: lkUrl, token: await at.toJwt() };
  }

  // A quick call started from Messages (20261111_1) is not transcribed unless its host asks for
  // notes ({ notes: true }) — speech-to-text is paid per minute.
  let stt: { token: string; expiresIn: number } | null = null;
  let sttReason: string | undefined;
  if (check.isHost && (!check.isCall || body?.notes === true)) {
    const t = await deepgramToken();
    if ("token" in t) stt = t; else sttReason = t.reason;
  } else if (check.isHost && check.isCall) {
    sttReason = "AI notes are off for this call. Turn them on to transcribe.";
  }

  return json({ mode: check.mode, title: check.title, isHost: !!check.isHost, isCall: !!check.isCall,
                channelId: check.channelId ?? null, livekit, stt, sttReason });
});
