begin;

create schema if not exists extensions;
create extension if not exists btree_gist with schema extensions;
set local search_path = public, extensions, pg_catalog;

create table if not exists public.labloan_items (
  id text primary key,
  name text not null,
  category text not null,
  location text not null,
  max_hours smallint not null check (max_hours between 1 and 168),
  is_demo boolean not null default false,
  enabled boolean not null default true
);

create table if not exists public.labloan_reservations (
  id uuid primary key,
  request_id uuid not null unique,
  item_id text not null references public.labloan_items(id),
  borrower text not null check (length(borrower) between 1 and 80),
  starts_at bigint not null,
  ends_at bigint not null check (ends_at > starts_at),
  pickup_code text not null check (pickup_code ~ '^[A-F0-9]{10}$'),
  status text not null default 'reserved' check (status in ('reserved','checked_out','returned','cancelled')),
  created_at bigint not null,
  picked_up_at bigint,
  returned_at bigint,
  exclude using gist (item_id with =, int8range(starts_at, ends_at, '[)') with &&)
    where (status in ('reserved','checked_out'))
);
create unique index if not exists labloan_one_checkout
  on public.labloan_reservations (item_id) where status = 'checked_out';
create index if not exists labloan_dashboard_order on public.labloan_reservations (starts_at);

alter table public.labloan_items enable row level security;
alter table public.labloan_reservations enable row level security;
revoke all on public.labloan_items, public.labloan_reservations from public, anon, authenticated;
grant select on public.labloan_items to service_role;
grant update (enabled) on public.labloan_items to service_role;
grant select, insert, update on public.labloan_reservations to service_role;

create or replace function public.labloan_inventory(p_start bigint, p_end bigint)
returns setof jsonb language sql security invoker set search_path = '' as $$
  select to_jsonb(i) || jsonb_build_object('available',
    p_end - p_start <= i.max_hours::bigint * 3600000 and not exists (
      select 1 from public.labloan_reservations r where r.item_id = i.id and (
        (r.status in ('reserved','checked_out') and r.starts_at < p_end and r.ends_at > p_start)
        or (r.status = 'checked_out' and r.ends_at <= floor(extract(epoch from clock_timestamp()) * 1000)::bigint)
      )
    ))
  from public.labloan_items i where i.enabled order by i.category, i.name;
$$;

create or replace function public.labloan_reserve(
  p_id uuid, p_request_id uuid, p_item_id text, p_borrower text,
  p_start bigint, p_end bigint, p_pickup_code text
) returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  reservation public.labloan_reservations%rowtype;
  item public.labloan_items%rowtype;
  now_ms bigint;
begin
  select * into reservation from public.labloan_reservations where request_id = p_request_id;
  if not found then
    -- All operations that affect the availability of this item share this lock.
    select * into item from public.labloan_items where id = p_item_id and enabled for update;
    if not found then return jsonb_build_object('error', 'item_missing'); end if;
    select * into reservation from public.labloan_reservations where request_id = p_request_id;
    if not found then
      now_ms := floor(extract(epoch from clock_timestamp()) * 1000)::bigint;
      if p_start < now_ms or p_end <= p_start or p_end - p_start > item.max_hours::bigint * 3600000 then
        return jsonb_build_object('error', 'invalid_window');
      end if;
      if exists (select 1 from public.labloan_reservations where
        item_id = p_item_id and status = 'checked_out' and ends_at <= now_ms) then
        return jsonb_build_object('error', 'unavailable');
      end if;
      insert into public.labloan_reservations (id, request_id, item_id, borrower, starts_at, ends_at, pickup_code, created_at)
        values (p_id, p_request_id, p_item_id, p_borrower, p_start, p_end, p_pickup_code, now_ms)
        on conflict (request_id) do nothing returning * into reservation;
      if not found then
        select * into reservation from public.labloan_reservations where request_id = p_request_id;
      end if;
    end if;
  end if;
  if (reservation.item_id, reservation.borrower, reservation.starts_at, reservation.ends_at)
    is distinct from (p_item_id, p_borrower, p_start, p_end) then
    return jsonb_build_object('error', 'request_reused');
  end if;
  return to_jsonb(reservation);
exception when exclusion_violation then
  return jsonb_build_object('error', 'unavailable');
end;
$$;

create or replace function public.labloan_transition(p_id uuid, p_action text, p_code text)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  reservation public.labloan_reservations%rowtype;
  now_ms bigint;
begin
  select * into reservation from public.labloan_reservations where id = p_id;
  if not found then return jsonb_build_object('error', 'reservation_missing'); end if;
  perform 1 from public.labloan_items where id = reservation.item_id for update;
  select * into reservation from public.labloan_reservations where id = p_id;
  now_ms := floor(extract(epoch from clock_timestamp()) * 1000)::bigint;

  if p_action = 'pickup' then
    if reservation.pickup_code is distinct from p_code then return jsonb_build_object('error', 'wrong_code'); end if;
    if reservation.status = 'checked_out' then return to_jsonb(reservation); end if;
    if reservation.status <> 'reserved' then return jsonb_build_object('error', 'wrong_state'); end if;
    if now_ms < reservation.starts_at - 900000 or now_ms >= reservation.ends_at then
      return jsonb_build_object('error', 'pickup_window');
    end if;
    if exists (select 1 from public.labloan_reservations r where r.item_id = reservation.item_id and r.status = 'checked_out') then
      return jsonb_build_object('error', 'still_checked_out');
    end if;
    update public.labloan_reservations set status = 'checked_out', picked_up_at = now_ms where id = p_id returning * into reservation;
  elsif p_action = 'return' then
    if reservation.status = 'returned' then return to_jsonb(reservation); end if;
    if reservation.status <> 'checked_out' then return jsonb_build_object('error', 'wrong_state'); end if;
    update public.labloan_reservations set status = 'returned', returned_at = now_ms where id = p_id returning * into reservation;
  elsif p_action = 'cancel' then
    if reservation.status = 'cancelled' then return to_jsonb(reservation); end if;
    if reservation.status <> 'reserved' then return jsonb_build_object('error', 'wrong_state'); end if;
    update public.labloan_reservations set status = 'cancelled' where id = p_id returning * into reservation;
  else
    return jsonb_build_object('error', 'wrong_state');
  end if;
  return to_jsonb(reservation);
end;
$$;

-- The API is the only public interface. Its server-side credential calls these functions.
revoke all on function public.labloan_inventory(bigint, bigint) from public, anon, authenticated;
revoke all on function public.labloan_reserve(uuid, uuid, text, text, bigint, bigint, text) from public, anon, authenticated;
revoke all on function public.labloan_transition(uuid, text, text) from public, anon, authenticated;
grant execute on function public.labloan_inventory(bigint, bigint) to service_role;
grant execute on function public.labloan_reserve(uuid, uuid, text, text, bigint, bigint, text) to service_role;
grant execute on function public.labloan_transition(uuid, text, text) to service_role;

insert into public.labloan_items (id, name, category, location, max_hours, is_demo) values
  ('demo-multimeter','Digital multimeter','Electronics','Demo makerspace',4,true),
  ('demo-arduino','Arduino starter kit','Electronics','Demo makerspace',8,true),
  ('demo-breadboard','Breadboard kit','Electronics','Demo makerspace',8,true),
  ('demo-tripod','Camera tripod','Media','Demo equipment desk',4,true),
  ('demo-adapter','USB-C adapter','Accessories','Demo equipment desk',4,true)
on conflict (id) do nothing;

commit;
