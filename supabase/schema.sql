-- =====================================================================
--  ListaCasa · esquema de base de datos para Supabase
--  Pégalo entero en Supabase → SQL Editor → New query → Run.
--  Se puede ejecutar varias veces sin romper nada.
-- =====================================================================

create extension if not exists pgcrypto;

-- ---------- Tablas ----------------------------------------------------

create table if not exists public.houses (
  id          uuid primary key default gen_random_uuid(),
  name        text not null default 'Casa',
  code        text not null unique,
  created_at  timestamptz not null default now()
);

create table if not exists public.house_members (
  house_id     uuid not null references public.houses(id) on delete cascade,
  user_id      uuid not null default auth.uid(),
  display_name text not null default 'Alguien',
  joined_at    timestamptz not null default now(),
  primary key (house_id, user_id)
);

create table if not exists public.lists (
  id          uuid primary key default gen_random_uuid(),
  house_id    uuid not null references public.houses(id) on delete cascade,
  name        text not null,
  kind        text not null default 'compra' check (kind in ('compra','tareas')),
  icon        text not null default '🛒',
  position    double precision not null default 0,
  created_at  timestamptz not null default now()
);

create table if not exists public.items (
  id          uuid primary key default gen_random_uuid(),
  house_id    uuid not null references public.houses(id) on delete cascade,
  list_id     uuid not null references public.lists(id) on delete cascade,
  text        text not null,
  qty         text not null default '',
  note        text not null default '',
  done        boolean not null default false,
  done_at     timestamptz,
  done_by     text,
  added_by    text,
  photo_path  text,
  position    double precision not null default 0,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

create index if not exists items_house_idx on public.items(house_id);
create index if not exists items_list_idx  on public.items(list_id);
create index if not exists lists_house_idx on public.lists(house_id);
create index if not exists members_user_idx on public.house_members(user_id);

-- ---------- Funciones auxiliares --------------------------------------

create or replace function public.is_member(h uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.house_members where house_id = h and user_id = auth.uid());
$$;

-- Para las fotos: la ruta es "<house_id>/<archivo>.jpg"
create or replace function public.member_of_path(p text)
returns boolean language plpgsql stable security definer set search_path = public as $$
begin
  return public.is_member(split_part(p, '/', 1)::uuid);
exception when others then
  return false;
end $$;

create or replace function public.gen_house_code()
returns text language plpgsql as $$
declare
  chars text := 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  c text;
begin
  loop
    c := '';
    for i in 1..6 loop
      c := c || substr(chars, 1 + floor(random() * length(chars))::int, 1);
    end loop;
    exit when not exists (select 1 from public.houses where code = c);
  end loop;
  return c;
end $$;

-- Los artículos siempre heredan la casa de su lista
create or replace function public.items_before_write()
returns trigger language plpgsql as $$
begin
  select house_id into new.house_id from public.lists where id = new.list_id;
  new.updated_at := now();
  return new;
end $$;

drop trigger if exists items_before_write on public.items;
create trigger items_before_write
  before insert or update on public.items
  for each row execute function public.items_before_write();

-- ---------- Funciones que llama la app --------------------------------

create or replace function public.create_house(p_name text, p_display text)
returns json language plpgsql security definer set search_path = public as $$
declare h public.houses;
begin
  if auth.uid() is null then raise exception 'Sin sesión'; end if;
  insert into public.houses (name, code)
    values (coalesce(nullif(trim(p_name), ''), 'Casa'), public.gen_house_code())
    returning * into h;
  insert into public.house_members (house_id, user_id, display_name)
    values (h.id, auth.uid(), coalesce(nullif(trim(p_display), ''), 'Alguien'));
  insert into public.lists (house_id, name, kind, icon, position) values
    (h.id, 'Compra', 'compra', '🛒', 1),
    (h.id, 'Tareas', 'tareas', '🧹', 2);
  return row_to_json(h);
end $$;

create or replace function public.join_house(p_code text, p_display text)
returns json language plpgsql security definer set search_path = public as $$
declare h public.houses;
begin
  if auth.uid() is null then raise exception 'Sin sesión'; end if;
  select * into h from public.houses
    where code = upper(regexp_replace(coalesce(p_code, ''), '[^A-Za-z0-9]', '', 'g'));
  if not found then raise exception 'Código no válido'; end if;
  insert into public.house_members (house_id, user_id, display_name)
    values (h.id, auth.uid(), coalesce(nullif(trim(p_display), ''), 'Alguien'))
    on conflict (house_id, user_id) do update set display_name = excluded.display_name;
  return row_to_json(h);
end $$;

create or replace function public.leave_house(p_house uuid)
returns void language plpgsql security definer set search_path = public as $$
begin
  delete from public.house_members where house_id = p_house and user_id = auth.uid();
  -- si ya no queda nadie, se borra la casa con sus listas
  if not exists (select 1 from public.house_members where house_id = p_house) then
    delete from public.houses where id = p_house;
  end if;
end $$;

revoke all on function public.create_house(text, text) from public, anon;
revoke all on function public.join_house(text, text)   from public, anon;
revoke all on function public.leave_house(uuid)        from public, anon;
grant execute on function public.create_house(text, text) to authenticated;
grant execute on function public.join_house(text, text)   to authenticated;
grant execute on function public.leave_house(uuid)        to authenticated;

-- ---------- Permisos de acceso (los proyectos nuevos no los dan solos) ---

grant usage on schema public to authenticated;
grant select, insert, update, delete on public.houses, public.house_members, public.lists, public.items to authenticated;

-- ---------- Seguridad (RLS) -------------------------------------------
-- Solo ves y tocas las casas a las que te has unido con su código.

alter table public.houses        enable row level security;
alter table public.house_members enable row level security;
alter table public.lists         enable row level security;
alter table public.items         enable row level security;

drop policy if exists houses_select on public.houses;
drop policy if exists houses_update on public.houses;
create policy houses_select on public.houses for select to authenticated using (public.is_member(id));
create policy houses_update on public.houses for update to authenticated using (public.is_member(id)) with check (public.is_member(id));

drop policy if exists members_select on public.house_members;
drop policy if exists members_update on public.house_members;
create policy members_select on public.house_members for select to authenticated using (public.is_member(house_id));
create policy members_update on public.house_members for update to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());

drop policy if exists lists_all on public.lists;
create policy lists_all on public.lists for all to authenticated
  using (public.is_member(house_id)) with check (public.is_member(house_id));

drop policy if exists items_all on public.items;
create policy items_all on public.items for all to authenticated
  using (public.is_member(house_id)) with check (public.is_member(house_id));

-- ---------- Tiempo real -----------------------------------------------

do $$
declare t text;
begin
  foreach t in array array['houses', 'lists', 'items'] loop
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t
    ) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;

-- ---------- Fotos (Storage) -------------------------------------------

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('fotos', 'fotos', false, 5242880, array['image/jpeg', 'image/png', 'image/webp'])
on conflict (id) do nothing;

drop policy if exists fotos_select on storage.objects;
drop policy if exists fotos_insert on storage.objects;
drop policy if exists fotos_update on storage.objects;
drop policy if exists fotos_delete on storage.objects;
create policy fotos_select on storage.objects for select to authenticated
  using (bucket_id = 'fotos' and public.member_of_path(name));
create policy fotos_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'fotos' and public.member_of_path(name));
create policy fotos_update on storage.objects for update to authenticated
  using (bucket_id = 'fotos' and public.member_of_path(name));
create policy fotos_delete on storage.objects for delete to authenticated
  using (bucket_id = 'fotos' and public.member_of_path(name));
