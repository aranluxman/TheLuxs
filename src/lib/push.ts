import { getSupabase, isSupabaseConfigured } from "@/lib/supabase";

/**
 * Web Push: notifications that arrive with the app closed.
 *
 * The browser gives each device a push endpoint; we store it against the
 * member using that device (migration 0017), and the `family-push` Edge
 * Function sends to it whenever a message lands. `public/sw.js` shows the
 * banner. See the README's "Message notifications" section for the shape of
 * the whole thing.
 */

export type PushSupport =
  /** Ready to ask. */
  | "supported"
  /** An iPhone or iPad in a Safari tab: Apple only allows push to Home Screen apps. */
  | "ios-needs-install"
  /** Nothing to be done in this browser. */
  | "unsupported";

function isIOS(): boolean {
  const ua = navigator.userAgent;
  // iPadOS reports itself as a Mac; the touch points give it away.
  return /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
}

function isStandalone(): boolean {
  return (
    window.matchMedia?.("(display-mode: standalone)").matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  );
}

export function pushSupport(): PushSupport {
  if (typeof window === "undefined") return "unsupported";
  const capable =
    "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
  if (capable) return "supported";
  if (isIOS() && !isStandalone()) return "ios-needs-install";
  return "unsupported";
}

/** base64url → bytes, which is the form `applicationServerKey` wants. */
function base64UrlToBytes(value: string): Uint8Array<ArrayBuffer> {
  const padded = (value + "===".slice((value.length + 3) % 4)).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(padded);
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

function sameKey(a: ArrayBuffer | null | undefined, b: Uint8Array): boolean {
  if (!a || a.byteLength !== b.byteLength) return false;
  const view = new Uint8Array(a);
  return view.every((byte, i) => byte === b[i]);
}

let publicKeyPromise: Promise<string> | null = null;

/**
 * The server's VAPID public key. Fetched rather than baked into the build: the
 * function generates its keypair on first use, so there is nothing to copy
 * into an environment variable and nothing to fall out of sync.
 */
function serverPublicKey(): Promise<string> {
  publicKeyPromise ??= getSupabase()
    .functions.invoke<{ publicKey?: string }>("family-push", { body: { action: "init" } })
    .then(({ data, error }) => {
      if (error || !data?.publicKey) throw error ?? new Error("no public key");
      return data.publicKey;
    })
    .catch((err) => {
      publicKeyPromise = null; // let the next attempt try again
      throw err;
    });
  return publicKeyPromise;
}

/**
 * The registration, registering it ourselves if the app has not yet.
 * `ServiceWorkerRegistrar` defers registration by a second to keep startup
 * quick; someone tapping the toggle in that second should not see an error.
 */
async function registration(): Promise<ServiceWorkerRegistration> {
  const existing = await navigator.serviceWorker.getRegistration();
  if (!existing) await navigator.serviceWorker.register("/sw.js");
  return navigator.serviceWorker.ready;
}

/**
 * Subscribe this device (if it is not already, or if it is with a stale key)
 * and record it against `memberId`. Requires permission to already be granted.
 */
async function subscribeAndSave(memberId: string): Promise<void> {
  const reg = await registration();
  const key = base64UrlToBytes(await serverPublicKey());

  let sub = await reg.pushManager.getSubscription();
  if (sub && !sameKey(sub.options.applicationServerKey, key)) {
    // Made against a different keypair; the server could never sign for it.
    await sub.unsubscribe().catch(() => undefined);
    sub = null;
  }
  sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });

  const json = sub.toJSON();
  if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) {
    throw new Error("The browser returned an incomplete subscription.");
  }

  const { error } = await getSupabase().rpc("family_push_subscribe", {
    p_member: memberId,
    p_endpoint: json.endpoint,
    p_p256dh: json.keys.p256dh,
    p_auth: json.keys.auth,
    p_user_agent: navigator.userAgent,
  });
  if (error) throw error;
}

export type EnableResult =
  | { ok: true }
  | { ok: false; permission: NotificationPermission | "unsupported"; message: string };

/**
 * From a click: ask for permission, subscribe, save. Browsers require the
 * permission prompt to come from a user gesture, so this must be the first
 * thing an onClick awaits.
 */
export async function enablePush(memberId: string): Promise<EnableResult> {
  if (pushSupport() !== "supported" || !isSupabaseConfigured) {
    return { ok: false, permission: "unsupported", message: "This browser cannot receive notifications." };
  }

  let permission = Notification.permission;
  if (permission === "default") {
    try {
      permission = await new Promise<NotificationPermission>((resolve) => {
        // Older Safari only supports the callback form.
        const maybe = Notification.requestPermission(resolve);
        if (maybe && typeof maybe.then === "function") void maybe.then(resolve);
      });
    } catch {
      permission = Notification.permission;
    }
  }
  if (permission !== "granted") {
    return {
      ok: false,
      permission,
      message:
        permission === "denied"
          ? "Blocked in the browser's site settings — allow notifications there first."
          : "Permission was not given.",
    };
  }

  try {
    await subscribeAndSave(memberId);
    return { ok: true };
  } catch (err) {
    console.warn("push subscribe failed", err);
    return {
      ok: false,
      permission,
      message: "Couldn't connect this device for notifications. Check the connection and try again.",
    };
  }
}

/** Stop this device getting pushes, here and on the server. */
export async function disablePush(): Promise<void> {
  if (pushSupport() !== "supported") return;
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    const sub = await reg?.pushManager.getSubscription();
    if (!sub) return;
    const endpoint = sub.endpoint;
    await sub.unsubscribe().catch(() => undefined);
    if (isSupabaseConfigured) {
      await getSupabase().rpc("family_push_unsubscribe", { p_endpoint: endpoint });
    }
  } catch (err) {
    console.warn("push unsubscribe failed", err);
  }
}

/**
 * On app start and on every profile switch: if this device has notifications
 * on, make sure the server has its subscription filed under whoever is using
 * it now. Covers three things with one call — the kitchen tablet changing
 * hands, a browser quietly rotating its endpoint, and devices that turned
 * notifications on before push existed. Never prompts.
 */
export async function syncPush(memberId: string): Promise<void> {
  if (pushSupport() !== "supported" || !isSupabaseConfigured) return;
  if (Notification.permission !== "granted") return;
  try {
    await subscribeAndSave(memberId);
  } catch (err) {
    console.warn("push sync failed", err);
  }
}
