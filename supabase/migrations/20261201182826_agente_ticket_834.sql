-- Cambios de estructura aplicados por el Agente IA (ticket #834, neura-erp-roldan). Ya están en la base.

-- Permitir registrar cobros con cheque en cobros_clientes
alter table roldanerp.cobros_clientes drop constraint if exists cobros_clientes_metodo_pago_check, add constraint cobros_clientes_metodo_pago_check check (metodo_pago in ('efectivo','transferencia','tarjeta','otro','cheque'));
