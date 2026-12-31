-- The tracked migration set uses this table without ever creating it.
-- Supply only its application schema for the isolated synthetic E2E database.
CREATE TABLE IF NOT EXISTS public.parent_student_links (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  parent_user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  student_user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  relationship TEXT,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT parent_student_links_parent_student_unique UNIQUE (parent_user_id, student_user_id)
);

CREATE INDEX IF NOT EXISTS parent_student_links_parent_active_idx
  ON public.parent_student_links (parent_user_id, active, created_at DESC);
CREATE INDEX IF NOT EXISTS parent_student_links_student_active_idx
  ON public.parent_student_links (student_user_id, active, created_at DESC);

ALTER TABLE public.parent_student_links ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.parent_student_links TO authenticated;
GRANT ALL ON public.parent_student_links TO service_role;
