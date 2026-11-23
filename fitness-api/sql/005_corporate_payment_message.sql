-- Comprovativo empresarial por mensagem SMS completa.
-- Preserva os registos históricos e os valores antigos.
ALTER TABLE public.fitness_company_payments
  ADD COLUMN IF NOT EXISTS payment_message text;

ALTER TABLE public.fitness_company_payments
  ALTER COLUMN payment_reference DROP NOT NULL;

ALTER TABLE public.fitness_company_payments
  ALTER COLUMN proof_url DROP NOT NULL;
