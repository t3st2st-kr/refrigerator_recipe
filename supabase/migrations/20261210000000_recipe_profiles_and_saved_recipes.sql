-- Fridge recipe app (Step 3): user profiles + saved recipes.
-- Does NOT touch any pre-existing objects (e.g. public.todos).

-- ---------- profiles (1:1 with auth.users) ----------
create table public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  nickname text not null check (char_length(nickname) between 2 and 20),
  default_servings int not null default 2 check (default_servings between 1 and 6),
  preferred_max_time int default 30 check (preferred_max_time in (15, 30, 60)), -- null = no limit
  excluded_ingredients text[] not null default '{}'
    check (cardinality(excluded_ingredients) <= 20 and char_length(array_to_string(excluded_ingredients, ',')) <= 700),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- ---------- saved recipes ----------
create table public.saved_recipes (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  title text not null check (char_length(title) between 1 and 60),
  summary text not null default '' check (char_length(summary) <= 200),
  servings int not null check (servings between 1 and 20),
  cook_time_min int not null check (cook_time_min between 1 and 600),
  difficulty text not null check (difficulty in ('쉬움', '보통', '어려움')),
  ingredients jsonb not null check (jsonb_typeof(ingredients) = 'array' and octet_length(ingredients::text) <= 20000),
  steps jsonb not null check (jsonb_typeof(steps) = 'array' and octet_length(steps::text) <= 30000),
  tips text not null default '' check (char_length(tips) <= 300),
  source_ingredients jsonb not null default '[]'
    check (jsonb_typeof(source_ingredients) = 'array' and octet_length(source_ingredients::text) <= 10000),
  search_text text not null default '' check (char_length(search_text) <= 2000), -- title + ingredient names
  fingerprint text not null check (fingerprint ~ '^[0-9a-f]{64}$'),
  schema_version int not null default 1,
  created_at timestamptz not null default now(),
  unique (user_id, fingerprint)
);
create index saved_recipes_user_created_idx on public.saved_recipes (user_id, created_at desc);

-- ---------- triggers ----------
-- Create a profile row when a user signs up. Must never make signup fail.
create function public.recipe_handle_new_user() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  nick text := btrim(coalesce(new.raw_user_meta_data ->> 'nickname', ''));
begin
  if char_length(nick) < 2 then nick := '사용자'; end if;
  insert into public.profiles (id, nickname) values (new.id, left(nick, 20))
  on conflict (id) do nothing;
  return new;
end $$;
revoke execute on function public.recipe_handle_new_user() from public, anon, authenticated;

create trigger recipe_on_auth_user_created
  after insert on auth.users
  for each row execute function public.recipe_handle_new_user();

create function public.recipe_touch_updated_at() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.updated_at := now();
  return new;
end $$;
revoke execute on function public.recipe_touch_updated_at() from public, anon, authenticated;

create trigger profiles_touch_updated_at
  before update on public.profiles
  for each row execute function public.recipe_touch_updated_at();

-- At most 200 saved recipes per user.
create function public.recipe_enforce_saved_limit() returns trigger
language plpgsql set search_path = '' as $$
begin
  if (select count(*) from public.saved_recipes where user_id = new.user_id) >= 200 then
    raise exception 'SAVED_LIMIT' using errcode = 'P0001';
  end if;
  return new;
end $$;
revoke execute on function public.recipe_enforce_saved_limit() from public, anon, authenticated;

create trigger saved_recipes_limit
  before insert on public.saved_recipes
  for each row execute function public.recipe_enforce_saved_limit();

-- ---------- privileges ----------
revoke all on public.profiles, public.saved_recipes from anon, authenticated;
grant select on public.profiles to authenticated;
grant update (nickname, default_servings, preferred_max_time, excluded_ingredients) on public.profiles to authenticated;
grant select, insert, delete on public.saved_recipes to authenticated;

-- ---------- row level security ----------
alter table public.profiles enable row level security;
alter table public.saved_recipes enable row level security;

create policy "own profile read" on public.profiles
  for select to authenticated using (id = (select auth.uid()));
create policy "own profile update" on public.profiles
  for update to authenticated using (id = (select auth.uid())) with check (id = (select auth.uid()));

create policy "own recipes read" on public.saved_recipes
  for select to authenticated using (user_id = (select auth.uid()));
create policy "own recipes insert" on public.saved_recipes
  for insert to authenticated with check (user_id = (select auth.uid()));
create policy "own recipes delete" on public.saved_recipes
  for delete to authenticated using (user_id = (select auth.uid()));
