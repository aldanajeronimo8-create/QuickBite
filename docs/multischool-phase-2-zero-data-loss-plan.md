# Multi-school phase 2 — zero-data-loss migration plan

**Status:** design only; no production DDL or data changes authorized by this document.
**Branch:** `codex/multischool-foundation`
**Prerequisite:** PR #105 foundation and local two-school RLS tests must pass before implementation.

## Production baseline verified read-only (2027-01-01)

- `public` contains 55 application tables; all 55 have RLS enabled.
- No existing application table has a `school_id` column.
- The live database does not yet contain `schools` or `school_memberships`; those tables exist only in the proposed migration branch.
- 102 policies exist across the current public schema. Seven policy definitions include `anon` in their role target; these are currently public-read surfaces (academic structure, categories, active rewards, pickup slots and approved reviews), not tenant boundaries.
- 170 public `SECURITY DEFINER` functions exist. Three are executable by `anon`; 84 are executable by `authenticated`. This is an inventory count, not a vulnerability count.
- No data rows were exported or modified during this inspection.

## Non-negotiable safety invariants

1. Do not assign legacy rows to a school based on guesswork, a global default, or a client-supplied `school_id`.
2. Do not change or delete existing production rows during the schema-expansion phase.
3. Keep current policies and application behavior active while nullable columns and new constraints are introduced.
4. A child row's school must be derived from its authoritative parent or validated against the same school in the database.
5. Keep global user identity in `profiles` / `auth.users`; a person may have memberships in multiple schools.
6. Do not drop existing unique constraints, foreign keys, RPCs, or RLS policies until replacement behavior has passed local tests and data reconciliation.
7. Never use `service_role` from a browser. Tenant provisioning and backfill must run through reviewed server-side or migration-only paths.
8. Do not create a hosted Supabase branch or staging project; local Supabase and CI are the validation environments.

## Phase 2A — confirm ownership and legacy mapping (read-only)

Before writing migration SQL:

- Obtain an explicit business decision for the initial school represented by the current single-school dataset.
- Identify which records are platform-global, school-owned, user-owned, or child-of-parent-owned.
- Produce a deterministic mapping specification for every school-owned parent table and every table with no FK path.
- Reconcile ambiguous, orphaned, and cross-reference rows into an exception report. Do not silently assign them.
- Review singleton/global configuration and global identity uniqueness separately.

High-risk ownership decisions that must be resolved:

- `profiles` stays global identity; memberships carry school access.
- Academic sections, grades and courses become school-owned; profile and recess references must resolve to the same school.
- Categories/products/catalog data are school-owned; product children inherit the product's school.
- Orders are school-owned; order items, payments, cancellation, notification, wallet and loyalty references must be constrained to the order's school.
- Family links and wellbeing/consent records must be school-scoped; global parent/student links alone must not grant cross-school access.
- Wallets need a reviewed `(school_id,user_id)` identity model. Existing primary key `user_id` cannot simply be replaced until all references and API contracts are mapped.
- Decide which preferences are global (e.g. theme) versus per-school (e.g. operational notifications/favorites).
- Keep platform secrets, protected-admin controls, and platform health configuration outside school-level access.

## Phase 2B — additive nullable columns

For each school-owned parent table:

1. Add nullable `school_id UUID` with no default and no immediate `NOT NULL`.
2. Add an index suitable for school-scoped reads and joins.
3. Add a foreign key to `schools(id)` as `NOT VALID` where PostgreSQL supports it, then validate after the referenced rows are confirmed.
4. Keep the old primary/unique/FK constraints and all current RLS policies.
5. Deploy server-side dual-write logic that derives the school from a verified membership and parent record; reject conflicting school identifiers.
6. Add temporary monitoring for new rows with missing or inconsistent tenant identity.

Do not add `DEFAULT <school uuid>` to any legacy table. Do not use a bulk update until Phase 2A's mapping report has been approved.

## Phase 2C — backfill in controlled batches

- Backfill only from the approved deterministic mapping, using stable primary keys and bounded batches.
- Record the mapping source and reconciliation counts; do not copy personal data into logs.
- Make each batch idempotent and restartable.
- Before and after each batch, compare source counts, updated counts, unresolved counts and duplicate/reference counts.
- For children, derive `school_id` through the parent relation; never independently guess it.
- Stop on any mismatch. Preserve the previous batch and investigate; do not run a compensating delete.
- Keep a verified database backup and restore rehearsal before the first production backfill.

## Phase 2D — enforce same-school relationships

After all parent and child rows have validated school assignments:

- Add unique keys such as `(school_id,id)` to parent tables where needed for composite references.
- Add composite foreign keys from children to parent keys using both `school_id` and parent ID.
- Validate each composite FK before removing any legacy FK.
- Preserve current `ON DELETE` semantics (CASCADE, SET NULL, RESTRICT, NO ACTION) exactly unless a separate approved change says otherwise.
- Resolve global uniqueness decisions individually: wallet accounts, academic names, categories, parent active-student context, order number, pickup code and idempotency keys.
- Do not relax global uniqueness until collision checks and application compatibility tests pass.

## Phase 2E — tenant-aware authorization

- Add school-membership predicates to RLS on every school-owned parent table.
- Retain ownership predicates (user ID, linked parent, order ownership) as additional restrictions; school membership must not replace them.
- For UPDATE, use both `USING` and `WITH CHECK`; prevent changing a row's school to another tenant.
- Scope every SECURITY DEFINER RPC by actor, target row and school. A global `is_admin()` check is not a school-admin authorization check.
- Review views with `security_invoker = true` where supported, Realtime publication membership, Storage object policies, and Edge Function route authorization.
- Replace the anonymous family-code validity oracle only after the registration flow has been migrated and tested; do not break parent registration by simply revoking its current RPC.

## Phase 2F — verification gates before NOT NULL or cutover

All checks must run against local Supabase with at least two schools and synthetic identities:

- No unmapped school-owned rows remain.
- No child-parent school mismatch exists.
- No cross-school SELECT, INSERT, UPDATE, DELETE, RPC, Realtime or Storage access succeeds.
- A user with memberships in two schools sees only the selected school's records and can switch context without cross-tenant leakage.
- A user with no active membership is denied.
- Anonymous catalog reads expose only intentionally public data.
- Checkout, payment approval, stock, wallet, loyalty, parent/student linking, academic assignment, exports and notifications retain existing behavior.
- Migration replay from an empty local database succeeds.
- Upgrade from a production-like legacy snapshot succeeds without changing row counts or business values.
- Backup restore rehearsal and post-backfill reconciliation pass.

Only after every gate passes may a separate reviewed migration set required `school_id` columns to `NOT NULL`, switch application reads to tenant-scoped paths, and retire legacy policies/constraints in a later release.

## Rollback strategy

- Before cutover, rollback application dual-write/read flags while retaining additive columns and backfilled values.
- Do not drop columns or delete tenant assignments during rollback.
- Revert only newly added policies/constraints after proving old application paths still work.
- For a failed backfill, stop and resume idempotently from the approved mapping; do not restore by deleting rows.
- Any destructive cleanup requires a separately reviewed backup, reconciliation report and explicit approval.

## Current blockers / open decisions

1. Confirm which school the existing production dataset belongs to and whether every current operational record belongs to that school.
2. Approve the ownership map for ambiguous tables and global-versus-school configuration.
3. Design wallet key compatibility before changing its current user-only primary key.
4. Migrate `ParentRegisterPage` away from anonymous `validate_student_link_code(text)` validity checks without breaking the registration flow.
5. Complete the current CI E2E run and keep PR #105 draft until all checks are green.

**This plan intentionally creates no migration and makes no live database changes.**
