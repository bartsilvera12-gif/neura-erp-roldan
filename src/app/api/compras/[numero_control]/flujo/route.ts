import { NextRequest, NextResponse } from "next/server";
import { getTenantSupabaseFromAuthWithRol } from "@/lib/supabase/tenant-api";
import { isAdmin } from "@/lib/middleware/auth";
import { isErpRolSupervisor } from "@/lib/usuarios/erp-rol-normalize";
import { tieneFacultad } from "@/lib/perfiles/server/facultades-usuario";
import { successResponse, errorResponse } from "@/lib/api/response";
import { API_ERRORS } from "@/lib/api/errors";
import { fetchDataSchemaForEmpresaId } from "@/lib/supabase/empresa-data-schema";
import {
  avanzarFlujoCompra,
  comprasConAprobacion,
  ErrorFlujo,
  type AccionFlujoCompra,
} from "@/lib/compras/server/compras-pg";

/**
 * POST /api/compras/[numero_control]/flujo  { accion: "aprobar" | "en_transito" | "recibido" }
 *
 * La compra se carga «En tránsito». «Recibido» = primera aprobación (supervisor)
 * y segunda aprobación (administrador distinto). Recién con la segunda entra al stock.
 */
const ACCIONES: readonly AccionFlujoCompra[] = ["recibido"];

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ numero_control: string }> }
) {
  try {
    const ctx = await getTenantSupabaseFromAuthWithRol(request);
    if (!ctx) return NextResponse.json(errorResponse(API_ERRORS.UNAUTHORIZED), { status: 401 });
    const esAdmin = isAdmin(ctx.auth);
    // Supervisor por rol o por perfil con la casilla «Aprobar la recepción de compras».
    const esSupervisor =
      isErpRolSupervisor(ctx.auth.rol) || (await tieneFacultad(ctx.supabase, ctx.auth, "aprobar_compras"));
    if (!esAdmin && !esSupervisor) {
      return NextResponse.json(
        errorResponse("Recibir compras lo hace un supervisor o un administrador."),
        { status: 403 }
      );
    }
    const { numero_control } = await params;
    const numero = decodeURIComponent(numero_control ?? "").trim();
    if (!numero) return NextResponse.json(errorResponse("Falta el número de la compra."), { status: 400 });

    const body = (await request.json().catch(() => ({}))) as { accion?: unknown };
    const accion = String(body.accion ?? "") as AccionFlujoCompra;
    if (!ACCIONES.includes(accion)) {
      return NextResponse.json(errorResponse("Acción inválida."), { status: 400 });
    }

    const empresaId = ctx.auth.empresa_id;
    const schema = await fetchDataSchemaForEmpresaId(empresaId);
    if (!(await comprasConAprobacion(schema))) {
      return NextResponse.json(
        errorResponse("Falta correr el script 104 (aprobación de compras)."),
        { status: 409 }
      );
    }

    const out = await avanzarFlujoCompra(schema, empresaId, numero, accion, {
      id: ctx.auth.usuarioCatalogId ?? null,
      nombre: ctx.auth.nombre?.trim() || ctx.auth.user?.email || "Administrador",
      sucursal_id: ctx.auth.sucursal_id ?? null,
      esAdmin,
      esSupervisor,
    });
    return NextResponse.json(successResponse(out));
  } catch (err) {
    if (err instanceof ErrorFlujo) {
      return NextResponse.json(errorResponse(err.message), { status: err.status });
    }
    console.error("[/api/compras/flujo]", err instanceof Error ? err.message : err);
    return NextResponse.json(errorResponse("No se pudo registrar el paso de la compra."), { status: 500 });
  }
}
