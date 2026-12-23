-- Cambios de estructura aplicados por el Agente IA (ticket #1309, neura-erp-roldan). Ya están en la base.

-- Guardar el peso teórico (kg) de cada producto
alter table roldanerp.productos add column if not exists peso_kg numeric;
