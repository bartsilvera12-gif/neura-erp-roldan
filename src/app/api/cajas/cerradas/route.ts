import { NextRequest, NextResponse } from "next/server";
import { getTenantSupabaseFromAuthWithRol } from "@/lib/supabase/tenant-api";
import { successResponse, errorResponse } from "@/lib/api/response";
import { API_ERRORS } from "@/lib/api/errors";
import { isAdmin } from "@/lib/middleware/auth";
import { tieneFacultad } from "@/lib/perfiles/server/facultades-usuario";
import { getReporteCajas } from "@/lib/caja/server";
import { boundsDeRangoYmd, hoyAsuncionYmd, sumarDiasYmd } from "@/lib/fechas/asuncion-bounds";

/**
 * GET /api/cajas/cerradas?dias=N — turnos de caja ya cerrados, solo lectura.
 *
 * Es lo que usa Caja → Historial de cajas. Lo puede pedir el administrador o
 * quien tenga la casilla «Ver cajas cerradas» en su perfil. No modifica nada.
 *
 * Ventana: 7 días corridos para los perfiles con la casilla (cubre más de 3
 * días hábiles aunque haya fin de semana o feriado en el medio). El
 * administrador puede pedir hasta 62 días con `dias`.
 */
export const dynamic = "force-dynamic";

const DIAS_PERFIL = 7;
const DIAS_ADMIN_MAX = 62;

export async function GET(request: NextRequest) {
  try {
    const ctx = await getTenantSupabaseFromAuthWithRol(request);
    if (!ctx) return NextResponse.json(errorResponse(API_ERRORS.UNAUTHORIZED), { status: 401 });

    const admin = isAdmin(ctx.auth);
    if (!admin && !(await tieneFacultad(ctx.supabase, ctx.auth, "ver_cajas_cerradas"))) {
      return NextResponse.json(
        errorResponse("Tu perfil no tiene la casilla «Ver cajas cerradas»."),
        { status: 403 }
      );
    }

    const pedido = Number(new URL(request.url).searchParams.get("dias"));
    const tope = admin ? DIAS_ADMIN_MAX : DIAS_PERFIL;
    const dias = Number.isFinite(pedido) && pedido >= 1 ? Math.min(Math.floor(pedido), tope) : DIAS_PERFIL;

    const hasta = hoyAsuncionYmd();
    const desde = sumarDiasYmd(hasta, -(dias - 1));
    const { start, end } = boundsDeRangoYmd(desde, hasta);

    const data = await getReporteCajas(
      ctx.supabase,
      ctx.auth.empresa_id,
      { start, end, desde, hasta },
      ctx.auth.sucursal_id ?? null
    );
    const cerradas = data.cajas.filter((c) => c.estado === "cerrada");

    // Sucursal de cada turno (el reporte no la trae).
    const sucursalDeCaja = new Map<string, string>();
    if (cerradas.length) {
      const cQ = await ctx.supabase
        .from("cajas")
        .select("id, sucursal_id")
        .eq("empresa_id", ctx.auth.empresa_id)
        .in("id", cerradas.map((c) => c.id));
      const sucIds = new Set<string>();
      const porCaja = new Map<string, string>();
      for (const r of (cQ.data ?? []) as Array<{ id: string; sucursal_id: string | null }>) {
        if (r.sucursal_id) { porCaja.set(r.id, r.sucursal_id); sucIds.add(r.sucursal_id); }
      }
      if (sucIds.size) {
        const sQ = await ctx.supabase
          .from("sucursales")
          .select("id, nombre")
          .eq("empresa_id", ctx.auth.empresa_id)
          .in("id", [...sucIds]);
        const nombres = new Map<string, string>();
        for (const s of (sQ.data ?? []) as Array<{ id: string; nombre: string }>) nombres.set(s.id, s.nombre);
        for (const [cajaId, sucId] of porCaja) sucursalDeCaja.set(cajaId, nombres.get(sucId) ?? "");
      }
    }

    const cajas = cerradas
      .map((c) => ({ ...c, sucursal_nombre: sucursalDeCaja.get(c.id) || null }))
      .sort((a, b) => String(b.fecha_cierre ?? "").localeCompare(String(a.fecha_cierre ?? "")));

    return NextResponse.json(successResponse({ desde, hasta, dias, cajas }));
  } catch (err) {
    console.error("[/api/cajas/cerradas GET]", err instanceof Error ? err.message : err);
    return NextResponse.json(errorResponse("No se pudieron cargar las cajas cerradas."), { status: 500 });
  }
}
