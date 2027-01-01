# Multi-school privileged RPC and SECURITY DEFINER review

## Scope and safety

Reviewed function definitions, execute grants and referenced tables using read-only PostgreSQL catalog queries against Supabase project `arvvkukyvcqxyqkvqmaf`. This is a schema/code review, not a penetration test. No production rows were queried or changed. No function, policy, grant, trigger or table was modified in production.

**Important baseline:** the live production schema still has no `schools` or `school_memberships` table and no tenant-owned application table has `school_id`. The membership helper in the feature branch is not deployed to production. Therefore none of the existing functions can yet enforce school membership. Findings below identify the changes required before the application can safely serve multiple schools.

## High-priority findings

| Priority | Function(s) | Current authorization / behavior | Multi-school risk | Required remediation |
|---|---|---|---|---|
| P0 | `admin_manage_user`, `admin_manage_user_with_academics` | Both rely on global `is_admin()`; can create/update Auth identities and profiles, link parent/student records, and set academic placement. | A platform/global admin check is not proof of authority over a particular school. Academic IDs and family-link codes are not validated against a common school. | Require an explicit target `school_id`; authorize active `school_admin` membership (or separately audited platform operator); verify section/grade/course/code/student all belong to that school; create membership in the same transaction. Keep Auth identity global. |
| P0 | `admin_approve_wallet_topup` | Global `is_admin()`; approves a top-up, updates a wallet balance, writes a transaction and notification. | A global admin can approve any user's top-up. Wallet is currently keyed only by `user_id`, not (school,user). | Add school to top-up request, wallet account, transaction and notification linkage; authorize the request's school before locking/updating; use composite constraints so request, wallet and transaction cannot cross schools. Do not change balances until this is implemented and tested. |
| P0 | `create_order_with_recess_tx` | Ensures caller is effective student or global admin; checks product availability, stock, food blocks, recess/pickup settings and creates order/items. | Products, schedules, pickup slots, order-window settings and limits are global. The function accepts product IDs without a school check. | Resolve school from the student's active membership/explicit school context; require active student membership; validate each product, schedule, pickup slot, food block and wallet against the same school inside the transaction. Preserve request idempotency, row locks, inventory restoration and order-state invariants. |
| P0 | `staff_list_active_orders`, `staff_review_order`, `staff_update_order_status` | Use global `is_staff()`; list all active orders and expose student names/emails; review and update any matching order. | Staff from one school could view or mutate another school's orders and student data. | Scope list and mutations to the staff member's active school membership; fetch and lock the order only when `has_active_school_membership(order.school_id, allowed_staff_roles)` passes. Keep current transition checks and audit logging. |
| P1 | `admin_archive_orders` | Global `is_admin()`; archives any supplied order IDs. | Bulk IDs can span schools. | Reject mixed-school batches and require membership for every target order's school before updating. |
| P1 | `admin_create_product` | Uses global `is_admin()`; inserts a product without school or category-school validation. Current execute grant is not available to `authenticated` in the catalog snapshot. | Once exposed through another privileged path, it can create global catalog data or attach a category from another school. | Add explicit school scope and verify category ownership; keep function unavailable to browser roles until the reviewed school-aware implementation is ready. |
| P1 | `admin_create_recess_schedule_with_target` | Global `is_admin()`; verifies section exists/active but does not scope schedule or section to a school. | Cross-school academic schedule assignment and global schedule records. | Add school to schedule and target; require school-admin membership; validate all academic references belong to that school. |
| P1 | `link_parent_to_student`, `set_parent_active_student` | Require a parent role and active parent/student link, but links are globally keyed by parent/student and do not check same-school membership. Active context is keyed only by parent. | A parent link can span schools; one global active-student context is incompatible with multiple school contexts. | Make links school-scoped, verify both users have valid membership in that school when linking, and key active context by (parent,school) or explicit student context. Preserve code expiry, single-use locking and parent/student count limits per school. |
| P1 | `can_manage_student_food`, `set_parent_food_block`, `set_parent_spending_limits`, `get_student_ingredient_blocks` | Parent/student checks use global profile roles and parent links; food block additionally accepts any existing product. Spending-limit setter checks link but does not independently validate actor role/active state. | Food restrictions and spending limits may be applied across schools or to products belonging to another school. | Require parent/student and product to share the authorized school; scope limits/blocks by school; validate active parent membership and relationship in every write/read path. |
| P1 | `get_order_window_status`, `get_order_windows_enabled`, `get_student_recess_status` | Return global pickup-window counts/settings or schedules; recess status derives the student's global section. | School-specific operational configuration and demand can leak or be mixed. | Accept/resolve school context and filter settings, schedules and order counts by school; deny ambiguous calls when the user has multiple active schools. |
| P2 | `list_product_allergens`, `qb_products_available_for_current_student` | Allergen list is a SECURITY DEFINER lookup by product ID without an explicit caller authorization check; availability helper checks global food-block context. | Product metadata and parent restrictions have no tenant boundary. | Tie product lookup to active school context and preserve food-block authorization. Review whether allergen data is intentionally public within a school before exposing it. |
| P2 | `validate_student_link_code` | Live production still exposes the boolean validity oracle to `anon` and `authenticated`; the draft branch removes the frontend preflight and revokes browser execution. | The live production oracle remains until the reviewed migration is explicitly deployed. | Keep browser preflight removed; use only authenticated transactional redemption. Apply the revoke migration in a separately authorized rollout after branch validation. |

## Parent-code redemption hardening in the feature branch

The following changes are present in the draft PR only; the read-only production catalog above remains unchanged until an authorized migration is applied:

- Parent registration no longer calls `validate_student_link_code(text)` before signup. This removes the unauthenticated code-enumeration check from the browser flow.
- New signups use `complete_parent_registration(text,text)`: the family code is sent only in the authenticated RPC request body, not stored in `raw_user_meta_data` or copied into JWT `user_metadata` claims. It locks the Auth user row, writes the parent profile, redeems the code, and clears any legacy pending fields in one transaction. Any invalid/expired/used code or link-limit failure raises an exception, rolling back the profile/link changes.
- `complete_pending_parent_registration()` remains authenticated-only for compatibility with registrations created by the previous metadata-based flow. It locks the Auth user row and atomically redeems/clears old pending metadata; new signups no longer populate those fields.
- `link_parent_to_student(text,text)` locks the code row and both parent/student profile rows in deterministic UUID order. The profile locks serialize count checks across different codes, preventing concurrent requests from exceeding the two-parent-per-student or four-student-per-parent limits.
- Redemption rechecks active parent/student roles, validates the code format and expiry, and marks a code used only after the family link is successfully written. New codes generated by the branch use 16 hexadecimal characters (64 bits of entropy); previously issued 8-character codes remain accepted until consumed or expired.
- The signup and post-confirmation login screens allow an authenticated parent to replace an invalid/expired code and retry without creating a second account.
- Both screens normalize Supabase/PostgREST errors by reading their structured `message` field instead of assuming every RPC error is a JavaScript `Error`; this preserves the `invalid_or_expired_student_code` signal and displays the recoverable code prompt rather than a generic signup failure.
- The E2E suite now exercises invalid-code rollback, valid redemption, replay rejection, expired-code rollback with profile state unchanged and no code in Auth metadata, and recovery after a confirmed-email signup.

The branch migration must still pass the complete ephemeral-local Supabase + Playwright CI run. This does not establish that production has been changed or that the full multi-school family-link conversion is complete.

## Grant and execution snapshot

The following was confirmed by `has_function_privilege` in the live catalog:

- `validate_student_link_code(text)` is executable by `anon` and `authenticated`.
- The reviewed admin/order/family functions listed above are not executable by `anon`; most are executable by `authenticated`.
- `admin_create_product(...)`, `staff_list_active_orders()`, `staff_review_order(...)` and `staff_update_order_status(...)` were not executable by `authenticated` in the snapshot. Their current call path/grants should be confirmed before changing them.
- No broad grant revocation is recommended. Some functions are called by other functions or trusted server-side paths; revoking without dependency analysis could break checkout, triggers or admin operations.

## Cross-cutting design requirements

1. **One identity, many memberships.** Keep `profiles` and Supabase Auth identities global. Use `school_memberships` as the authorization edge.
2. **Never trust client-provided school IDs alone.** Resolve and validate school context against `auth.uid()` and an active membership on every privileged call.
3. **Composite tenant integrity.** For every child relationship, enforce matching `school_id` on both sides with composite foreign keys or equivalent database constraints. This includes order items/products, academic placements, schedule targets, family links, wallet transactions and notifications.
4. **Keep global platform operators distinct.** If cross-school support is needed, implement a separate audited platform role; do not treat global legacy `is_admin()` or `is_staff()` as school authorization.
5. **Preserve transactional invariants.** Do not rewrite checkout, wallet balance updates, stock mutations, order transitions, idempotency or family-code redemption until local tests cover rollback, concurrency and cross-school denial.
6. **Ambiguous school context must fail closed.** A user with multiple active school memberships must supply a selected school context that is independently validated; never silently choose the first membership.
7. **No production conversion yet.** This review authorizes no DDL, DML, grant changes, policy changes, or live RPC replacement.

## Recommended implementation order

1. Build local fixtures for two schools, two school admins, staff, students and parents, with shared global identities where appropriate.
2. Add tenant ownership columns and composite constraints to academic structure, products, schedules, orders and wallet/family records in isolated local migrations.
3. Implement school-aware authorization helpers and RLS policies, then convert read-only RPCs first.
4. Convert admin/staff RPCs, family functions and checkout in separate commits, preserving signatures through compatibility wrappers only where safe.
5. Add negative tests for cross-school SELECT/INSERT/UPDATE/DELETE and RPC attempts, including mixed-school bulk order IDs and products from another school.
6. Run the full local Supabase + Playwright suite and inspect all CI checks on the exact PR head before considering merge.
7. Prepare a separate, explicitly authorized production rollout/backfill/rollback plan only after local validation and business ownership mapping.

## Verification limitations

The live review inspected function bodies and execute grants for a targeted set of high-impact SECURITY DEFINER functions. It did not prove every call path in the frontend/Edge Functions, nor did it execute adversarial requests against production. The inventory of 84 authenticated-callable SECURITY DEFINER functions still requires a complete dependency/call-site review.

## Full catalog triage of authenticated-callable SECURITY DEFINER functions (2027-01-01)

A second read-only catalog pass enumerated the complete live set using `pg_get_functiondef`, `prosecdef`, and `has_function_privilege('authenticated', oid, 'EXECUTE')`. The result is **84 functions**. A lexical pass over each definition found **zero** references to `school_id`, `school_memberships`, or `has_active_school_membership`. This is expected while the live schema has no tenant columns, but it proves that none of these deployed functions currently enforces school membership.

The following is the complete function-name inventory, grouped by data domain. The grouping is a triage aid based on names and is not a security clearance:

| Domain | Count | Functions |
|---|---:|---|
| Catalog, orders and fulfillment | 32 | `admin_adjust_inventory`, `admin_archive_orders`, `admin_create_recess_schedule_with_target`, `admin_delete_recess_schedule_group`, `admin_get_recess_preorder_limit`, `admin_list_order_cancellation_requests`, `admin_list_report_orders`, `admin_mark_order_unclaimed`, `admin_moderate_order_payment`, `admin_save_product_with_nutrition`, `admin_save_weekly_recess_schedule`, `admin_set_order_windows_enabled`, `admin_set_recess_preorder_limit`, `admin_update_order_status`, `admin_upsert_pickup_slot`, `admin_upsert_weekly_recess_schedule`, `create_order_tx`, `create_order_with_recess_tx`, `get_order_window_status`, `get_order_windows_enabled`, `get_repeat_order`, `get_student_preorder_options`, `get_student_recess_production_turns`, `get_student_recess_status`, `list_admin_orders`, `list_product_allergens`, `qb_products_available_for_current_student`, `request_order_cancellation`, `request_order_item_cancellation`, `reset_all_orders`, `review_order_cancellation`, `submit_product_review` |
| Family and student | 21 | `admin_list_student_data_consents`, `can_manage_student_food`, `clear_parent_active_student`, `complete_pending_parent_registration`, `complete_pending_student_registration`, `create_student_profile_with_consent`, `effective_student_user_id`, `get_or_create_student_code`, `get_parent_family_dashboard`, `get_parent_food_controls`, `get_parent_spending_limit`, `get_parent_student_spending_summary`, `get_student_ingredient_blocks`, `is_linked_parent`, `link_parent_to_student`, `set_parent_active_student`, `set_parent_food_block`, `set_parent_spending_limits`, `set_student_ingredient_block`, `update_student_profile`, `validate_student_link_code` |
| Finance and loyalty | 6 | `admin_approve_wallet_topup`, `admin_get_loyalty_settings`, `admin_list_loyalty_redemptions`, `list_admin_wallet_topup_requests`, `reject_wallet_topup`, `request_wallet_topup` |
| Identity and administration | 18 | `admin_delete_users`, `admin_list_audit_events`, `admin_list_users`, `admin_list_users_with_academics`, `admin_manage_user`, `admin_manage_user_with_academics`, `admin_set_low_balance_threshold`, `admin_set_user_active`, `begin_protected_admin_credential_password_change`, `can_use_protected_account`, `finish_protected_admin_credential_password_change`, `get_admin_dashboard_intelligence`, `is_admin`, `is_staff`, `is_staff_or_admin`, `list_protected_admin_emails`, `mark_admin_notifications_read`, `run_admin_health_check` |
| Platform operations | 5 | `db_pre_request`, `get_system_health_summary`, `get_system_operational_snapshot`, `mark_notifications_read`, `write_system_audit_event` |
| Global preferences | 2 | `get_my_theme_preference`, `set_my_theme_preference` |

### Automated lexical triage (not a proof of authorization)

| Domain | Total | Definitions with school reference | No direct `auth.uid()` / `auth.jwt()` text | With global-role helper text | With write SQL |
|---|---:|---:|---:|---:|---:|
| Catalog, orders and fulfillment | 32 | 0 | 8 | 22 | 20 |
| Family and student | 21 | 0 | 3 | 7 | 11 |
| Finance and loyalty | 6 | 0 | 0 | 6 | 3 |
| Identity and administration | 18 | 0 | 8 | 16 | 8 |
| Platform operations | 5 | 0 | 2 | 3 | 2 |
| Global preferences | 2 | 0 | 0 | 0 | 1 |
| **Total** | **84** | **0** | **21** | **54** | **45** |

These lexical flags are deliberately conservative triage signals. A function may enforce identity through a helper or a called function even if its own definition does not mention `auth.uid()`; likewise, a global-role helper does not prove that the target row belongs to the caller's school. The 45 write-SQL count is a text scan, not a complete side-effect analysis: dynamic SQL, called functions and triggers require dependency tracing.

### Prioritized function-by-function review queue

The first implementation wave must cover the following call families before a school can safely use the corresponding domain:

1. **Checkout and catalog:** `create_order_tx`, `create_order_with_recess_tx`, `qb_products_available_for_current_student`, `list_product_allergens`, `get_student_preorder_options`, `get_student_recess_status`, `get_student_recess_production_turns`, `get_order_window_status`, `get_order_windows_enabled`, `get_repeat_order`.
2. **School admin and staff operations:** all `admin_*` data-management functions listed above, plus any staff RPCs that are not in this SECURITY DEFINER count and must be inventoried separately. Replace global admin authorization only after a school-admin/platform-operator policy is designed.
3. **Parent and student data:** all 21 family/student functions listed above. Preserve parent-child relationship authorization in addition to same-school membership; code redemption must establish/validate school context atomically.
4. **Money and rewards:** all six finance/loyalty functions. Wallet ownership, request, transaction, order and refund school IDs must be the same before any balance mutation.
5. **Cross-school reporting and notifications:** audit, dashboard, report, admin list, health and notification functions. Separate platform-wide operations from school-scoped data and require an explicit audited platform operator for cross-school views.

### Next required evidence

For every function in the inventory, the final clearance record must contain: exact signature and overload; browser/server callers; execute grants; direct and transitive table reads/writes; authorization helper chain; tenant resolution rule; target-row and bulk-ID validation; lock/transaction semantics; and a negative cross-school test. No function is cleared by this lexical scan. No production function or grant was changed by this review.
