-- Paw-Split schema for Supabase.
-- Run this once in: Supabase dashboard -> SQL Editor -> New query -> paste -> Run.

-- ---------------------------------------------------------------- tables

create table if not exists public.circles (
  id          uuid primary key default gen_random_uuid(),
  name        text not null check (char_length(name) between 1 and 60),
  currency    text not null default 'SGD'
              check (currency in ('SGD','USD','CNY','EUR','GBP','CAD','AUD','JPY','KRW')),
  join_code   text not null unique,
  created_by  uuid not null references auth.users(id),
  created_at  timestamptz not null default now()
);

-- A "member" is a cat in a circle. user_id is NULL until a real person claims it,
-- so friends can be added to a circle before they have signed up.
create table if not exists public.members (
  id          uuid primary key default gen_random_uuid(),
  circle_id   uuid not null references public.circles(id) on delete cascade,
  user_id     uuid references auth.users(id) on delete set null,
  name        text not null check (char_length(name) between 1 and 24),
  emoji       text not null default '🐱' check (char_length(emoji) <= 16),
  created_at  timestamptz not null default now()
);
create unique index if not exists members_circle_name_uq
  on public.members (circle_id, lower(name));
create unique index if not exists members_circle_user_uq
  on public.members (circle_id, user_id) where user_id is not null;

-- Amounts are integers in minor units (cents; whole yen/won for JPY/KRW).
create table if not exists public.expenses (
  id           uuid primary key default gen_random_uuid(),
  circle_id    uuid not null references public.circles(id) on delete cascade,
  description  text not null check (char_length(description) between 1 and 60),
  amount       bigint not null check (amount > 0),
  payer_id     uuid not null references public.members(id),
  created_by   uuid not null references auth.users(id),
  created_at   timestamptz not null default now()
);
-- Upgrade path for projects created before SGD/CNY were supported (safe to re-run).
alter table public.circles drop constraint if exists circles_currency_check;
alter table public.circles add constraint circles_currency_check
  check (currency in ('SGD','USD','CNY','EUR','GBP','CAD','AUD','JPY','KRW'));
alter table public.circles alter column currency set default 'SGD';

create index if not exists expenses_circle_idx on public.expenses (circle_id, created_at);

create table if not exists public.expense_shares (
  expense_id  uuid not null references public.expenses(id) on delete cascade,
  circle_id   uuid not null references public.circles(id) on delete cascade,
  member_id   uuid not null references public.members(id),
  share       bigint not null check (share > 0),
  primary key (expense_id, member_id)
);

-- ---------------------------------------------------------------- helpers

create or replace function public.is_member(p_circle uuid)
returns boolean
language sql stable security definer
set search_path = public
as $$
  select exists (
    select 1 from public.members
    where circle_id = p_circle and user_id = auth.uid()
  );
$$;

-- ---------------------------------------------------------------- row level security

alter table public.circles        enable row level security;
alter table public.members        enable row level security;
alter table public.expenses       enable row level security;
alter table public.expense_shares enable row level security;

revoke all on public.circles, public.members, public.expenses, public.expense_shares
  from anon, authenticated;

grant select                 on public.circles        to authenticated;
grant select, insert, delete on public.members        to authenticated;
grant select, delete         on public.expenses       to authenticated;
grant select                 on public.expense_shares to authenticated;

drop policy if exists circles_select on public.circles;
create policy circles_select on public.circles
  for select to authenticated using (public.is_member(id));

drop policy if exists members_select on public.members;
create policy members_select on public.members
  for select to authenticated using (public.is_member(circle_id));

-- Members may add not-yet-joined friends (user_id stays null) to their own circles.
drop policy if exists members_insert on public.members;
create policy members_insert on public.members
  for insert to authenticated
  with check (public.is_member(circle_id) and user_id is null);

-- Only not-yet-joined friends can be removed (and only if no expense references them).
drop policy if exists members_delete on public.members;
create policy members_delete on public.members
  for delete to authenticated
  using (public.is_member(circle_id) and user_id is null);

drop policy if exists expenses_select on public.expenses;
create policy expenses_select on public.expenses
  for select to authenticated using (public.is_member(circle_id));

drop policy if exists expenses_delete on public.expenses;
create policy expenses_delete on public.expenses
  for delete to authenticated using (public.is_member(circle_id));

drop policy if exists shares_select on public.expense_shares;
create policy shares_select on public.expense_shares
  for select to authenticated using (public.is_member(circle_id));

-- ---------------------------------------------------------------- RPC functions
-- Circles and expenses are created only through these, so the rules below can't be skipped.

-- Create a circle, with a random 6-character PIN, and join it as the first cat.
create or replace function public.create_circle(
  p_name text, p_currency text, p_member_name text, p_emoji text
) returns uuid
language plpgsql security definer
set search_path = public
as $$
declare
  v_uid      uuid := auth.uid();
  v_alphabet constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; -- 32 chars, no I/O/0/1
  v_bytes    bytea;
  v_code     text;
  v_id       uuid;
begin
  if v_uid is null then raise exception 'Please sign in first'; end if;

  loop
    v_bytes := decode(replace(gen_random_uuid()::text, '-', ''), 'hex');
    v_code := '';
    for i in 0..5 loop
      v_code := v_code || substr(v_alphabet, (get_byte(v_bytes, i) % 32) + 1, 1);
    end loop;
    exit when not exists (select 1 from public.circles where join_code = v_code);
  end loop;

  insert into public.circles (name, currency, join_code, created_by)
  values (trim(p_name), p_currency, v_code, v_uid)
  returning id into v_id;

  insert into public.members (circle_id, user_id, name, emoji)
  values (v_id, v_uid, trim(p_member_name), coalesce(nullif(p_emoji, ''), '🐱'));

  return v_id;
end;
$$;

-- Look up a circle by PIN: its name and the cats nobody has claimed yet.
create or replace function public.preview_circle(p_code text)
returns jsonb
language plpgsql security definer
set search_path = public
as $$
declare
  c public.circles%rowtype;
begin
  if auth.uid() is null then raise exception 'Please sign in first'; end if;

  select * into c from public.circles where join_code = upper(trim(p_code));
  if not found then raise exception 'No circle found with that PIN'; end if;

  return jsonb_build_object(
    'id', c.id,
    'name', c.name,
    'already_member', exists (
      select 1 from public.members where circle_id = c.id and user_id = auth.uid()
    ),
    'free_members', coalesce((
      select jsonb_agg(jsonb_build_object('id', m.id, 'name', m.name, 'emoji', m.emoji)
                       order by m.created_at)
      from public.members m
      where m.circle_id = c.id and m.user_id is null
    ), '[]'::jsonb)
  );
end;
$$;

-- Join a circle with its PIN, either claiming an existing unclaimed cat or as a new one.
create or replace function public.join_circle(
  p_code text, p_member_id uuid, p_name text, p_emoji text
) returns uuid
language plpgsql security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  c     public.circles%rowtype;
begin
  if v_uid is null then raise exception 'Please sign in first'; end if;

  select * into c from public.circles where join_code = upper(trim(p_code));
  if not found then raise exception 'No circle found with that PIN'; end if;

  if exists (select 1 from public.members where circle_id = c.id and user_id = v_uid) then
    return c.id; -- already in
  end if;

  if p_member_id is not null then
    update public.members set user_id = v_uid
    where id = p_member_id and circle_id = c.id and user_id is null;
    if not found then raise exception 'That cat was just claimed by someone else'; end if;
  else
    insert into public.members (circle_id, user_id, name, emoji)
    values (c.id, v_uid, trim(p_name), coalesce(nullif(p_emoji, ''), '🐱'));
  end if;

  return c.id;
end;
$$;

-- Add an expense and its shares atomically. p_shares is {"<member uuid>": <minor units>, ...}.
create or replace function public.add_expense(
  p_circle uuid, p_description text, p_amount bigint, p_payer uuid, p_shares jsonb
) returns uuid
language plpgsql security definer
set search_path = public
as $$
declare
  v_id  uuid;
  v_sum bigint := 0;
  r     record;
begin
  if not public.is_member(p_circle) then
    raise exception 'You are not a member of this circle';
  end if;
  if not exists (select 1 from public.members where id = p_payer and circle_id = p_circle) then
    raise exception 'The payer is not in this circle';
  end if;
  if p_shares is null or jsonb_typeof(p_shares) <> 'object' or p_shares = '{}'::jsonb then
    raise exception 'Pick at least one cat to share the expense';
  end if;

  for r in select key, value from jsonb_each_text(p_shares) loop
    if not exists (select 1 from public.members where id = r.key::uuid and circle_id = p_circle) then
      raise exception 'A sharer is not in this circle';
    end if;
    v_sum := v_sum + r.value::bigint;
  end loop;
  if v_sum <> p_amount then
    raise exception 'The shares must add up to the total';
  end if;

  insert into public.expenses (circle_id, description, amount, payer_id, created_by)
  values (p_circle, trim(p_description), p_amount, p_payer, auth.uid())
  returning id into v_id;

  insert into public.expense_shares (expense_id, circle_id, member_id, share)
  select v_id, p_circle, key::uuid, value::bigint from jsonb_each_text(p_shares);

  return v_id;
end;
$$;

revoke execute on function
  public.is_member(uuid),
  public.create_circle(text, text, text, text),
  public.preview_circle(text),
  public.join_circle(text, uuid, text, text),
  public.add_expense(uuid, text, bigint, uuid, jsonb)
from public, anon;

grant execute on function
  public.is_member(uuid),
  public.create_circle(text, text, text, text),
  public.preview_circle(text),
  public.join_circle(text, uuid, text, text),
  public.add_expense(uuid, text, bigint, uuid, jsonb)
to authenticated;

-- ---------------------------------------------------------------- realtime
-- So everyone's screen updates when a friend adds an expense.
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    begin alter publication supabase_realtime add table public.members;        exception when duplicate_object then null; end;
    begin alter publication supabase_realtime add table public.expenses;       exception when duplicate_object then null; end;
    begin alter publication supabase_realtime add table public.expense_shares; exception when duplicate_object then null; end;
  end if;
end $$;
