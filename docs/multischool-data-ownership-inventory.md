# Multi-school data ownership inventory

## Scope and evidence

This is a schema-level inventory, not a row-level data export. It was prepared from the tracked Supabase migrations/application code on `codex/local-supabase-e2e` and read-only PostgreSQL catalog metadata. No production rows, secrets, credentials, or personal data were queried or copied.

**Current baseline:** the live public schema has no `schools` or `school_memberships` tables and none of the application tables has a `school_id` column. Existing public tables have RLS enabled, but the current policies are based on global admin status, user ownership, or parent/student links—not school membership. RLS being enabled does not by itself provide tenant isolation.

## Ownership domains

| Domain | Tables | Proposed school ownership | Notes / migration risk |
|---|---|---|---|
| Identity and memberships | `profiles`, future `schools`, `school_memberships` | Profile is global identity; membership is the school-scoped authorization edge | A user may belong to multiple schools. Do not copy Auth users per school. Replace global admin authorization incrementally with membership roles. |
| Academic structure | `academic_sections`, `academic_grades`, `academic_courses` | School-owned | Existing profile and recess target foreign keys point into these tables. Add school ownership and composite constraints before enabling tenant-specific writes. |
| Catalog and sales | `categories`, `products`, `product_nutrition`, `product_allergens`, `product_stock_settings`, `weekly_menu_items`, `demand_observations`, `inventory_movements` | School-owned; product/category references must remain within one school | Public catalog reads and product image URLs must not leak another school's data. |
| Orders and fulfillment | `orders`, `order_items`, `pickup_slots`, `recess_schedules`, `recess_schedule_targets`, `recess_waitlist`, `recess_order_settings`, `order_window_settings`, `order_cancellation_requests` | School-owned through the order/schedule parent | Every child record must inherit and validate the same school as its parent. Keep atomic checkout and status-transition rules intact. |
| Wallet and loyalty | `wallet_accounts`, `wallet_transactions`, `wallet_topup_requests`, `loyalty_settings`, `loyalty_rewards`, `loyalty_redemptions`, `loyalty_point_ledger` | School-owned; wallet identity is (school,user), not user alone | Existing primary/unique keys keyed only by user may prevent a user having separate balances at two schools. Financial history must never be cross-tenant visible. |
| Family and student wellbeing | `parent_student_links`, `parent_active_student_context`, `family_link_codes`, `parent_food_blocks`, `student_dietary_profiles`, `student_ingredient_blocks`, `student_spending_limits`, `student_data_consents` | School-scoped relationship and student data | Parent links and consent must be constrained to a school. Do not infer school access solely from a global parent/student link. Sensitive dietary and consent records need explicit tenant checks. |
| Communication and engagement | `notifications`, `admin_notifications`, `favorites`, `product_reviews`, `user_presence`, `user_theme_preferences` | Mixed: user preferences can be global; operational notifications/reviews/favorites are school-scoped | Decide whether favorites/theme are global or per-school. Notification recipient and referenced order/product must belong to the same school. |
| Reporting, audit and operations | `audit_logs`, `system_audit_logs`, `system_health_checks`, `system_alerts`, `daily_summaries`, `report_periods`, `automation_jobs`, `automation_settings`, `api_rate_limits` | Operational/audit data should carry school context where it describes a school's activity; platform-level health/config may remain global | Preserve platform-level records separately. Do not expose audit or automation tables directly to browser roles. |
| Platform security/configuration | `app_secrets`, `protected_admins`, `protected_first_access_attempts`, `staff_roles` | Platform-owned unless a future explicit per-school configuration model is designed | Secrets and protected-admin controls must not become school-readable. Review `staff_roles` before mapping it to school memberships. |

## Production foreign-key dependency map (read-only catalog inspection)

A read-only query against `information_schema` confirmed the following dependency chains in the live schema. This is structural metadata only; no production records were selected.

- **Academic chain:** `academic_sections -> academic_grades -> academic_courses`. `profiles` points to section, grade and course independently; `recess_schedule_targets` points to section, grade, course and schedule. A tenant migration must validate that all four academic references resolve to the same school, rather than merely adding independent `school_id` columns.
- **Catalog chain:** `categories -> products`; product children include nutrition, allergens, stock settings, weekly menu items, demand observations, inventory movements, favorites, reviews and loyalty rewards/redemptions. Product-linked records must inherit the product's school. Category deletion currently sets product category to null, so tenant constraints must preserve that behavior where appropriate.
- **Order chain:** `profiles -> orders -> order_items`; order-linked dependents include notifications, cancellation requests, wallet transactions, loyalty point ledger, and product reviews. `orders` also references pickup slots and recess schedules. Child tenant identity must be derived from and constrained to the order, not accepted independently from a browser payload.
- **Family chain:** `profiles` is referenced by parent/student links, active-student context, family link codes, food blocks, dietary profiles, ingredient blocks, spending limits, waitlist and reviews. A parent/student relationship must become school-scoped; global profile identity remains shared across schools.
- **Wallet chain:** wallet accounts, transactions and top-up requests reference profiles; transactions may also reference orders. A wallet transaction therefore needs a consistent school scope with both the account and referenced order. The current FK graph alone does not prove the intended wallet uniqueness model; inspect indexes/constraints before designing the conversion.
- **Important structural gap:** several operational settings/configuration tables have no FK edge to a school or tenant-owned parent. Their ownership cannot be safely inferred through FK traversal and must be classified explicitly before any tenant rollout.

The FK metadata includes delete actions (CASCADE, SET NULL, RESTRICT and NO ACTION). Any composite tenant foreign-key migration must preserve the existing lifecycle semantics; do not replace these constraints wholesale without reviewing deletion behavior.

## Uniqueness and singleton constraints that affect tenant design

A read-only `pg_index` inspection of production found several current global uniqueness assumptions. These are blockers to a naïve multi-school conversion and must be handled in a separately tested migration:

- `wallet_accounts` has its primary key on `user_id`; it currently permits only one wallet row per user, not one per (school,user). A school-scoped wallet model requires a reviewed key transition and a compatibility plan for existing wallet references.
- `academic_sections` has a globally unique `name`; `academic_grades` is unique on (section_id,name), and `academic_courses` on (grade_id,name). If sections/grades/courses are school-owned, uniqueness must include the school boundary (directly or through parent identity).
- `categories.name` is globally unique, which prevents different schools from reusing the same category name. Decide whether category names are unique per school and then migrate the constraint accordingly.
- `parent_active_student_context` is keyed only by `parent_user_id`, so a parent can have only one active-student context globally. If a parent can serve students in multiple schools, context must become school-aware or explicitly keyed by student.
- `staff_roles` is keyed only by `user_id`; it represents a global role assignment today and must not silently become school-admin authorization.
- `orders` has global unique indexes on `client_request_id`, `order_number` and normalized non-null `pickup_code`. If these identifiers are generated independently per school, their uniqueness policy must be redesigned with collision-safe tenant scope while preserving idempotency and pickup validation.
- `loyalty_settings`, `order_window_settings` and `recess_order_settings` each have a primary key named `id`; their actual singleton/business semantics need explicit confirmation before adding one row per school. The index inspection alone does not prove whether the key is constrained to a single sentinel value.
- `profiles.email`, `profiles.ti` and `profiles.student_code` (partial when non-null) are globally unique. Keep identity/document uniqueness global unless a validated product requirement says otherwise; do not duplicate profile identity per school.

These are schema-level findings only. No data values, balances, user identifiers, order identifiers or profile attributes were read.

## Existing authorization and exposure observations

- All application tables in `public` currently report RLS enabled; `FORCE ROW LEVEL SECURITY` is not enabled on those tables.
- Existing policies commonly call global helpers such as `is_admin()`, or check `auth.uid()` / parent links. Those policies are not a tenant boundary.
- The `supabase_realtime` publication currently includes `categories`, `loyalty_redemptions`, `loyalty_rewards`, `loyalty_settings`, `notifications`, `order_items`, `orders`, `products`, and `profiles`. Each must be tenant-filtered at the database/RLS layer; client-side filters are not sufficient.
- No Storage buckets were returned by the read-only bucket inventory. Recheck before introducing school-specific uploads; object paths alone are not authorization.
- Three deployed Edge Functions were listed: `protected-accounts-bootstrap`, `qb-admin-migration-gate` and `server`. All currently report `verify_jwt=false`; inspect their own request authentication and authorization before treating them as safe.
- Supabase security checks reported three anonymous-callable `SECURITY DEFINER` functions: `can_use_protected_account()`, `db_pre_request()` and `validate_student_link_code(text)`. They require function-body review; do not revoke or change them blindly because they may be compatibility hooks.
- The security check also reported 84 authenticated-callable `SECURITY DEFINER` functions. Many may be intentional privileged RPCs; each needs a body-level authorization review, not blanket revocation.

## Safe implementation sequence

1. Introduce only the school registry and membership edge, with RLS and least-privilege grants. Keep membership self-read only initially; school-admin membership management should be added through a separately reviewed authorization path.
2. Add `school_id` to parent tables in small, reversible migrations. Backfill only after a verified mapping exists; never guess a school's ownership from global admin or profile role.
3. Add composite foreign keys/constraints so child records cannot reference a parent in another school, preserving current FK delete semantics.
4. Convert policies from global admin checks to school-membership checks. Keep student/parent ownership predicates in addition to tenant checks.
5. Update RPCs, views, Storage policies, Realtime subscriptions and Edge Functions. Preserve the checkout transaction, order immutability rules and service-role isolation.
6. Test with two synthetic schools and at least one admin/student/parent identity per school. Assert cross-school SELECT, INSERT, UPDATE, DELETE, RPC, Storage and Realtime isolation.
7. Only after local tests and security review pass, prepare a separate production rollout plan with explicit backfill and rollback. No production migration is authorized by this inventory.

## Decisions still required

- Whether a parent can be linked to students in more than one school (recommended: yes, through separate school-scoped links).
- Whether catalog, theme, favorites and user preferences are global or per-school (recommended: catalog is per-school; theme may remain global; favorites should be per-school).
- Whether platform operators need cross-school support access (recommended: separate, audited platform role; never equate it with a school admin).
- How existing production records map to the first school. This must be established from authoritative business ownership, not inferred from existing records.
