import { isAdmin } from "@/lib/middleware/auth";
import { tieneFacultad } from "@/lib/perfiles/server/facultades-usuario";
import { hoyAsuncionYmd } from "@/lib/fechas/asuncion-bounds";
import { desdeDiasHabiles } from "@/lib/caja/ventana-cierres";
import type { getTenantSupabaseFromAuthWithRol } from "@/lib/supabase/tenant-api";

type Ctx = NonNullable<Awaited<ReturnType<typeof getTenantSupabaseFromAuthWithRol>>>;

/**
 * Control de acceso a cierres de días anteriores: administrador siempre; el
 * resto necesita «Ver cajas cerradas» y que el cierre esté dentro de la
 * ventana (hoy + 3 días hábiles anteriores). Devuelve el mensaje de rechazo o null.
 */
export async function rechazoCierreAnterior(
  ctx: Ctx,
  caja: { estado?: string | null; fecha_cierre?: string | null }
): Promise<string | null> {
  if (caja.estado !== "cerrada" || !caja.fecha_cierre) return null;
  const hoy = hoyAsuncionYmd();
  const diaCierre = hoyAsuncionYmd(new Date(caja.fecha_cierre));
  if (diaCierre >= hoy) return null;
  if (isAdmin(ctx.auth)) return null;
  if (!(await tieneFacultad(ctx.supabase, ctx.auth, "ver_cajas_cerradas"))) {
    return "Tu perfil no tiene la casilla «Ver cajas cerradas».";
  }
  if (diaCierre < desdeDiasHabiles(hoy, 3)) {
    return "Solo se pueden consultar los cierres de los últimos 3 días hábiles.";
  }
  return null;
}
