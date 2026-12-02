-- Cambios de estructura aplicados por el Agente IA (ticket #876, neura-erp-roldan). Ya están en la base.

-- Dejar rastro de qué cierre anterior se recuperó al abrir una caja
alter table roldanerp.cajas add column if not exists recuperada_de_caja_id uuid references roldanerp.cajas(id);

-- Impedir recuperar dos veces el mismo cierre
create unique index if not exists cajas_recuperada_de_caja_uniq on roldanerp.cajas (recuperada_de_caja_id) where recuperada_de_caja_id is not null;
