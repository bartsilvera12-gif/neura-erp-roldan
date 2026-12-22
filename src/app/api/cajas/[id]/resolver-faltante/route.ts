import { NextRequest, NextResponse } from "next/server";
import { getTenantSupabaseFromAuthWithRol } from "@/lib/supabase/tenant-api";
import { successResponse, errorResponse } from "@/lib/api/response";
import { API_ERRORS } from "@/lib/api/errors";
import { isAdmin } from "@/lib/middleware/auth";
import { firmaUsuario } from "@/lib/usuarios/server/firma-usuario";
import { registrarModificacionAdministrativa } from "@/lib/auditoria/server/modificaciones";

/**
 * POST /api/cajas/[id]/resolver-faltante — solo administrador (ticket #1274).
 *
 * Deja de arrastrar un faltante ya explicado, para que la caja arranque limpia:
 *   · Turno ABIERTO: pone en cero el "Faltante del turno anterior" que trae.
 *   · Turno CERRADO: marca su diferencia como resuelta, así el próximo turno
 *     no la hereda.
 * Motivo obligatorio y queda asentado en la auditoría. No toca ventas,
 * movimientos ni el conteo del cierre.
 */
export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const ctx = await getTenantSupabaseFromAuthWithRol(request);
    if (!ctx) return NextResponse.json(errorResponse(API_ERRORS.UNAUTHORIZED), { status: 401 });
    if (!isAdmin(ctx.auth)) {
      return NextResponse.json(
        errorResponse("Solo un administrador puede resolver un faltante de caja."),
        { status: 403 }
      );
    }
    const empresaId = ctx.auth.empresa_id;
    const { id: cajaId } = await context.params;
    const b = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const motivo = String(b.motivo ?? "").trim();
    if (!motivo) {
      return NextResponse.json(errorResponse("Escribí el motivo de la resolución."), { status: 400 });
    }

    const cQ = await ctx.supabase
      .from("cajas")
      .select("id, numero_caja, estado, diferencia, diferencia_arrastrada")
      .eq("empresa_id", empresaId)
      .eq("id", cajaId)
      .maybeSingle();
    if (cQ.error) throw new Error(cQ.error.message);
    if (!cQ.data) return NextResponse.json(errorResponse("Turno no encontrado."), { status: 404 });
    const caja = cQ.data as {
      numero_caja: number; estado: string;
      diferencia: number | string | null; diferencia_arrastrada: number | string | null;
    };

    const firma = await firmaUsuario(ctx.supabase, ctx.auth);
    const sello = `[Faltante resuelto por ${firma.nombre} el ${new Date().toISOString()}: ${motivo}]`;
    const cambio = caja.estado === "cerrada"
      ? { diferencia_resuelta: true, diferencia_motivo: sello }
      : { diferencia_arrastrada: 0, diferencia_motivo: sello };
    const detalle = caja.estado === "cerrada"
      ? `Diferencia del cierre: ${Number(caja.diferencia ?? 0)}.`
      : `Faltante arrastrado que se puso en cero: ${Number(caja.diferencia_arrastrada ?? 0)}.`;

    const upd = await ctx.supabase
      .from("cajas")
      .update({ ...cambio, updated_at: new Date().toISOString() })
      .eq("empresa_id", empresaId)
      .eq("id", cajaId)
      .select("id")
      .maybeSingle();
    if (upd.error) throw new Error(upd.error.message);
    if (!upd.data) return NextResponse.json(errorResponse("No se pudo actualizar el turno."), { status: 409 });

    await registrarModificacionAdministrativa(ctx.supabase, empresaId, {
      entidad: "caja",
      entidad_id: cajaId,
      referencia: `Caja ${caja.numero_caja}`,
      accion: "resolver_faltante",
      detalle,
      motivo,
      usuario_id: ctx.auth.usuarioCatalogId ?? ctx.auth.user?.id ?? null,
      usuario_nombre: firma.nombre,
      es_admin: true,
      sucursal_id: ctx.auth.sucursal_id ?? null,
    });

    return NextResponse.json(successResponse({ ok: true }));
  } catch (err) {
    console.error("[/api/cajas/[id]/resolver-faltante]", err instanceof Error ? err.message : err);
    return NextResponse.json(errorResponse("No se pudo resolver el faltante."), { status: 500 });
  }
}
