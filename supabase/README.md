# Supabase

This directory holds the local configuration for your Supabase project, migrations, functions, and synthetic E2E seed data. Commit it to version control, but leave out local CLI state such as `.temp/` and any file with secrets, like `functions/.env`.

The E2E workflow starts an isolated local Supabase stack, applies the migration files with a local-only database script, loads `seed.sql`, and serves the `server` Edge Function locally. The script refuses database URLs outside `127.0.0.1:54322/postgres`. It applies the historical notifications and protected-account schema prerequisites before their dependent migrations, then processes the rest in filename order. Since tracked migrations use family links, parent context, wallet, allergen, and pickup-slot tables before creating their base schemas, rely on an effective-student helper with no tracked definition, and omit several order columns used later, the runner supplies minimal local versions from `local-e2e-prerequisites.sql`. Production protected-account rows are omitted from the synthetic database. Legacy permissions migrations reference functions and views absent from tracked history, so grants, revokes, and search-path changes are applied only when the target object exists. This also avoids relying on duplicate migration version prefixes already present in the repository; those filenames are left unchanged so hosted migration history is not rewritten.

To prepare local E2E data manually, run `supabase start`, export the `DB_URL` from `supabase status --output env` as `SUPABASE_LOCAL_DB_URL`, then run `pnpm e2e:local:prepare`. The seed contains synthetic records only.

Run `supabase --help` to see what the CLI can do, or read the [local development guide](https://supabase.com/docs/guides/local-development).

[Supabase](https://supabase.com) is an open source Postgres development platform.
