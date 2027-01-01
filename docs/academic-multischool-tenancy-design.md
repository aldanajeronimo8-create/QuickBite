# Academic tenancy: schema audit and implementation design

## Scope and safety boundary

This document defines the first business-domain tenancy slice for academic structure and recess schedules. It does not assign any existing production row to a school, create fictional production tenants, or change the live database. All first-school and second-school fixtures must remain synthetic and local to CI.

The current legacy academic tables remain in place until a separately reviewed migration and application cutover. Existing rows are unassigned legacy data.

## Live schema audit (read-only)

Inspected on 2027-01-01:

| Table | Current columns / relationship | Rows |
| --- | --- | ---: |
| `academic_sections` | id, name, active, display_order, timestamps; globally unique name | 3 |
| `academic_grades` | id, section_id, name, active, display_order, timestamps; FK to sections | 11 |
| `academic_courses` | id, grade_id, name, active, display_order, timestamps; FK to grades | 35 |
| `recess_schedules` | id, name, weekday, start/end time, active, priority, notes, max_students | 10 |

Current policies allow public reads of active sections/grades/courses and active recess schedules; authenticated users with the global `is_admin()` helper can write. Existing RLS policies and table grants are broad/global and cannot simply be combined with tenant policies: permissive RLS policies are OR-combined, so a surviving global policy could bypass a school predicate.

No academic table currently has a `school_id`. The live database was inspected only; no DDL, data, policy, grant, function, Auth, or Storage changes were made.

## Design decision

Create a parallel tenant-scoped academic model first, rather than retrofitting `school_id` into populated legacy tables or changing their policies in place. This avoids falsely assigning the current 3/11/35/10 legacy rows to an invented school and avoids changing current production behavior before ownership is known.

Tables:

1. `school_academic_sections`: school-owned sections.
2. `school_academic_grades`: grades belonging to a section in the same school.
3. `school_academic_courses`: courses belonging to a grade in the same school.
4. `school_student_academic_placements`: student-to-school academic placement, with same-school composite foreign keys to membership, section, grade, and optional course.
5. `school_recess_schedules`: school-owned weekday recess windows.

Keep `profiles` global. A person can hold memberships in more than one school; do not put a single `school_id` on the profile.

## Referential integrity requirements

- Every tenant-owned row has a non-null `school_id`.
- Add unique keys on (school_id, id) for sections, grades, courses and memberships as needed for composite foreign keys.
- A grade's (school_id, section_id) must reference a section in that same school.
- A course's (school_id, grade_id) must reference a grade in that same school.
- A placement's (school_id, user_id) must reference a membership in that same school; constrain the membership role to student.
- A placement's grade must belong to its selected section, and an optional course must belong to that same grade. Enforce with composite foreign keys, not application-only validation.
- Use one current placement per student per school (partial unique index if placement history is retained).
- Recess schedules must retain weekday and time-window checks, and all schedule rows must be tenant-scoped.

## Authorization model

Use the existing `has_active_school_membership(school_id, allowed_roles)` helper for school-level access. Only active schools and active memberships authorize access.

- School academic catalog and recess reads: active members with roles `school_admin`, `staff`, `student`, or `parent`.
- Catalog and schedule writes: only `school_admin` and `staff` of the row's school.
- Student placement reads: school admin/staff for that school, or the student whose `user_id = auth.uid()` and who has an active student membership in that school.
- Student placement writes: school admin/staff for the same school. A placement must target a student membership in that school.
- No anonymous access to the new tenant tables.
- No direct writes to `schools` or `school_memberships` from browser roles.

Parent-to-student visibility is intentionally not granted by this first slice because a parent/student relationship must be checked transitively and scoped to the same school. It should be added only with a reviewed helper and negative cross-school tests.

## Test matrix required before merge

Use only two synthetic schools and synthetic users inside the local Supabase E2E transaction. Roll back all fixtures.

- School A admin/staff can read and write A's academic catalog and recess schedules.
- School A admin/staff cannot read or mutate B's rows.
- Student A can read A's catalog and own placement, but not another student's placement or B's data.
- Parent A can read A's catalog and recess schedule, but cannot read student placement without a verified parent-child relationship.
- A student cannot be assigned to a section, grade, or course from another school.
- A grade cannot reference a section from another school.
- A course cannot reference a grade from another school.
- A placement cannot combine a section, grade, and course from different schools or different grade hierarchy.
- Suspended school or suspended membership must deny access.
- Anonymous access and unauthorized direct writes must be denied.
- Verify no legacy permissive policy exists on the new tables and no new tenant policy is bypassed by a global policy.

## Cutover plan

1. Implement new tenant tables, constraints, indexes, grants, and RLS as an additive migration.
2. Add CI local fixtures and negative cross-school tests.
3. Add application reads/writes behind an explicit school context and verify all server/RPC paths.
4. Onboard a real school only after its authorized data is provided.
5. Design a separately approved backfill and cutover for legacy rows. Do not infer ownership from current records.
6. Retire legacy global policies only after the application no longer depends on legacy tables and the migration has been proven in local E2E.

## Current release gate

The existing multi-school foundation PR CI run `53091709543` passed both Quality and E2E for commit `4fb94e9c7bf927082fddafd6dd4267d0e553e976`. This validates the current foundation and parent-registration E2E path; it does not yet validate the academic tenant model described here.
