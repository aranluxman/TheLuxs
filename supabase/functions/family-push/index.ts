// Web Push for the family chat.
//
// POST body — one of:
//   { "action": "init" }
//       Make sure a VAPID keypair exists and return the public half. Called by
//       a browser turning notifications on. The keypair is generated here, the
//       first time, and written straight to family_push_config — it is never in
//       the repo, a build, or a dashboard. Also records this function's own URL
//       so the database trigger (migration 0017) knows where to POST.
//       Auth: none needed. It is idempotent and hands out only a public key.
//
//   { "action": "message", "message_id": "<uuid>" }
//       A message was inserted; push it to whoever should hear about it.
//       Auth: the `x-push-secret` header must match the hook_secret the
//       migration generated inside the database. Only the trigger has it.
//
// Platform JWT verification is off: the family app has no sign-in, and the
// database trigger has no user JWT to present. Each action guards itself.

import { createClient, type SupabaseClient } from "jsr:@supabase/supabase-js@2";
import webpush from "npm:web-push@3.6.7";

const CORS = {
  "access-control-allow-origin": "*",
  // supabase-js always sends x-client-info with authorization and apikey; a
  // preflight that does not allow it fails as "Failed to send a request".
  "access-control-allow-headers": "authorization, x-client-info, apikey, content-type",
  "access-control-allow-methods": "POST, OPTIONS",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...CORS },
  });

const admin = () =>
  createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
    auth: { persistSession: false },
  });

/**
 * Who the push services can contact about this sender. Apple rejects a
 * missing or malformed one; any https URL is accepted, so this names the
 * project rather than anybody's inbox.
 */
const VAPID_SUBJECT = "https://github.com/aranluxman/TheLuxs";

/** A day. A message nobody has seen in a day is not worth a banner. */
const TTL_SECONDS = 60 * 60 * 24;

/** Consecutive non-fatal failures before a device is assumed gone. */
const MAX_FAILURES = 5;

async function getConfig(db: SupabaseClient): Promise<Record<string, string>> {
  const { data, error } = await db.from("family_push_config").select("key, value");
  if (error) throw error;
  const out: Record<string, string> = {};
  for (const row of data ?? []) out[row.key] = row.value;
  return out;
}

/**
 * Generates the keypair on first use. Two browsers turning notifications on
 * at the same moment could both generate one; `ignoreDuplicates` makes the
 * first write win and the re-read makes both callers return *that* key, so no
 * device ever subscribes with a key the server is not signing with.
 */
async function ensureKeys(db: SupabaseClient) {
  let cfg = await getConfig(db);
  if (!cfg.vapid_public_key || !cfg.vapid_private_key) {
    const keys = webpush.generateVAPIDKeys();
    // Written as one upsert so the two halves can never belong to different pairs.
    await db.from("family_push_config").upsert(
      [
        { key: "vapid_public_key", value: keys.publicKey },
        { key: "vapid_private_key", value: keys.privateKey },
      ],
      { onConflict: "key", ignoreDuplicates: true },
    );
    cfg = await getConfig(db);
  }

  const url = `${Deno.env.get("SUPABASE_URL")}/functions/v1/family-push`;
  if (cfg.function_url !== url) {
    await db.from("family_push_config").upsert({ key: "function_url", value: url }, { onConflict: "key" });
  }

  return { publicKey: cfg.vapid_public_key };
}

interface MessageRow {
  id: string;
  sender_id: string | null;
  recipient_id: string | null;
  message_text: string | null;
  attachment_kind: string | null;
  deleted_at: string | null;
}

interface SubscriptionRow {
  endpoint: string;
  member_id: string;
  p256dh: string;
  auth: string;
  failure_count: number;
}

function describe(m: MessageRow): string {
  const text = (m.message_text ?? "").trim();
  if (text) return text.length > 140 ? `${text.slice(0, 139)}…` : text;
  switch (m.attachment_kind) {
    case "image":
      return "Sent a photo";
    case "voice":
      return "Sent a voice note";
    default:
      return "Sent an attachment";
  }
}

/** Constant-time compare, so the secret cannot be guessed a byte at a time. */
function sameSecret(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function announce(db: SupabaseClient, messageId: string, cfg: Record<string, string>) {
  const { data: msg, error } = await db
    .from("family_messages")
    .select("id, sender_id, recipient_id, message_text, attachment_kind, deleted_at")
    .eq("id", messageId)
    .maybeSingle<MessageRow>();
  if (error) throw error;
  if (!msg || msg.deleted_at || !msg.sender_id) return { sent: 0, reason: "nothing to announce" };

  const { data: members, error: membersError } = await db.from("family_members").select("id, name");
  if (membersError) throw membersError;

  // A DM tells its recipient. A group message tells everyone but the sender.
  // The sender is never told about their own message, on any device.
  const recipients = msg.recipient_id
    ? [msg.recipient_id]
    : (members ?? []).map((m) => m.id as string).filter((id) => id !== msg.sender_id);
  if (recipients.length === 0) return { sent: 0, reason: "no recipients" };

  const { data: subs, error: subsError } = await db
    .from("family_push_subscriptions")
    .select("endpoint, member_id, p256dh, auth, failure_count")
    .in("member_id", recipients)
    .returns<SubscriptionRow[]>();
  if (subsError) throw subsError;
  if (!subs?.length) return { sent: 0, reason: "no devices" };

  // The trigger only fires once function_url is set, and ensureKeys writes
  // the keypair before it writes the URL — so the keys are always here.
  if (!cfg.vapid_public_key || !cfg.vapid_private_key) return { sent: 0, reason: "no keys yet" };
  webpush.setVapidDetails(VAPID_SUBJECT, cfg.vapid_public_key, cfg.vapid_private_key);

  const who = (members ?? []).find((m) => m.id === msg.sender_id)?.name ?? "Someone";
  const payload = JSON.stringify({
    title: msg.recipient_id ? `${who} · just you two` : `${who} · Family chat`,
    body: describe(msg),
    // One banner per conversation, replaced rather than stacked: nine banners
    // from one thread are worse than one that shows the latest.
    tag: msg.recipient_id ? `family-chat:dm:${msg.sender_id}` : "family-chat:group",
    // Who to open on tap. For the recipient, a DM's conversation *is* the
    // sender; the group thread is null.
    peer: msg.recipient_id ? msg.sender_id : null,
  });

  let sent = 0;
  const failures: string[] = [];

  await Promise.all(
    subs.map(async (sub) => {
      try {
        await webpush.sendNotification(
          { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
          payload,
          { TTL: TTL_SECONDS, urgency: "high" },
        );
        sent++;
        if (sub.failure_count > 0) {
          await db.from("family_push_subscriptions").update({ failure_count: 0 }).eq("endpoint", sub.endpoint);
        }
      } catch (err) {
        const status = (err as { statusCode?: number }).statusCode;
        // 404/410: the browser unsubscribed, the app was uninstalled, or the
        // site data was cleared. That device will never answer again.
        if (status === 404 || status === 410 || sub.failure_count + 1 >= MAX_FAILURES) {
          await db.from("family_push_subscriptions").delete().eq("endpoint", sub.endpoint);
          failures.push(`${status ?? "error"}: removed`);
        } else {
          await db
            .from("family_push_subscriptions")
            .update({ failure_count: sub.failure_count + 1 })
            .eq("endpoint", sub.endpoint);
          failures.push(`${status ?? "error"}`);
        }
      }
    }),
  );

  return { sent, failures };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);

  let body: { action?: string; message_id?: string } = {};
  try {
    body = await req.json();
  } catch {
    return json({ error: "expected a JSON body" }, 400);
  }

  const db = admin();

  try {
    if (body.action === "init") {
      const { publicKey } = await ensureKeys(db);
      return json({ publicKey });
    }

    if (body.action === "message") {
      const cfg = await getConfig(db);
      const given = req.headers.get("x-push-secret") ?? "";
      if (!cfg.hook_secret || !sameSecret(given, cfg.hook_secret)) return json({ error: "forbidden" }, 403);
      if (typeof body.message_id !== "string") return json({ error: "message_id required" }, 400);
      return json(await announce(db, body.message_id, cfg));
    }

    return json({ error: "unknown action" }, 400);
  } catch (err) {
    console.error("family-push failed", err);
    return json({ error: "internal error" }, 500);
  }
});
