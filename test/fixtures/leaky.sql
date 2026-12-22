create extension if not exists vector;
create table profiles (id uuid primary key references auth.users on delete cascade, full_name text, email text, role text not null default 'user', credits int not null default 10);
alter table profiles enable row level security;
create function handle_new_user() returns trigger language plpgsql security definer set search_path = '' as $$
begin insert into public.profiles (id, full_name, email) values (new.id, new.raw_user_meta_data ->> 'full_name', new.email); return new; end $$;
create trigger on_auth_user_created after insert on auth.users for each row execute function handle_new_user();
create policy "Profiles are viewable by everyone" on profiles for select using (true);
create policy "Users can update own profile" on profiles for update using (auth.uid() = id);

create table notes (id bigint generated always as identity primary key, user_id uuid not null references auth.users default auth.uid(), title text not null, is_public boolean not null default false, embedding vector(1536));
alter table notes enable row level security;
create policy "Read own or public" on notes for select using (auth.uid() = user_id or is_public);
create policy "Write own" on notes for insert to authenticated with check (auth.uid() = user_id);
create policy "Update own" on notes for update to authenticated using (auth.uid() = user_id);
create policy "Delete own" on notes for delete to authenticated using (auth.uid() = user_id);

create table invoices (id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users, customer_email text not null, amount numeric(10,2) not null check (amount > 0), status text not null default 'draft' check (status in ('draft','sent','paid')));

create table messages (id bigserial primary key, sender_id uuid references auth.users not null, receiver_id uuid references auth.users not null, body text not null);
alter table messages enable row level security;
create policy "Signed in users can read" on messages for select to authenticated using (true);
create policy "Send" on messages for insert to authenticated with check (true);

create table teams (id uuid primary key default gen_random_uuid(), name text not null);
create table team_members (team_id uuid references teams on delete cascade, user_id uuid references auth.users, role text not null default 'member', primary key (team_id, user_id));
create table projects (id uuid primary key default gen_random_uuid(), team_id uuid not null references teams on delete cascade, name text not null);
alter table teams enable row level security; alter table team_members enable row level security; alter table projects enable row level security;
create policy "members" on team_members for select to authenticated using (team_id in (select team_id from team_members where user_id = auth.uid()));
create policy "team" on projects for all to authenticated using (exists (select 1 from team_members m where m.team_id = projects.team_id and m.user_id = auth.uid()));

create table plans (id text primary key, name text not null, price int not null);
alter table plans enable row level security;
create policy "public plans" on plans for select using (true);

create table audit_log (id bigserial primary key, user_id uuid, action text);
alter table audit_log enable row level security;

create view invoice_totals as select user_id, sum(amount) as total from invoices group by user_id;

insert into storage.buckets (id, name) values ('avatars','avatars');
create policy "Own folder" on storage.objects for all to authenticated using (bucket_id = 'avatars' and (storage.foldername(name))[1] = auth.uid()::text);
