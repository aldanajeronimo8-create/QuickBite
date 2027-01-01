# Supabase security review — multi-school readiness

**Review type:** read-only catalog, policy, function and deployed Edge Function inspection.  
**Snapshot:** 2026-12-31.  
**Scope:** multi-school readiness and security boundaries. This is not a penetration test or a certification.

## Summary

| Area | Observed state | Assessment |
|---|---|---|
| Public tables | 55 tables; RLS enabled on all 55 | Positive baseline, but current policies are not school-aware. |
| Forced RLS | 0 of 55 public tables | Table owners can bypass RLS. Browser roles remain governed by grants/RLS; consider FORCE only after testing privileged maintenance paths. |
| Public policies | 102 | Existing predicates are user-, parent-link-, or global-admin-based; none establishes school membership isolation today. |
| Public SECURITY DEFINER functions | 170 | Large privileged surface; requires a staged body-level review. |
| Security Advisor: anonymous SECURITY DEFINER | 3 findings | One is an exposed code-validation oracle; two appear to serve auth/pre-request plumbing and need compatibility-aware handling. |
| Security Advisor: authenticated SECURITY DEFINER | 84 findings | Not automatically vulnerabilities. Review each body for actor, target, tenant, input, and search-path checks. |
| Storage | 0 buckets and 0 `storage.objects` policies returned | No active bucket-based school asset surface was found in this snapshot. Re-inventory before enabling uploads. |
| Realtime | 9 public tables | Current publication is not tenant-scoped by schema design. RLS must be tenant-aware before multi-school records are published. |
| Edge Functions | 3 deployed; all report `verify_jwt=false` | Each must perform explicit authentication/authorization itself. Do not enable/disable JWT verification blindly. |

## Anonymous-callable SECURITY DEFINER findings

### `public.can_use_protected_account()`

The body requires `auth.uid() IS NOT NULL` and checks the protected-account app-metadata flag. This appears intentionally callable through the client auth flow and does not return account data. Keep under review; do not revoke without checking callers.

### `public.db_pre_request()`

This function reads PostgREST request metadata and rate-limits write requests by IP, authenticated actor and route. It does not return protected data. Its anonymous execution is required by the active PostgREST pre-request hook: the database role setting `authenticator.pgrst.db_pre_request=public.db_pre_request` was confirmed in the live catalog. Keep its execute permission and pinned search path; revoking it could break the API-wide write guard.

### `public.validate_student_link_code(text)`

This function is callable by `anon` and returns whether a supplied active family-link code exists. That is an enumeration oracle for valid codes. The database pre-request hook rate-limits writes by IP/actor/route to 300 requests per five-minute bucket, but this is not a sufficient proof of resistance to code enumeration. Code entropy, generation, expiration and any upstream controls still need verification. Recommended remediation is to remove the public boolean oracle from the registration flow, keep the authoritative code check inside the authenticated `link_parent_to_student` transaction, and add per-account/IP attempt controls on the replacement flow. Do not revoke or change this function until its current frontend call site and local registration flow have been migrated and tested.

## Edge Function review

- `server`: gateway JWT verification is disabled, so route-level checks are essential. The inspected handlers manually validate bearer tokens for parent creation and protected first-access password changes; admin user routes use a server-side `auth.getUser(token)` lookup and verify the profile role. Health is public. Bootstrap routes use a separate install-token gate. Audit every future route against this pattern; a missing route guard would be critical.
- `protected-accounts-bootstrap`: JWT verification is disabled, but the handler rejects non-POST requests and requires `x-install-token` before forwarding to the main server. Treat the install token as a high-value secret; never put it in browser code, logs or issue comments. Its upstream is hard-coded to the current project.
- `qb-admin-migration-gate`: JWT verification is disabled. The health endpoint is public and returns configuration-presence/validation booleans; the status endpoint requires a bearer token, validates it server-side and checks an active admin profile before returning status. Keep it read-only; the inspected implementation explicitly reports that it does not execute migrations.

## RLS, Realtime and Storage implications

- Existing RLS is not equivalent to tenant isolation. For example, `is_admin()` is global and a parent link is currently not constrained to a school.
- Realtime currently publishes `categories`, `loyalty_redemptions`, `loyalty_rewards`, `loyalty_settings`, `notifications`, `order_items`, `orders`, `products`, and `profiles`. Client-side school filters are not a security boundary.
- No Storage buckets or object policies were returned. If school-specific logos, menus or documents are added, define bucket/object ownership and RLS before upload; do not rely on folder names as authorization.
- The new `schools` / `school_memberships` foundation intentionally does not retrofit existing data policies. Existing production application behavior is unchanged until a separately reviewed migration adds school ownership and converts the relevant RLS predicates.

## Priority actions

1. **P0 — Tenant boundary:** add school ownership to parent tables, enforce same-school foreign-key relationships, and add school-membership predicates to RLS. Keep user/parent ownership predicates as additional restrictions.
2. **P0 — Privileged RPC review:** inspect all 84 authenticated-callable SECURITY DEFINER functions, prioritizing account management, checkout, wallet, order state transitions, student/parent linking, and data export. Confirm every function checks caller identity and authorization for the target row/school.
3. **P1 — Family-link oracle:** review and harden `validate_student_link_code(text)` after local flow tests.
4. **P1 — Edge routes:** maintain an explicit route-to-auth matrix for every deployed Edge Function and add unauthenticated/unauthorized negative tests.
5. **P1 — Realtime and Storage:** do not publish tenant-owned tables or create school-specific buckets until their tenant RLS policies and cross-school tests pass.
6. **P2 — FORCE RLS:** assess table-by-table after testing service-role, migration, trigger and maintenance workflows; do not blanket-enable it without regression coverage.

## Safety

This review performed read-only catalog/function/Edge Function inspection. It did not change production schema, policies, functions, Storage, Realtime, Auth settings or Edge Function deployments. No paid Supabase branch or staging project was created.

## Targeted review of the remaining callable SECURITY DEFINER surface

A read-only source scan of the 84 authenticated-callable functions found 77 whose definitions contain an obvious `auth.uid()`, `auth.jwt()`, `is_admin()` or `has_role()` reference. This is only a triage heuristic, not proof that the guard is correct. Seven functions did not contain one of those obvious markers and were inspected separately:

- `get_order_window_status(uuid)`: returns pickup-slot details and order counts, with no explicit actor check. It may be intentionally readable to signed-in users, but its counts are global today and would aggregate across schools after tenancy is introduced. Scope counts to a school and verify membership before tenant rollout.
- `get_order_windows_enabled()`: returns a global configuration boolean. Decide whether order-window settings remain platform-global or become school-owned.
- `get_student_ingredient_blocks(uuid)`: delegates authorization to `can_manage_student_food(p_student_user_id)`. Review that helper and make sure its relationship check becomes school-aware.
- `get_student_recess_status()`: derives the effective student and checks the profile role. Its section/schedule lookup is not school-scoped yet.
- `list_product_allergens(uuid)`: exposes allergens for any supplied product ID. This may be acceptable for the current public catalog, but must verify the caller's school/catalog access once products become tenant-owned.
- `qb_products_available_for_current_student()`: derives the effective student and returns a dietary-block boolean. Verify authenticated context and school scope before tenant rollout.
- `validate_student_link_code(text)`: described above; public boolean validity oracle.

These seven functions are priority candidates for tenant-aware tests. Do not change them simply because the heuristic did not find an explicit `auth.uid()`: several are deliberately public-read or delegate authorization to another helper. Review the helper bodies, product/order school context and intended client call sites first.

The 77 functions with an obvious actor/role marker still require manual review for authorization of the *target* school and row. A global `is_admin()` check is not a school-admin check, and an `auth.uid()` check does not prove that a user belongs to the row's school.

## Follow-up read-only review — privileged RPCs and policy surface (2026-12-31)

The live production catalog was re-queried after the initial review. No production writes were made.

### Confirmed control behavior

- `public.db_pre_request()` is configured for the PostgREST `authenticator` role as `pgrst.db_pre_request=public.db_pre_request`. Keep it callable; it is an active API write-rate-limit hook, not an unused public RPC.
- `public.can_use_protected_account()` returns only a boolean and returns false when `auth.uid()` is null. Its anonymous execute grant is not, by itself, a data disclosure; validate the client flow before changing grants.
- `public.link_parent_to_student(text,text)` requires an authenticated caller, a permitted parent role and an active unused code, and locks the code row before creating the link. However, it has no school-membership or same-school check. That is a tenant-boundary blocker, not a safe standalone production patch while legacy records have no school ownership.
- `public.can_manage_student_food(uuid)` requires a signed-in actor and checks global admin, active parent link, or self-student relationship. It has no school predicate; add same-school membership checks together with the tenant conversion of parent links and profiles.
- `public.create_order_with_recess_tx(...)` requires `auth.uid()` and restricts the target user to the effective student or a global admin. It still resolves products, schedules and order limits from global tables. It needs tenant-scoped target, product and schedule validation before multi-school activation.
- `public.admin_manage_user(...)` and `public.admin_manage_user_with_academics(...)` require `is_admin()`, but that helper is a global admin predicate. Both need school-admin scope and validation that academic section/grade/course IDs belong to the caller's school before tenant rollout.

### Findings requiring code-level remediation

1. **P0 — Tenant authorization is incomplete by design.** The existing authorization helpers and privileged workflows predate school membership. Do not treat a successful two-school test of the new foundation tables as proof that orders, products, family links, academic records or user administration are tenant-isolated.
2. **P0 — Parent/student linking needs same-school enforcement.** The link RPC currently validates identity and code state but does not compare school memberships. The new schema does not yet map legacy users to schools, so a production function change now would either block legitimate users or make unsafe assumptions. Implement after an explicit, verified user-to-school mapping exists.
3. **P0 — Administrative user management needs scoped roles.** Global `is_admin()` is insufficient for school admins. Introduce a dedicated authorization helper that checks active membership and school-scoped role, then pass/derive the target school and reject cross-school section/grade/course assignments.
4. **P1 — Family-link code oracle remains callable anonymously.** Do not expose code validity through a public RPC in the final registration design. Migrate the client flow and test it locally before revoking anonymous execute.
5. **P1 — Public catalogue policies need an explicit product ownership model.** Current global `products`, `categories`, nutrition and allergen reads are intentional for the single-tenant app but would cross school boundaries once products become school-owned. Keep catalog visibility decisions explicit rather than replacing them with blanket authenticated-only policies.

### Policy and view observations

- The catalog still has 55 public tables with RLS enabled, but 0 with FORCE RLS.
- Policies such as active academic-section reads and public catalog reads are intentionally broad for the current single-school model. Policies with `USING (true)` on `loyalty_settings`, `order_window_settings` and `product_allergens` must be reconsidered when those tables become tenant-owned.
- The inspected public views all have `security_invoker=true`; no view was identified in this pass as relying on the default owner-privilege behavior.
- Several tables with RLS but no policies (`api_rate_limits`, `app_secrets`, `protected_admins`, `protected_first_access_attempts`, `recess_order_settings`, `user_presence`) are deny-by-default to browser roles. This is not a defect by itself; verify that intended service paths use appropriate privileged access.

### Next safe implementation sequence

1. Map every existing profile, parent link, academic entity, product, order, schedule, wallet and loyalty row to a school using an explicit reviewed mapping. Do not infer ownership from names, emails or client-side state.
2. Add a school-scoped authorization helper and unit tests for student, parent, staff, school admin, platform admin, unauthenticated and cross-school actors.
3. Update parent/student linking, user administration, order creation and product/catalog RPCs in one local-only change set that has the mapping available.
4. Add negative tests proving that a valid user from school A cannot read, mutate, link to or administer school B records.
5. Only then consider a separately reviewed production migration. No production function, policy, Auth, Realtime or Edge Function changes are authorized by this audit.


## Follow-up implementation — school membership authorization helper (2027-01-01)

A new additive migration, `20270101000001_add_school_membership_authorization_helper.sql`, adds `public.has_active_school_membership(uuid, text[])`.

- It evaluates only `auth.uid()` against an `active` row in `school_memberships`.
- An optional role allow-list can narrow authorization (for example, `ARRAY['school_admin']`).
- It is `STABLE SECURITY DEFINER` with an empty pinned search path and fully qualified object references, avoiding recursive membership RLS evaluation when used by future tenant policies.
- Execute is revoked from `PUBLIC` and `anon`; only `authenticated` receives execute.
- It does not assign users to schools, grant memberships, modify existing policies, or change production data.

The local multi-school test script now covers:
- Student A and parent B see only their own school and membership rows.
- Student/parent helper calls succeed for their active school and fail for the other school.
- Role allow-lists reject a role the caller does not hold.
- A request with no authenticated subject is denied.
- Anonymous execute is denied while authenticated execute is granted.
- Direct browser INSERT on schools and memberships remains denied.

**Validation status:** migration and test changes are committed to the draft PR branch. They must pass the repository's fresh local-Supabase CI workflow before being considered validated. No live production SQL was executed for this implementation.


## Live production revalidation (2027-01-01)

Read-only PostgreSQL catalog queries were repeated against the connected active project after the foundation branch was updated. The findings confirm the boundary described above:

- 55/55 public tables have RLS enabled; 0/55 have FORCE RLS.
- 102 public policies exist; 0 policy predicates mention school ownership or call `has_active_school_membership`.
- No existing public application table has a `school_id` column. The production schema still has no `schools` or `school_memberships` tables; the foundation remains branch/local-only.
- The seven policies with `anon` in their target roles are SELECT-only: active academic courses/grades/sections, all categories, active loyalty rewards, enabled pickup slots, and approved product reviews. These are intentionally public in the current single-school product but must be re-evaluated as school-owned catalog/academic data is introduced.
- The live function inventory remains 170 public `SECURITY DEFINER` functions, of which 3 are executable by `anon`, 84 by `authenticated`, and 86 are not executable by either browser role. These counts overlap only as defined by each role's execute privilege; they are not vulnerability counts.
- The three anonymous-callable privileged functions are `can_use_protected_account()`, `db_pre_request()`, and `validate_student_link_code(text)`. The first two have documented auth/pre-request purposes; the third returns a boolean for an arbitrary supplied active code and is an enumeration oracle.
- Source inspection confirms `ParentRegisterPage.tsx` currently calls `validate_student_link_code` before signup. Do not revoke its anonymous execute privilege in isolation: first replace this client-side oracle with a server-side registration verification flow that rate-limits attempts and revalidates the code atomically during the authenticated parent-link operation. Then add negative tests and remove the public RPC from the client.
- The 84 authenticated-callable SECURITY DEFINER functions remain a staged review surface. Existing review triage found 77 with an explicit actor/role marker and 7 requiring delegated/public-read analysis; a marker is not proof of correct target-row or school authorization.

No production rows, schema, policies, function grants, Auth settings, Realtime settings or Edge Functions were modified during this revalidation.

## Revalidation against the live project and Supabase Security Advisor (2027-01-01)

A further read-only check was performed against the active project after the branch's additive tenancy foundation was added. This confirms that the feature branch has not yet been deployed and that production remains single-tenant:

- 55 public tables; RLS enabled on all 55; FORCE RLS enabled on 0.
- 0 public columns named `school_id`.
- 0 existing public RLS policies whose `USING` or `WITH CHECK` predicate mentions school ownership.
- 84 public `SECURITY DEFINER` functions remain executable by `authenticated`.
- The Security Advisor reports 3 anonymous-callable `SECURITY DEFINER` functions: `can_use_protected_account()`, `db_pre_request()`, and `validate_student_link_code(text)`. The first two have their documented boolean/pre-request purposes; the last remains a code-validity oracle and is a security finding until the branch migration is deployed through an approved release.
- The Security Advisor reports 6 RLS-enabled tables with no policies: `api_rate_limits`, `app_secrets`, `protected_admins`, `protected_first_access_attempts`, `recess_order_settings`, and `user_presence`. These are deny-by-default to browser roles; this is not a data-exposure finding, but their intended server-side access paths still need to remain tested.
- The Security Advisor also reports leaked-password protection disabled in Supabase Auth. This is an Auth configuration hardening item; it was not changed during this read-only review.

A read-only aggregate check confirmed that the current project contains records in core domains (11 profiles, 16 products, 5 orders, 3 academic sections, 10 recess schedules, and 5 categories). There is no verified school ownership column or explicit row-to-school mapping for these records. Consequently, assigning the existing records to a tenant by inference would be unsafe and could create a false isolation guarantee.

### What is and is not proven

The current local two-school test proves only the new `schools` and `school_memberships` foundation: active members see only their own school and membership rows, the membership helper denies a different school and wrong roles, and browser write grants are denied. It does **not** prove tenant isolation for the existing profiles, products, categories, academic entities, orders, order items, wallets, family links, loyalty, notifications, reports, Realtime publications, or privileged RPCs.

The 84 authenticated-callable `SECURITY DEFINER` functions are still a staged review surface, not 84 confirmed vulnerabilities and not 84 individually cleared functions. The earlier scan's 77 explicit actor/role markers are triage evidence only. Every function that reads or mutates a tenant-owned record still needs a target-school authorization check and a negative cross-school test. Global `is_admin()` / `is_staff()` checks are not substitutes for active school membership.

### P0 release blockers

1. Produce and approve an explicit ownership mapping for existing academic, catalog, operational, finance, family, order and loyalty records. Do not infer tenant ownership from email, display name, section name, or UI selection.
2. Add tenant ownership to parent tables and enforce same-school references with composite foreign keys (or equivalent database constraints) for every child relationship.
3. Convert every relevant RLS policy, view, Realtime publication and Storage object policy to school-aware access while preserving the existing user/parent ownership restrictions.
4. Review all 84 authenticated-callable privileged functions by target object and operation; convert or revoke only after dependency and caller analysis.
5. Add negative tests for cross-school SELECT, INSERT, UPDATE, DELETE, aggregate/inference, and RPC attempts across all tenant-owned domains, including mixed-school bulk IDs.
6. Deploy nothing to production until the local migration replay, full E2E suite, and two-school security tests all pass.

No production schema, data, policy, grant, function, Auth, Realtime, Storage or Edge Function setting was changed during this revalidation.
