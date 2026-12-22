# whosees

**See what every user can read, change and delete in your Supabase app.**

![The whosees page: SQL on the left, and on the right a table for each of your tables showing which rows a stranger, Alice, Bob and Carol can read, change and delete](assets/screenshot.png)

[Try it in your browser](https://waji200.github.io/whosees/), or run it on your migrations:

```sh
npx github:waji200/whosees
```

It builds your database in a throwaway Postgres on your machine, gives Alice and Bob a few rows each, signs Carol up a minute ago, and then tries everything as each of them and as someone who never signed in. No Docker, no connection string, and nothing you type leaves your computer.

## What it finds

By trying, not by reading your policies:

- tables, views and storage folders that strangers can read
- people changing or deleting rows that aren't theirs
- people adding rows in someone else's name, or joining a team nobody invited them to
- **people making themselves admin.** "Users can update their own profile" also covers the `role` and `credits` columns
- policies that read their own table and break every request
- update policies that silently do nothing, because nobody can read the row
- a sign-up trigger that fails

Each finding comes with the policy that allows it, the statement that worked, and usually the SQL that fixes it.

```
  team_members              Anyone   Alice    Bob      Carol
  member                    ···      R··      ···      ···
  member                    ···      ···      R··      ···

  Open to the wrong people

  ● Carol can join "Alice's team 1" without an invitation
    The policy for adding rows to team_members checks who is being added, not whether they were
    invited.
    Allowed by: "Join a team"
```

## In CI

```yaml
- run: npx --yes github:waji200/whosees --strict
```

`--strict` fails the run when something is open to the wrong people. `--json` gives you everything, for tests of your own.

## Your own people and rows

Both go into the SQL. Add a person as a comment, with whatever is in their token:

```sql
-- @person Dana {"app_metadata": {"role": "admin"}}
```

If you insert rows into a table yourself, whosees uses those instead of making some up. `person('Alice')` is her user id. `supabase/seed.sql` is read when it exists.

Starting from a live project? `npx supabase db dump -f schema.sql` writes its schema to a file, without the data. Then `npx github:waji200/whosees schema.sql`.

## Good to know

- **It tests your SQL, not your live project.** If someone changed a policy in the dashboard, dump the schema first.
- New tables stopped being reachable through the API by default on 30 October 2026. whosees goes by your SQL to tell which rule your project follows, prints which one it picked, and `--grants` overrides it.
- The Postgres inside is [PGlite](https://pglite.dev), version 19. Supabase runs an older one. Extensions it doesn't have, like `vector` and `pg_cron`, are replaced by stand-ins, and any statement that didn't run is listed.
- Rows are made up, up to four per person and table. A rule that depends on a value nobody has won't be tried until you add a row with it.
- Functions are listed when anyone can call them and they skip your policies. They aren't called.
- Supabase has an [RLS tester](https://supabase.com/changelog/45233-feature-preview-rls-tester) in its dashboard. It runs one SELECT at a time on your real data, so the two go well together.

## Use it from code

```js
import { PGlite } from '@electric-sql/pglite'
import { look } from 'whosees'

const { tables, findings } = await look(await PGlite.create(), [{ name: 'schema.sql', text }])
```

Found rows that are open to the wrong people? [Hire me on Upwork](https://www.upwork.com/freelancers/~01bb8851350d60c242) to close them.

MIT © Wajahat Baig
