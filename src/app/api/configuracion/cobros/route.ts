import { NextRequest, NextResponse } from "next/server";
import { getTenantSupabaseFromAuthWithRol } from "@/lib/supabase/tenant-api";
import { successResponse, errorResponse } from "@/lib/api/response";
import { API_ERRORS } from "@/lib/api/errors";
import { isAdmin } from "@/lib/middleware/auth";

/**
 * Configuración de cobranzas: titular predeterminado de los cheques.
 * GET → lo lee cualquier usuario (lo usa la pantalla de cobro).
 * PUT → solo administrador.
 */
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  try {
    const ctx = await getTenantSupabaseFromAuthWithRol(request);
    if (!ctx) return NextResponse.json(errorResponse(API_ERRORS.UNAUTHORIZED), { status: 401 });
    const q = await ctx.supabase
      .from("cobros_config")
      .select("cheque_titular_nombre, cheque_titular_documento")
      .eq("empresa_id", ctx.auth.empresa_id)
      .maybeSingle();
    if (q.error) throw new Error(q.error.message);
    const row = (q.data ?? null) as { cheque_titular_nombre: string | null; cheque_titular_documento: string | null } | null;
    return NextResponse.json(
      successResponse({
        cheque_titular_nombre: row?.cheque_titular_nombre ?? "",
        cheque_titular_documento: row?.cheque_titular_documento ?? "",
        puede_editar: isAdmin(ctx.auth),
      })
    );
  } catch (err) {
    console.error("[/api/configuracion/cobros GET]", err instanceof Error ? err.message : err);
    return NextResponse.json(errorResponse("No se pudo cargar la configuración."), { status: 500 });
  }
}

export async function PUT(request: NextRequest) {
  try {
    const ctx = await getTenantSupabaseFromAuthWithRol(request);
    if (!ctx) return NextResponse.json(errorResponse(API_ERRORS.UNAUTHORIZED), { status: 401 });
    if (!isAdmin(ctx.auth)) {
      return NextResponse.json(errorResponse("Solo un administrador puede cambiar esta configuración."), { status: 403 });
    }
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const nombre = typeof body.cheque_titular_nombre === "string" ? body.cheque_titular_nombre.trim() : "";
    const documento = typeof body.cheque_titular_documento === "string" ? body.cheque_titular_documento.trim() : "";
    const up = await ctx.supabase.from("cobros_config").upsert(
      {
        empresa_id: ctx.auth.empresa_id,
        cheque_titular_nombre: nombre || null,
        cheque_titular_documento: documento || null,
        updated_at: new Date().toISOString(),
      },
      { onConflict: "empresa_id" }
    );
    if (up.error) throw new Error(up.error.message);
    return NextResponse.json(successResponse({ cheque_titular_nombre: nombre, cheque_titular_documento: documento }));
  } catch (err) {
    console.error("[/api/configuracion/cobros PUT]", err instanceof Error ? err.message : err);
    return NextResponse.json(errorResponse("No se pudo guardar la configuración."), { status: 500 });
  }
}
