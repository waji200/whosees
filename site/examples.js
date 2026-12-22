export const EXAMPLES = {
  'Notes app with six mistakes': `-- Six mistakes are hiding in here. Alice and Bob each have some rows,
-- and Carol only just signed up.

create table profiles (
  id uuid primary key references auth.users on delete cascade,
  full_name text,
  email text,
  role text not null default 'user'
);
alter table profiles enable row level security;
create policy "Profiles are viewable by everyone"
  on profiles for select using (true);
create policy "Users can update own profile"
  on profiles for update using (auth.uid() = id);

create table notes (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users default auth.uid(),
  title text not null,
  is_public boolean not null default false
);
alter table notes enable row level security;
create policy "Read own or public"
  on notes for select using (auth.uid() = user_id or is_public);
create policy "Write own"
  on notes for all to authenticated using (auth.uid() = user_id);

create table messages (
  id bigserial primary key,
  sender_id uuid not null references auth.users,
  receiver_id uuid not null references auth.users,
  body text not null
);
alter table messages enable row level security;
create policy "Signed in users can read"
  on messages for select to authenticated using (true);
create policy "Send" on messages
  for insert to authenticated with check (true);

create table invoices (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users,
  customer text not null,
  amount numeric(10,2) not null check (amount > 0)
);

create view invoice_totals as
  select user_id, sum(amount) as total from invoices group by user_id;
`,
  'Teams, where anyone can join': `-- Every table has policies and they look right.
-- Carol was never invited to anything. See what she can do.

create table teams (
  id uuid primary key default gen_random_uuid(),
  name text not null
);
create table team_members (
  team_id uuid references teams on delete cascade,
  user_id uuid references auth.users on delete cascade,
  role text not null default 'member' check (role in ('member', 'owner')),
  primary key (team_id, user_id)
);
create table projects (
  id uuid primary key default gen_random_uuid(),
  team_id uuid not null references teams on delete cascade,
  name text not null
);
alter table teams enable row level security;
alter table team_members enable row level security;
alter table projects enable row level security;

create policy "See own memberships" on team_members
  for select to authenticated using (user_id = auth.uid());
create policy "Join a team" on team_members
  for insert to authenticated with check (user_id = auth.uid());

create policy "Members see their team" on teams
  for select to authenticated using (exists (
    select 1 from team_members m where m.team_id = teams.id and m.user_id = auth.uid()));
create policy "Members work on projects" on projects
  for all to authenticated using (exists (
    select 1 from team_members m where m.team_id = projects.team_id and m.user_id = auth.uid()));
`,
  'Why is my list empty?': `-- The insert works, the update says it worked,
-- and the app shows nothing.

create table todos (
  id bigserial primary key,
  user_id uuid not null references auth.users default auth.uid(),
  task text not null,
  done boolean not null default false
);
alter table todos enable row level security;

create policy "Add own" on todos
  for insert to authenticated with check (user_id = auth.uid());
create policy "Tick off own" on todos
  for update to authenticated using (user_id = auth.uid());
`,
  'Policies that read themselves': `create table members (
  team text not null,
  user_id uuid not null references auth.users,
  primary key (team, user_id)
);
alter table members enable row level security;

create policy "See the people on my team" on members
  for select to authenticated
  using (team in (select team from members where user_id = auth.uid()));
`,
  'An admin and a shop': `-- Add people with claims of their own like this:
-- @person Dana {"app_metadata": {"role": "admin"}}

create table products (id serial primary key, name text not null, price int not null, published boolean not null default false);
create table orders (
  id serial primary key,
  customer_id uuid not null references auth.users,
  product_id int not null references products,
  paid boolean not null default false
);
alter table products enable row level security;
alter table orders enable row level security;

create policy "Published products" on products for select using (published);
create policy "Admins run the shop" on products for all to authenticated
  using ((auth.jwt() -> 'app_metadata' ->> 'role') = 'admin');
create policy "Own orders" on orders for select to authenticated using (customer_id = auth.uid());
create policy "Order" on orders for insert to authenticated with check (customer_id = auth.uid());
create policy "Admins see all orders" on orders for select to authenticated
  using ((auth.jwt() -> 'app_metadata' ->> 'role') = 'admin');

-- Your own rows work too. person('Alice') gives you her id.
insert into products (name, price, published) values ('Teapot', 40, true), ('Secret teapot', 90, false);
insert into orders (customer_id, product_id) values (person('Alice'), 1), (person('Bob'), 2);
`,
}
