import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

// Messages: daily clean-up of chat files (migration 20261105_2, cron 'chat-files-purge').
//  1. Files older than 90 days: the message keeps a "file expired" stub (work_chat_files_expire)
//     and the file is removed from the chat-files bucket.
//  2. Uploads that were never sent, or whose message was deleted, after a day (work_chat_files_orphans).
// Storage rows cannot be deleted with SQL, hence this function (Storage API, service role).
// Safe to call any time: it only ever removes files that are expired or unreferenced.

const RETENTION_DAYS = 90;

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok");
  const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  let removed = 0;
  const errors: string[] = [];
  const remove = async (paths: string[]) => {
    for (let i = 0; i < paths.length; i += 100) {
      const batch = paths.slice(i, i + 100);
      const { error } = await db.storage.from("chat-files").remove(batch);
      if (error) errors.push(error.message); else removed += batch.length;
    }
  };

  const { data: expired, error: e1 } = await db.rpc("work_chat_files_expire", { p_days: RETENTION_DAYS, p_limit: 500 });
  if (e1) errors.push(e1.message); else await remove((expired || []) as string[]);

  const { data: orphans, error: e2 } = await db.rpc("work_chat_files_orphans", { p_limit: 500 });
  if (e2) errors.push(e2.message); else await remove((orphans || []) as string[]);

  if (errors.length) console.error("chat-files-purge", errors);
  return new Response(JSON.stringify({ removed, errors: errors.length }), { headers: { "Content-Type": "application/json" } });
});
