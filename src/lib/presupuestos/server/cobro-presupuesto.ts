import type { AppSupabaseClient } from "@/lib/supabase/schema";

/**
 * Lo que manda el presupuesto cuando se cobra en Caja.
 *
 * Dos cosas no se negocian en la caja y se deciden ACÁ, en el servidor (la
 * pantalla las esconde, pero un pedido directo a la API las saltearía):
 *  - El cliente es el que eligió la vendedora al armar el presupuesto. La
 *    cajera ajusta materiales y cantidades, no cambia a quién se le vende.
 *  - La venta es de la vendedora que creó el presupuesto, no de quien cobra.
 */
export type CobroDePresupuesto =
  | { ok: false; status: number; error: string }
  | {
      ok: true;
      clienteId: string;
      vendedorUsuarioId: string | null;
      vendedorNombre: string | null;
    };

export async function datosDeCobroDePresupuesto(
  sb: AppSupabaseClient,
  empresaId: string,
  presupuestoId: string
): Promise<CobroDePresupuesto> {
  const pq = await sb
    .from("presupuestos")
    .select("cliente_id, estado, convertido_venta_id, vendedor_usuario_id, vendedor_nombre, usuario_id, usuario_nombre")
    .eq("empresa_id", empresaId)
    .eq("id", presupuestoId)
    .maybeSingle();
  if (pq.error) return { ok: false, status: 500, error: pq.error.message };
  if (!pq.data) return { ok: false, status: 404, error: "No se encontró el presupuesto que se quiere cobrar." };
  const p = pq.data as {
    cliente_id?: string | null;
    convertido_venta_id?: string | null;
    vendedor_usuario_id?: string | null;
    vendedor_nombre?: string | null;
    usuario_id?: string | null;
    usuario_nombre?: string | null;
  };

  if (!p.cliente_id) {
    return {
      ok: false,
      status: 400,
      error:
        "El presupuesto no tiene un cliente seleccionado. La vendedora tiene que elegir un cliente existente o crear uno en el presupuesto antes de cobrarlo.",
    };
  }

  // La vendedora: la elegida en el presupuesto o, si no hay, quien lo cargó
  // (se guarda el id de la sesión, así que se busca por los dos).
  let vendedorId: string | null = null;
  let vendedorNombre: string | null = null;
  const candidato = String(p.vendedor_usuario_id ?? p.usuario_id ?? "") || null;
  if (candidato) {
    for (const col of ["id", "auth_user_id"] as const) {
      const u = await sb.from("usuarios").select("id, nombre, email").eq(col, candidato).maybeSingle();
      if (!u.error && u.data) {
        const d = u.data as { id: string; nombre?: string | null; email?: string | null };
        vendedorId = d.id;
        vendedorNombre = d.nombre ?? d.email ?? null;
        break;
      }
    }
  }
  if (!vendedorNombre) vendedorNombre = (p.vendedor_nombre ?? p.usuario_nombre ?? null) || null;

  return { ok: true, clienteId: String(p.cliente_id), vendedorUsuarioId: vendedorId, vendedorNombre };
}
