create extension if not exists pgcrypto with schema extensions;
create extension if not exists pg_net with schema extensions;
create extension if not exists pg_cron with schema pg_catalog;

create table public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text,
  role text not null default 'participant' check (role in ('organizer', 'participant')),
  created_at timestamptz not null default now()
);

create table public.events (
  id uuid primary key default gen_random_uuid(),
  organizer_id uuid not null references public.profiles(id) on delete cascade,
  title text not null,
  event_date timestamptz not null,
  location text not null,
  capacity int not null check (capacity > 0),
  reserved_count int not null default 0 check (reserved_count >= 0),
  created_at timestamptz not null default now()
);

create table public.channels (
  id uuid primary key default gen_random_uuid(),
  name text not null unique
);

create table public.channel_keys (
  channel_id uuid primary key references public.channels(id) on delete cascade,
  api_key_hash text not null unique
);

create table public.app_config (
  key text primary key,
  value text not null
);

create table public.reservations (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id) on delete cascade,
  user_id uuid references public.profiles(id) on delete set null,
  channel_id uuid not null references public.channels(id),
  buyer_ref text,
  idempotency_key text not null,
  status text not null default 'pending' check (status in ('pending', 'confirmed', 'cancelled', 'expired')),
  expires_at timestamptz not null,
  ticket_status text not null default 'pending' check (ticket_status in ('pending', 'generating', 'ready')),
  ticket_path text,
  created_at timestamptz not null default now(),
  unique (channel_id, idempotency_key)
);

create unique index reservations_one_per_user_event
  on public.reservations (event_id, user_id)
  where user_id is not null and status in ('pending', 'confirmed');

insert into public.channels (name) values ('direct'), ('revendeur_1'), ('revendeur_2')
on conflict (name) do nothing;

insert into storage.buckets (id, name, public)
values ('tickets', 'tickets', false)
on conflict (id) do nothing;

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_role text;
begin
  v_role := case
    when new.raw_user_meta_data->>'role' = 'organizer' then 'organizer'
    else 'participant'
  end;
  insert into public.profiles (id, email, role)
  values (new.id, new.email, v_role);
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

create or replace function public.prevent_role_change()
returns trigger
language plpgsql
as $$
begin
  if new.role is distinct from old.role and coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'ROLE_IMMUTABLE';
  end if;
  return new;
end;
$$;

create trigger trg_prevent_role_change
  before update on public.profiles
  for each row execute function public.prevent_role_change();

alter table public.profiles enable row level security;
alter table public.events enable row level security;
alter table public.channels enable row level security;
alter table public.channel_keys enable row level security;
alter table public.app_config enable row level security;
alter table public.reservations enable row level security;

create policy "profiles_select_own"
  on public.profiles for select
  using (auth.uid() = id);

create policy "events_select_all"
  on public.events for select
  using (true);

create policy "events_insert_organizer"
  on public.events for insert
  with check (
    auth.uid() = organizer_id
    and exists (
      select 1 from public.profiles
      where id = auth.uid() and role = 'organizer'
    )
  );

create policy "events_update_organizer"
  on public.events for update
  using (
    auth.uid() = organizer_id
    and exists (
      select 1 from public.profiles
      where id = auth.uid() and role = 'organizer'
    )
  )
  with check (
    auth.uid() = organizer_id
    and capacity >= reserved_count
  );

create policy "channels_select_auth"
  on public.channels for select
  using (auth.role() = 'authenticated');

create policy "reservations_select_participant"
  on public.reservations for select
  using (auth.uid() = user_id);

create policy "reservations_select_organizer"
  on public.reservations for select
  using (
    exists (
      select 1 from public.events e
      where e.id = reservations.event_id and e.organizer_id = auth.uid()
    )
  );

create policy "tickets_select_owner"
  on storage.objects for select
  using (
    bucket_id = 'tickets'
    and (storage.foldername(name))[1] = auth.uid()::text
  );

create or replace function public.reserve_seat(
  p_event_id uuid,
  p_idempotency_key text,
  p_channel_name text default 'direct',
  p_buyer_ref text default null,
  p_ttl_seconds int default 600
)
returns public.reservations
language plpgsql
security definer
set search_path = public
as $$
declare
  v_jwt_role text := coalesce(auth.role(), '');
  v_channel_id uuid;
  v_channel text;
  v_user_id uuid;
  v_ttl int;
  v_capacity int;
  v_taken int;
  v_existing public.reservations;
  v_created public.reservations;
begin
  if p_idempotency_key is null or length(trim(p_idempotency_key)) = 0 then
    raise exception 'IDEMPOTENCY_KEY_REQUIRED';
  end if;

  if v_jwt_role = 'service_role' then
    v_channel := coalesce(p_channel_name, 'direct');
    v_user_id := null;
    v_ttl := greatest(1, coalesce(p_ttl_seconds, 600));
  else
    if auth.uid() is null then
      raise exception 'UNAUTHORIZED';
    end if;
    if not exists (select 1 from public.profiles where id = auth.uid() and role = 'participant') then
      raise exception 'FORBIDDEN_ROLE';
    end if;
    v_channel := 'direct';
    v_user_id := auth.uid();
    v_ttl := 600;
  end if;

  select id into v_channel_id from public.channels where name = v_channel;
  if v_channel_id is null then
    raise exception 'UNKNOWN_CHANNEL';
  end if;

  select capacity into v_capacity
  from public.events
  where id = p_event_id
  for update;

  if not found then
    raise exception 'EVENT_NOT_FOUND';
  end if;

  select * into v_existing
  from public.reservations
  where channel_id = v_channel_id and idempotency_key = p_idempotency_key;

  if found then
    return v_existing;
  end if;

  update public.reservations
  set status = 'expired'
  where event_id = p_event_id
    and status = 'pending'
    and expires_at <= now();

  select count(*) into v_taken
  from public.reservations
  where event_id = p_event_id
    and status in ('pending', 'confirmed');

  if v_taken >= v_capacity then
    update public.events set reserved_count = v_taken where id = p_event_id;
    raise exception 'SOLD_OUT';
  end if;

  insert into public.reservations (
    event_id,
    user_id,
    channel_id,
    buyer_ref,
    idempotency_key,
    status,
    expires_at,
    ticket_status
  )
  values (
    p_event_id,
    v_user_id,
    v_channel_id,
    p_buyer_ref,
    p_idempotency_key,
    'pending',
    now() + make_interval(secs => v_ttl),
    'pending'
  )
  returning * into v_created;

  update public.events
  set reserved_count = v_taken + 1
  where id = p_event_id;

  return v_created;
end;
$$;

create or replace function public.confirm_reservation(p_reservation_id uuid)
returns public.reservations
language plpgsql
security definer
set search_path = public
as $$
declare
  v_jwt_role text := coalesce(auth.role(), '');
  v_res public.reservations;
  v_taken int;
begin
  select * into v_res
  from public.reservations
  where id = p_reservation_id
  for update;

  if not found then
    raise exception 'RESERVATION_NOT_FOUND';
  end if;

  if v_jwt_role <> 'service_role' and v_res.user_id is distinct from auth.uid() then
    raise exception 'FORBIDDEN';
  end if;

  if v_res.status = 'confirmed' then
    return v_res;
  end if;

  if v_res.status <> 'pending' or v_res.expires_at <= now() then
    perform id from public.events where id = v_res.event_id for update;
    if v_res.status = 'pending' then
      update public.reservations set status = 'expired' where id = p_reservation_id;
      select count(*) into v_taken
      from public.reservations
      where event_id = v_res.event_id and status in ('pending', 'confirmed');
      update public.events set reserved_count = v_taken where id = v_res.event_id;
    end if;
    raise exception 'RESERVATION_EXPIRED';
  end if;

  update public.reservations
  set status = 'confirmed',
      ticket_status = case when ticket_status = 'ready' then 'ready' else 'generating' end
  where id = p_reservation_id
  returning * into v_res;

  return v_res;
end;
$$;

create or replace function public.cancel_reservation(p_reservation_id uuid)
returns public.reservations
language plpgsql
security definer
set search_path = public
as $$
declare
  v_jwt_role text := coalesce(auth.role(), '');
  v_res public.reservations;
  v_taken int;
begin
  select * into v_res
  from public.reservations
  where id = p_reservation_id
  for update;

  if not found then
    raise exception 'RESERVATION_NOT_FOUND';
  end if;

  if v_jwt_role <> 'service_role' and v_res.user_id is distinct from auth.uid() then
    raise exception 'FORBIDDEN';
  end if;

  perform id from public.events where id = v_res.event_id for update;

  if v_res.status in ('pending', 'confirmed') then
    update public.reservations
    set status = 'cancelled'
    where id = p_reservation_id
    returning * into v_res;

    select count(*) into v_taken
    from public.reservations
    where event_id = v_res.event_id and status in ('pending', 'confirmed');

    update public.events
    set reserved_count = v_taken
    where id = v_res.event_id;
  end if;

  return v_res;
end;
$$;

create or replace function public.release_expired_reservations()
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  v_count int;
begin
  with expired as (
    update public.reservations
    set status = 'expired'
    where status = 'pending' and expires_at <= now()
    returning event_id
  ),
  affected as (
    select distinct event_id from expired
  ),
  recalc as (
    update public.events e
    set reserved_count = (
      select count(*) from public.reservations r
      where r.event_id = e.id and r.status in ('pending', 'confirmed')
    )
    where e.id in (select event_id from affected)
  )
  select count(*) into v_count from expired;

  return v_count;
end;
$$;

create or replace function public.notify_ticket_generation()
returns trigger
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_url text;
  v_secret text;
  v_body jsonb;
  v_sig text;
begin
  if new.status = 'confirmed' and (tg_op = 'INSERT' or old.status is distinct from 'confirmed') then
    select value into v_url from public.app_config where key = 'openfaas_url';
    select value into v_secret from public.app_config where key = 'webhook_secret';

    if v_url is not null and v_secret is not null then
      v_body := jsonb_build_object(
        'reservation_id', new.id,
        'event_id', new.event_id,
        'user_id', new.user_id,
        'channel_id', new.channel_id
      );
      v_sig := encode(extensions.hmac(v_body::text::bytea, v_secret::bytea, 'sha256'), 'hex');

      perform net.http_post(
        url := rtrim(v_url, '/') || '/async-function/generate-ticket',
        body := v_body,
        headers := jsonb_build_object(
          'Content-Type', 'application/json',
          'X-Signature', v_sig
        )
      );
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_notify_ticket_generation on public.reservations;
create trigger trg_notify_ticket_generation
  after insert or update of status on public.reservations
  for each row execute function public.notify_ticket_generation();

do $$
begin
  perform cron.schedule(
    'release-expired-reservations',
    '* * * * *',
    'select public.release_expired_reservations();'
  );
exception when others then
  null;
end;
$$;

alter publication supabase_realtime add table public.events;
alter publication supabase_realtime add table public.reservations;

grant execute on function public.reserve_seat(uuid, text, text, text, int) to authenticated, service_role;
grant execute on function public.confirm_reservation(uuid) to authenticated, service_role;
grant execute on function public.cancel_reservation(uuid) to authenticated, service_role;
grant execute on function public.release_expired_reservations() to service_role;
