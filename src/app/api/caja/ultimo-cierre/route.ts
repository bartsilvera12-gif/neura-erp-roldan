import { NextRequest, NextResponse } from "next/server";
import { getTenantSupabaseFromAuthWithRol } from "@/lib/supabase/tenant-api";
import { successResponse, errorResponse } from "@/lib/api/response";
import { API_ERRORS } from "@/lib/api/errors";
import { getCierreRecuperable } from "@/lib/caja/server";

/** GET /api/caja/ultimo-cierre?numero_caja=1 — último cierre de esa caja que se puede recuperar. */
export async function GET(request: NextRequest) {
  try {
    const ctx = await getTenantSupabaseFromAuthWithRol(request);
    if (!ctx) return NextResponse.json(errorResponse(API_ERRORS.UNAUTHORIZED), { status: 401 });
    const n = Number(request.nextUrl.searchParams.get("numero_caja"));
    if (!Number.isFinite(n) || n < 1) {
      return NextResponse.json(errorResponse("Número de caja inválido."), { status: 400 });
    }
    const cierre = await getCierreRecuperable(
      ctx.supabase,
      ctx.auth.empresa_id,
      ctx.auth.sucursal_id ?? null,
      Math.floor(n)
    );
    return NextResponse.json(successResponse({ cierre }));
  } catch (err) {
    const msg = err instanceof Error ? err.message : "No se pudo consultar el cierre anterior.";
    return NextResponse.json(errorResponse(msg), { status: 500 });
  }
}
