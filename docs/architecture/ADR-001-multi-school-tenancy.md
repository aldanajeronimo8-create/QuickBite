# ADR-001: Multi-school tenancy architecture

- Status: Proposed
- Date: 2026-12-31
- Scope: Architecture decision only; no production schema or data changes in this PR.

## Context

Ritena currently runs as a single-school cafeteria application for Colegio Bilingüe Maximino Poitiers. The live Supabase schema contains 51 public tables, all with RLS enabled and 102 policies, but no canonical `schools`, `school_id`, `tenant_id`, or school-membership model. Operational data such as products, orders, profiles, academic sections, grades and courses is therefore not yet isolated by school. RLS being enabled is not equivalent to tenant isolation.

The existing production database has live records (including profiles, orders, products and academic structure). A multi-school rollout must preserve these records and the current school experience. Directly applying a broad schema migration to production before the application is tenant-aware would be unsafe.

## Decision

### 1. Tenant boundary

Use **one school as one tenant** for the first multi-school release. Introduce a canonical `public.schools` table. Do not introduce a separate `tenants` + `organizations` hierarchy until there is a concrete requirement for a school group, district, or operator that owns multiple schools.

A school record should include:
- UUID primary key
- unique, normalized slug
- display name and legal/registered name where needed
- status (provisioning, active, suspended, archived)
- timezone (default `America/Bogota`)
- currency (default `COP`)
- brand configuration (validated JSON, not executable content)
- created/updated timestamps

### 2. Identity and membership

Keep `profiles.id` as the global identity key tied to `auth.users.id`. Do not duplicate a person account per school.

Add `public.school_memberships` with `school_id`, `user_id`, tenant-scoped role, active status and timestamps. A user may belong to more than one school; the application selects an active school context, but that selection is never authorization by itself.

The server/database must validate every selected school against an active membership. Tenant roles must be read from membership records, not client state, profile metadata, or user-editable `raw_user_meta_data`. Platform super-admin access remains a separate, narrowly granted platform-level capability and must not be inferred from a school role.

### 3. Data ownership

Add non-null `school_id` to every school-owned operational table. Initial ownership classification:

- School-owned: products, categories, orders, order_items (directly or through a composite FK), inventory_movements, product nutrition/allergens/reviews, pickup/recess schedules and targets, menu items, wallet accounts/transactions/top-ups, student spending/dietary/ingredient controls, family links/codes, notifications, cancellation requests, waitlists, loyalty records/settings/rewards, daily summaries, reports, school-level automation and school-level audit/health data.
- Academic structure: academic_sections, academic_grades and academic_courses are school-owned; enforce same-school parent-child relationships.
- Identity/global: profiles remain global; school memberships link identities to schools.
- Platform-global: platform configuration and platform-super-admin records remain outside school scope. Any existing global table must be explicitly justified in the data classification before release.

Avoid silently treating a currently global table as tenant-scoped or vice versa. The implementation PR must include a complete table-by-table classification of all current public tables.

### 4. Database enforcement

RLS is the security boundary; client filters are only a usability optimization.

- Every school-owned table gets RLS policies for the appropriate operation and role.
- Policies validate both `school_id` and an active membership using `auth.uid()`.
- INSERT uses `WITH CHECK`; UPDATE uses both `USING` and `WITH CHECK`, preventing reassignment to another school.
- A school member can never gain access by supplying a different `school_id`.
- Use composite uniqueness and foreign keys such as `UNIQUE (school_id, id)` and `FOREIGN KEY (school_id, product_id) REFERENCES products(school_id, id)` to prevent cross-school references even if application code is defective.
- Keep SECURITY DEFINER functions to the minimum required. Pin a safe `search_path`, revoke default PUBLIC/anon execution, grant only to intended roles, validate `auth.uid()` and school membership inside the function, and avoid exposing privileged helpers in the API schema.
- Views over tenant-owned data must use `security_invoker = true` (Postgres 15+) or be placed behind equivalent access controls.
- Do not use `profiles.role` or user-editable JWT metadata as the source of tenant authorization.

### 5. Safe expand/backfill/contract rollout

Implement in separately reviewable slices:

1. **Inventory and baseline:** produce a complete ownership map of all public tables, views, RPCs, triggers, storage buckets and Edge Functions. Capture row counts and current policy/function grants. No data mutation.
2. **Expand:** create `schools` and `school_memberships`; add nullable `school_id` columns and supporting indexes/constraints as NOT VALID where appropriate. Do not change application behavior yet.
3. **Backfill:** create one school for the current Maximino Poitiers deployment; associate existing profiles and all existing school-owned rows with it. Backfill in dependency order and verify there are no null owners or cross-school foreign-key references.
4. **Dual enforcement:** deploy membership helpers and RLS policies while the app still uses the existing single-school context. Test with two synthetic schools and users; no production user should be able to query or mutate the other school's records.
5. **Application cutover:** resolve school context from a validated membership, scope every query/RPC/realtime subscription/storage path, and remove assumptions that there is only one school.
6. **Contract:** only after all app and integrations are migrated, make `school_id` NOT NULL, enforce composite foreign keys, remove legacy single-school policies/RPCs and retire fallback paths.

Each migration must be reversible where possible, idempotent where safe, and accompanied by a forward-recovery plan for data backfill. Never reset, truncate, or reseed existing production data to make tenant tests pass.

## Required acceptance criteria for implementation

- A complete ownership classification covers every public table, view, RPC, trigger, storage bucket and Edge Function.
- Two synthetic schools and at least two users per school are created in isolated staging only.
- School A cannot SELECT, INSERT, UPDATE, DELETE, or reference School B data through the Data API, RPCs, views, realtime, storage, or application routes.
- Cross-school FK attempts fail at the database layer.
- Changing the selected school without a membership is rejected.
- A user's legitimate memberships can be switched without mixing cached queries, subscriptions, cart, wallet or order context.
- Existing Maximino Poitiers users, products, orders, wallet and academic data remain intact and scoped to the seeded school.
- All RLS tests, typecheck, lint, unit/integration tests, build and E2E pass against isolated staging before production rollout.
- Supabase security advisors show no unresolved tenant-isolation or privileged-function finding.

## Explicit non-goals for this ADR

- No production database migration.
- No live row backfill.
- No changes to existing auth roles or protected admin accounts.
- No tenant UI, billing, custom domains or per-school SSO.
- No production deployment.

## Risks and safeguards

- **Cross-tenant leakage:** enforce at RLS, composite FKs, RPC and storage policy layers; verify with negative tests.
- **Legacy function bypass:** inventory every SECURITY DEFINER function and every RPC grant before cutover; update or revoke each path explicitly.
- **Data loss during backfill:** take/verify a restorable backup, use transactional batches where feasible, preserve row counts and checksums, and stop on any orphan.
- **Single-school regression:** seed the current school and verify the existing login, ordering, payment, wallet, menu, recess and admin workflows before enabling a second school.
- **Stale active-school context:** validate membership on every server/database request; never rely solely on local storage or client state.

## Immediate next implementation slice

Build the inventory artifact from the live schema and repository, then prepare a staging-only migration for the schools/memberships foundation and a two-school RLS test suite. Do not apply that migration to production as part of the initial implementation PR.
