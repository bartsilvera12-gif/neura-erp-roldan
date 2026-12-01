-- Cambios de estructura aplicados por el Agente IA (ticket #832, neura-erp-roldan). Ya están en la base.

-- Guardar el titular predeterminado de cheques para cobranzas.
create table if not exists roldanerp.cobros_config (empresa_id uuid primary key, cheque_titular_nombre text, cheque_titular_documento text, created_at timestamptz not null default now(), updated_at timestamptz not null default now());
grant TRIGGER, REFERENCES, TRUNCATE, INSERT, DELETE, UPDATE, SELECT on "roldanerp".cobros_config to anon;
grant DELETE, INSERT, SELECT, UPDATE, TRUNCATE, REFERENCES, TRIGGER on "roldanerp".cobros_config to authenticated;
grant INSERT, TRIGGER, REFERENCES, TRUNCATE, DELETE, UPDATE, SELECT on "roldanerp".cobros_config to service_role;
alter table "roldanerp".cobros_config enable row level security;
create policy cobros_config_delete_1 on "roldanerp".cobros_config for delete to public using (roldanerp.puede_acceder_empresa(empresa_id));
create policy cobros_config_insert_2 on "roldanerp".cobros_config for insert to public with check (roldanerp.puede_acceder_empresa(empresa_id));
create policy cobros_config_select_3 on "roldanerp".cobros_config for select to public using (roldanerp.puede_acceder_empresa(empresa_id));
create policy cobros_config_update_4 on "roldanerp".cobros_config for update to public using (roldanerp.puede_acceder_empresa(empresa_id)) with check (roldanerp.puede_acceder_empresa(empresa_id));
