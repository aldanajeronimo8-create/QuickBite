-- Synthetic catalog data for local development and CI only.
-- Never load production rows into this seed file.

-- Keep the local rewards route enabled for the student navigation acceptance suite.
UPDATE public.loyalty_settings
SET enabled = TRUE
WHERE id = TRUE;

INSERT INTO public.categories (name, description)
VALUES ('E2E local', 'Synthetic category for isolated Playwright runs')
ON CONFLICT (name) DO NOTHING;

INSERT INTO public.products (name, description, price, category_id, stock, available)
SELECT
  'Producto de prueba local',
  'Synthetic product for isolated Playwright runs',
  2500,
  category.id,
  100,
  true
FROM public.categories AS category
WHERE category.name = 'E2E local'
  AND NOT EXISTS (
    SELECT 1
    FROM public.products AS product
    WHERE product.name = 'Producto de prueba local'
  );

INSERT INTO public.pickup_slots (name, starts_at, ends_at, enabled)
SELECT 'E2E local', TIME '00:00', TIME '24:00:00', true
WHERE NOT EXISTS (
  SELECT 1
  FROM public.pickup_slots AS slot
  WHERE slot.name = 'E2E local'
);
