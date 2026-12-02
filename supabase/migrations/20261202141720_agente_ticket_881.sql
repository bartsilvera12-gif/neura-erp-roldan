-- Cambios de estructura aplicados por el Agente IA (ticket #881, neura-erp-roldan). Ya están en la base.

-- La compra a crédito se guarda con método cheque y la restricción de la base no lo permitía.
alter table roldanerp.compras drop constraint if exists compras_metodo_pago_check, add constraint compras_metodo_pago_check check (metodo_pago is null or metodo_pago in ('efectivo','transferencia','tarjeta','cheque'));
