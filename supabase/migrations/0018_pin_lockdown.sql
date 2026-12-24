-- ============================================================================
--  Family Dashboard - close the PIN reset, and limit every PIN guess
--
--  1. `family_admin_clear_pin` was meant to be run from the SQL editor only.
--     0006 did `revoke ... from public`, but Supabase's default privileges
--     grant EXECUTE on every new public function to `anon` and
--     `authenticated` by name, and revoking from PUBLIC leaves those grants
--     in place. So anyone holding the site's publishable key could clear any
--     PIN. This revokes them by name.
--
--  2. Only `family_unlock_profile` limited wrong guesses. `family_set_pin` and
--     `family_forget_all_devices` also test a PIN and had no limit, so all
--     10,000 PINs could be tried there. All three now share one check and one
--     counter: five wrong tries, then a wait that doubles up to five minutes.
--     The row is locked while it is checked, so guesses sent at the same
--     moment are counted one by one.
--
--  Not changed: no PIN or remembered device is touched, nobody has to sign in
--  again, and the app's calls and their answers keep the same shape. This is
--  still not a login - see 0005 and 0006 for what a PIN does not protect.
--
--  Idempotent: safe to re-run. If 0006 is ever re-run, run this again after it.
-- ============================================================================


-- 1. The reset goes back to the SQL editor (and service_role) only.
revoke all on function public.family_admin_clear_pin(uuid)
  from public, anon, authenticated;

-- 2. One PIN check, with the limit built in. Internal: never callable from a
--    browser, so the revoke below names the roles.
create or replace function public.family_check_pin(p_member_id uuid, p_pin text)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_row  public.family_member_pins%rowtype;
  v_wait interval;
begin
  select * into v_row from public.family_member_pins
   where member_id = p_member_id
     for update;

  if not found then
    return jsonb_build_object('ok', false, 'error', 'No PIN is set for that profile.');
  end if;

  if v_row.locked_until is not null and v_row.locked_until > now() then
    return jsonb_build_object(
      'ok', false,
      'locked', true,
      'retry_after_seconds', ceil(extract(epoch from (v_row.locked_until - now())))
    );
  end if;

  if p_pin is null or v_row.pin_hash <> crypt(p_pin, v_row.pin_hash) then
    v_wait := public.family_pin_cooldown(v_row.failed_attempts + 1);
    update public.family_member_pins
       set failed_attempts = failed_attempts + 1,
           locked_until = case when v_wait > interval '0' then now() + v_wait else null end
     where member_id = p_member_id;

    return jsonb_build_object(
      'ok', false,
      'locked', v_wait > interval '0',
      'retry_after_seconds', ceil(extract(epoch from v_wait)),
      'attempts_left', greatest(0, 5 - (v_row.failed_attempts + 1))
    );
  end if;

  update public.family_member_pins
     set failed_attempts = 0, locked_until = null
   where member_id = p_member_id;

  return jsonb_build_object('ok', true);
end;
$$;

revoke all on function public.family_check_pin(uuid, text)
  from public, anon, authenticated;

create or replace function public.family_unlock_profile(
  p_member_id uuid,
  p_pin text,
  p_device_token text default null,
  p_device_label text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_check jsonb;
begin
  v_check := public.family_check_pin(p_member_id, p_pin);
  if not (v_check ->> 'ok')::boolean then
    return v_check;
  end if;

  if p_device_token is not null and length(p_device_token) >= 20 then
    insert into public.family_trusted_devices (member_id, token_hash, label)
    values (p_member_id, encode(digest(p_device_token, 'sha256'), 'hex'),
            left(coalesce(p_device_label, 'A device'), 60))
    on conflict (member_id, token_hash) do update set last_seen_at = now();
  end if;

  return jsonb_build_object('ok', true);
end;
$$;

create or replace function public.family_set_pin(
  p_member_id uuid,
  p_pin text,
  p_current_pin text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_check jsonb;
begin
  if p_pin is null or p_pin !~ '^\d{4}$' then
    return jsonb_build_object('ok', false, 'error', 'A PIN must be exactly four digits.');
  end if;

  -- The first PIN needs no proof; changing one does, and now counts as a guess.
  if exists (select 1 from public.family_member_pins where member_id = p_member_id) then
    if p_current_pin is null then
      return jsonb_build_object('ok', false, 'error', 'That current PIN is not right.');
    end if;
    v_check := public.family_check_pin(p_member_id, p_current_pin);
    if not (v_check ->> 'ok')::boolean then
      return v_check || jsonb_build_object('error',
        case when (v_check ->> 'locked')::boolean
          then 'Too many tries. Wait ' || (v_check ->> 'retry_after_seconds') || ' seconds.'
          else 'That current PIN is not right.' end);
    end if;
  end if;

  insert into public.family_member_pins (member_id, pin_hash, failed_attempts, locked_until, updated_at)
  values (p_member_id, crypt(p_pin, gen_salt('bf', 10)), 0, null, now())
  on conflict (member_id) do update
    set pin_hash = excluded.pin_hash,
        failed_attempts = 0,
        locked_until = null,
        updated_at = now();

  delete from public.family_trusted_devices where member_id = p_member_id;

  return jsonb_build_object('ok', true);
end;
$$;

create or replace function public.family_forget_all_devices(
  p_member_id uuid,
  p_pin text
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_check jsonb;
begin
  v_check := public.family_check_pin(p_member_id, p_pin);
  if not (v_check ->> 'ok')::boolean then
    return v_check || jsonb_build_object('error',
      case when (v_check ->> 'locked')::boolean
        then 'Too many tries. Wait ' || (v_check ->> 'retry_after_seconds') || ' seconds.'
        else 'That PIN is not right.' end);
  end if;
  delete from public.family_trusted_devices where member_id = p_member_id;
  return jsonb_build_object('ok', true);
end;
$$;

-- Stop, and undo everything above, if a browser role can still reach either.
do $$
declare r text; f text;
begin
  foreach r in array array['anon', 'authenticated'] loop
    foreach f in array array['public.family_admin_clear_pin(uuid)', 'public.family_check_pin(uuid, text)'] loop
      if has_function_privilege(r, f, 'execute') then
        raise exception '% can still execute %', r, f;
      end if;
    end loop;
  end loop;
end $$;


notify pgrst, 'reload schema';
