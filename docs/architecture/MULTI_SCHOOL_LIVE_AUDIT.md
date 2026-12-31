# Ritena — multi-school preparation and security review

**Change scope:** local-first planning only. No production schema, rows, roles, secrets, or policies were changed. This public document contains no production catalog snapshot, object names, project identifiers, credentials, or row data.

## Cost and safety constraints

- No paid Supabase branch, new project, add-on, or subscription is used.
- The proposed Supabase staging branch was not created. Its quoted hourly cost would exceed the user's US$1 cumulative budget after a few days.
- Production is inspected only through catalog/read-only queries.
- Multi-tenant DDL and RLS changes remain blocked until they can be tested in a local PostgreSQL/Supabase environment with synthetic data.
- Never use production users, orders, wallet balances, or school records as fixtures.

## Audit handling

Refresh catalog metadata only in an approved, access-controlled environment by running `supabase/audits/multi_school_preflight.sql`. Do not paste raw production results into pull requests, issues, CI logs, or other public artifacts.

The preflight is read-only. Its output can still reveal useful information to an attacker, so treat it as sensitive.

## Security review checklist

Review findings from the database security and performance advisors privately before making changes:

- Verify every privileged RPC's authorization guard, fixed safe `search_path`, and minimum required EXECUTE grants.
- Treat RLS-enabled tables without policies as intentionally inaccessible until every direct and indirect access path is confirmed. Do not add permissive policies just to silence an advisor.
- Check the combined semantics of permissive policies before consolidating them.
- Verify Edge Functions enforce authorization themselves when gateway JWT verification is disabled. Regression-test manual bearer-token, administrator, and install-token checks; never expose install tokens in logs or responses.
- A finding is a review lead, not proof of exploitability. Confirm the actual access path and impact privately.

## Provisional ownership model

Classify each data entity as school-owned, global identity, platform infrastructure, or hybrid. This is a design exercise, not an authorization decision. Validate it against foreign keys, triggers, RPCs, storage objects, and business workflows before adding tenant keys.

Keep global identity separate from school membership and roles. Some infrastructure and audit records may need a nullable school scope; parent/student identity links may be global while permissions remain school-scoped. Make each decision explicit and validate it against the real schema in the controlled environment.

## Required design safeguards

- One school = one tenant for the first release.
- Keep `profiles.id` global and add explicit school memberships; never authorize from client-selected school context or editable user metadata.
- School membership must be validated server-side using `auth.uid()` and an active membership record.
- Every school-owned table must carry `school_id`; INSERT policies use `WITH CHECK`; UPDATE policies use both `USING` and `WITH CHECK`.
- Add composite uniqueness/FKs for tenant-owned references, e.g. child rows reference both `school_id` and parent id.
- Scope views, RPCs, triggers, Realtime filters, Storage policies, Edge Functions, exports, and cache keys.
- Review every SECURITY DEFINER function for internal authorization, fixed safe search_path, and exact EXECUTE grants.
- Never assume `TO authenticated` is tenant authorization.
- Never rely on `raw_user_meta_data` for permissions.
- Backfill the existing school only after a verified backup and row-count/referential-integrity checks.

## Free local implementation path

1. Use a local Supabase CLI/PostgreSQL stack with synthetic schools and users only. Confirm the CLI/Docker prerequisites locally before running it.
2. Build the schools and memberships foundation as a new migration generated with the installed Supabase CLI, not by hand-inventing a migration version.
3. Add two synthetic schools and at least two synthetic users per school in local fixtures.
4. Test SELECT, INSERT, UPDATE, DELETE, cross-school foreign keys, RPCs, views, Storage, and Realtime under each user context.
5. Run the full existing migration chain locally before adding a tenant migration. If the current repository lacks a Supabase CLI config or cannot boot locally, repair that local setup first; do not fall back to a paid cloud branch.
6. Run advisors, tests, typecheck, lint, and build. Keep the tenant migration unmerged until all tests pass.
7. Only then prepare a separate, reviewed production rollout plan with backup/restore and phased backfill. Production rollout is not part of this PR.

## Audit artifact

Run `supabase/audits/multi_school_preflight.sql` against the intended database to refresh catalog metadata. It is SELECT-only and does not modify schema or data.
