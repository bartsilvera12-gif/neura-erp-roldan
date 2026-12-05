-- Cambios de estructura aplicados por el Agente IA (ticket #992, neura-erp-roldan). Ya están en la base.

-- Guardar los subrubros de interés (varios) de cada prospecto del CRM.
ALTER TABLE roldanerp.crm_prospectos ADD COLUMN IF NOT EXISTS rubros_interes text[] NOT NULL DEFAULT '{}';

-- Vincular cada presupuesto con el prospecto del CRM que lo originó.
ALTER TABLE roldanerp.presupuestos ADD COLUMN IF NOT EXISTS crm_prospecto_id uuid;
