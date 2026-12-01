"use client";

import { useEffect, useRef, useState } from "react";
import { usePrefs } from "@/hooks/usePrefs";
import { getSupabase, isSupabaseConfigured } from "@/lib/supabase";
import type { Message } from "@/lib/types";

export type NotificationPermissionState = "unsupported" | NotificationPermission;

/** What the browser will currently let us do. Safe to call on the server. */
export function notificationPermission(): NotificationPermissionState {
  if (typeof window === "undefined" || !("Notification" in window)) return "unsupported";
  return Notification.permission;
}

/**
 * A short, quiet blip. Deliberately synthesised rather than a bundled audio
 * file: it is two hundred milliseconds of sine wave, and shipping an asset —
 * plus a `<audio>` element and its load states — to play it would be the
 * larger part of the feature.
 */
function blip() {
  try {
    const Ctor =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return;
    const ctx = new Ctor();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "sine";
    osc.frequency.value = 880;
    gain.gain.setValueAtTime(0.0001, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.12, ctx.currentTime + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.2);
    osc.connect(gain).connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.22);
    osc.onended = () => void ctx.close();
  } catch {
    // Autoplay policy, or no audio device. The notification still shows.
  }
}

/**
 * "Somebody sent a message" — while the app is open.
 *
 * The system banner is not made here any more. It comes from Web Push
 * (`src/lib/push.ts`, `public/sw.js`), which works with the app closed — the
 * case that matters — and is the only path Android allows at all: Chrome
 * there refuses `new Notification()` outright. Making a banner here as well
 * would show every message twice.
 *
 * What this still does, and why it lives in the shell rather than the chat
 * tab: the chat's own subscription only exists while the chat is on screen,
 * and the message you want to be told about arrived while you were looking at
 * something else.
 *
 *   - A dot on the Chat tab, always. It needs no permission, and it is what
 *     the household sees on a device with notifications off.
 *   - A count, for the Today card.
 *   - The optional in-app blip, when notifications are on.
 *
 * Direct messages are filtered the same way the chat filters them: every
 * browser is sent every row (there is no login — see migration 0006), and this
 * drops the ones that are not ours as a courtesy rather than as a boundary.
 */
export function useMessageNotifications(meId: string | null, chatOpen: boolean) {
  const { prefs } = usePrefs();
  const [unread, setUnread] = useState(false);
  /** How many have arrived since the chat was last open, for the Today card. */
  const [unreadCount, setUnreadCount] = useState(0);
  const [chatWasOpen, setChatWasOpen] = useState(chatOpen);

  // Read inside the subscription callback, which is created once per member.
  // Without the refs, toggling a setting would tear the channel down and
  // rebuild it — and drop whatever arrived in between.
  const settings = useRef({ notify: prefs.notifyMessages, sound: prefs.notifySound });
  const chatOpenRef = useRef(chatOpen);

  // Written in an effect rather than during render: a ref assigned mid-render
  // is not a thing React guarantees anything about, and these are only ever
  // read from a callback that runs long after the commit.
  useEffect(() => {
    settings.current = { notify: prefs.notifyMessages, sound: prefs.notifySound };
  }, [prefs.notifyMessages, prefs.notifySound]);

  useEffect(() => {
    chatOpenRef.current = chatOpen;
  }, [chatOpen]);

  // Opening the chat is what clears the dot. Adjusted during render on the
  // transition rather than in an effect: it is state derived from a prop
  // changing, which React asks to be written exactly this way — an effect here
  // would paint the dot once and then immediately re-render without it.
  if (chatOpen !== chatWasOpen) {
    setChatWasOpen(chatOpen);
    if (chatOpen) {
      setUnread(false);
      setUnreadCount(0);
    }
  }

  useEffect(() => {
    if (!isSupabaseConfigured || !meId) return;
    const supabase = getSupabase();

    const channel = supabase
      .channel("family-message-alerts")
      .on(
        "postgres_changes",
        { event: "INSERT", schema: "public", table: "family_messages" },
        (payload) => {
          const row = payload.new as Message;
          if (row.sender_id === meId) return;
          // The group thread, or a DM addressed to me. Anything else is not
          // mine to be told about.
          if (row.recipient_id && row.recipient_id !== meId) return;

          setUnread(true);
          setUnreadCount((n) => n + 1);

          // No sound for a message you are watching arrive, and none from a
          // tab nobody is looking at — the push banner speaks for that one.
          if (document.hidden || chatOpenRef.current) return;
          if (!settings.current.notify || !settings.current.sound) return;
          if (notificationPermission() !== "granted") return;
          blip();
        },
      )
      .subscribe();

    return () => {
      void supabase.removeChannel(channel);
    };
  }, [meId]);

  return { unread, unreadCount };
}
