-- ============================================================================
--  Family Dashboard — push notifications for chat messages
--
--  Until now a "new message" banner could only come from an open tab: the
--  browser held a Realtime subscription, and when the app was closed — or the
--  phone was locked — there was nothing listening. Web Push moves the listener
--  to the server:
--
--    1. A device that turns notifications on hands the app a push endpoint
--       (an address at Google / Apple / Mozilla's push service). It is stored
--       here, against the member who is using that device.
--    2. When a row lands in family_messages, a trigger POSTs its id to the
--       `family-push` Edge Function, through pg_net (asynchronous — the insert
--       never waits on it, and never fails because of it).
--    3. The function works out who should hear about it — the recipient of a
--       DM, or everyone but the sender for the group — and pushes to their
--       devices. The phone's service worker shows the banner.
--
--  Nothing has to be configured by hand. The function generates its own VAPID
--  keypair on first use and records its own URL in family_push_config; the
--  shared secret the trigger uses to prove it is the database is generated
--  right here. No key ever appears in the repo, a build, or a dashboard.
--
--  ---------------------------------------------------------------------------
--  WHAT THIS DOES NOT DO
--
--  It does not make subscribing an authenticated act. There is no login, so
--  anyone holding the publishable key could register their own browser as any
--  member and receive that member's notifications. That is the same exposure
--  the chat already has — family_messages is readable with that key (see 0012)
--  — and migration 0005's PART 3 is still the fix for both. What IS kept out
--  of reach: nobody can list, read or rewrite anybody else's subscriptions,
--  and the VAPID private key is readable by service_role only.
--  ---------------------------------------------------------------------------
--
--  Idempotent: safe to re-run.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Config. Key/value, service_role only.
--
--    vapid_public_key, vapid_private_key  written by the function on first use
--    function_url                         written by the function on first use
--    hook_secret                          written below, once
-- ----------------------------------------------------------------------------
create table if not exists public.family_push_config (
  key   text primary key,
  value text not null
);

alter table public.family_push_config enable row level security;
revoke all on public.family_push_config from anon, authenticated;

comment on table public.family_push_config is
  'Push notification settings, including the VAPID private key. service_role only — no policies, no grants.';

-- 32 random bytes, generated inside the database so it is never typed or
-- copied anywhere. pgcrypto lives in `extensions` on Supabase.
insert into public.family_push_config (key, value)
values ('hook_secret', encode(extensions.gen_random_bytes(32), 'hex'))
on conflict (key) do nothing;

-- ----------------------------------------------------------------------------
-- 2. Subscriptions. One row per browser; the endpoint is the identity.
--
--    Keyed by endpoint rather than by member because a browser has exactly
--    one: when the kitchen tablet switches profile, its row is re-pointed at
--    the new member rather than duplicated, so the previous person stops
--    getting their messages on a screen they have walked away from.
-- ----------------------------------------------------------------------------
create table if not exists public.family_push_subscriptions (
  endpoint      text primary key,
  member_id     uuid not null references public.family_members(id) on delete cascade,
  p256dh        text not null,
  auth          text not null,
  user_agent    text,
  failure_count integer not null default 0,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);

create index if not exists family_push_subscriptions_member_idx
  on public.family_push_subscriptions (member_id);

-- No policies and no grants: a browser reaches this table only through the
-- two functions below, which do exactly one thing each. An endpoint is a
-- capability URL — anyone holding one can address that device's push channel
-- (though only with our private key can they get anything shown) — so the list
-- of them is not something to hand to every visitor.
alter table public.family_push_subscriptions enable row level security;
revoke all on public.family_push_subscriptions from anon, authenticated;

-- ----------------------------------------------------------------------------
-- 3. Subscribe / unsubscribe.
--
--    security definer so they can write the table the caller cannot see.
--    Inputs are bounded: these are called with a public key, and a megabyte
--    "endpoint" would otherwise be stored and then POSTed to by the function.
-- ----------------------------------------------------------------------------
create or replace function public.family_push_subscribe(
  p_member     uuid,
  p_endpoint   text,
  p_p256dh     text,
  p_auth       text,
  p_user_agent text default null
)
returns void
language plpgsql
security definer
set search_path = public
as $fn$
begin
  if p_endpoint is null or p_endpoint !~ '^https://' or length(p_endpoint) > 1024 then
    raise exception 'invalid push endpoint';
  end if;
  if coalesce(length(p_p256dh), 0) not between 1 and 256
     or coalesce(length(p_auth), 0) not between 1 and 64 then
    raise exception 'invalid push keys';
  end if;
  if not exists (select 1 from public.family_members where id = p_member) then
    raise exception 'unknown member';
  end if;

  insert into public.family_push_subscriptions
    (endpoint, member_id, p256dh, auth, user_agent)
  values
    (p_endpoint, p_member, p_p256dh, p_auth, left(p_user_agent, 256))
  on conflict (endpoint) do update
    set member_id     = excluded.member_id,
        p256dh        = excluded.p256dh,
        auth          = excluded.auth,
        user_agent    = excluded.user_agent,
        failure_count = 0,
        updated_at    = now();
end;
$fn$;

create or replace function public.family_push_unsubscribe(p_endpoint text)
returns void
language sql
security definer
set search_path = public
as $fn$
  delete from public.family_push_subscriptions where endpoint = p_endpoint;
$fn$;

revoke all on function public.family_push_subscribe(uuid, text, text, text, text) from public;
revoke all on function public.family_push_unsubscribe(text) from public;
grant execute on function public.family_push_subscribe(uuid, text, text, text, text) to anon, authenticated;
grant execute on function public.family_push_unsubscribe(text) to anon, authenticated;

-- ----------------------------------------------------------------------------
-- 4. The trigger: a message arrived, tell the function.
--
--    Only the id is sent. The function re-reads the row with service_role, so
--    a forged call — which would already need the hook secret — could at most
--    re-announce a message that genuinely exists.
--
--    The whole body is wrapped in an exception handler. A notification is a
--    nicety; a message failing to send because pg_net was unhappy would be a
--    real bug. net.http_post only queues the request — the HTTP call happens
--    in a background worker after commit — so the insert never waits on it.
-- ----------------------------------------------------------------------------
create or replace function public.family_messages_push()
returns trigger
language plpgsql
security definer
set search_path = public
as $fn$
declare
  v_url    text;
  v_secret text;
begin
  select value into v_url    from public.family_push_config where key = 'function_url';
  select value into v_secret from public.family_push_config where key = 'hook_secret';

  -- Not set up yet (nobody has turned notifications on), or nobody to tell.
  if v_url is null or v_secret is null then
    return new;
  end if;
  if not exists (select 1 from public.family_push_subscriptions) then
    return new;
  end if;

  perform net.http_post(
    url     := v_url,
    body    := jsonb_build_object('action', 'message', 'message_id', new.id),
    headers := jsonb_build_object(
                 'content-type', 'application/json',
                 'x-push-secret', v_secret
               ),
    timeout_milliseconds := 8000
  );
  return new;
exception when others then
  raise warning 'family push not queued: %', sqlerrm;
  return new;
end;
$fn$;

revoke all on function public.family_messages_push() from public, anon, authenticated;

drop trigger if exists family_messages_push_trg on public.family_messages;
create trigger family_messages_push_trg
  after insert on public.family_messages
  for each row execute function public.family_messages_push();

notify pgrst, 'reload schema';
