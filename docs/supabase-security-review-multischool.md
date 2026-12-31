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

This function reads PostgREST request metadata and rate-limits write requests by IP, authenticated actor and route. It does not return protected data. Its anonymous execution may be required by the configured PostgREST pre-request hook. Confirm the active `pgrst.db_pre_request` setting and keep its search path pinned. Do not revoke blindly.

### `public.validate_student_link_code(text)`

This function is callable by `anon` and returns whether a supplied active family-link code exists. That is an enumeration oracle for valid codes. The database pre-request hook rate-limits writes, but the function's RPC is itself a POST and the observed rate limit is 300 writes per five-minute IP/actor/route bucket. This is a warning, not proof of exploitability: inspect code entropy, expiration, call sites and any additional gateway controls. Recommended remediation is to move validation behind an authenticated/short-lived flow or a narrowly rate-limited Edge endpoint, add attempt limits, and avoid returning a reusable validity signal. Do not change this function until its registration flow is tested locally.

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
