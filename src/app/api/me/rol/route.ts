import { NextRequest, NextResponse } from "next/server";
import { getAuthWithRol, isAdmin } from "@/lib/middleware/auth";
import { isErpRolSupervisor } from "@/lib/usuarios/erp-rol-normalize";
import { successResponse, errorResponse } from "@/lib/api/response";
import { createServiceRoleClientForEmpresa } from "@/lib/supabase/empresa-data-schema";
import { descuentoMaximoDe } from "@/lib/ventas/server/descuento-maximo";
import { facultadesDeUsuario, perfilClaveDeUsuario } from "@/lib/perfiles/server/facultades-usuario";
import { reportesPermitidosDe } from "@/lib/reportes/server/permisos-reportes";

/**
 * GET /api/me/rol — devuelve {rol, isAdmin, descuentoMaximo}. Usado por la UI
 * para mostrar u ocultar cosas.
 *
 * `descuentoMaximo` (punto 2.3) es el tope de descuento del usuario en Caja.
 * null = sin tope. Sirve para avisar en pantalla antes de intentar cobrar;
 * el límite de verdad lo aplica el servidor al crear la venta.
 */
export async function GET(request: NextRequest) {
  const auth = await getAuthWithRol(request);
  if (!auth) return NextResponse.json(errorResponse("No autenticado"), { status: 401 });

  let descuentoMaximo: number | null = null;
  /**
   * Qué puede HACER, además de qué puede ver.
   *
   * Va en la misma respuesta que el rol porque las pantallas ya la piden: una
   * segunda consulta para esto haría que cada pantalla tenga dos momentos
   * distintos en los que "todavía no se sabe", y los carteles de permiso
   * aparecerían y desaparecerían de a uno.
   */
  let facultades: string[] = [];
  // Clave del perfil (ej. "vendedor_externo"): el menú esconde Compras y
  // Proveedores a los perfiles de vendedor.
  let perfil: string | null = null;
  // El nombre de la sucursal del usuario, para que las pantallas puedan decir
  // de dónde salen los precios que están mostrando. Cada usuario ve solo su
  // sucursal, pero eso no se veía en ningún lado.
  let sucursalNombre: string | null = null;
  // Qué reportes ve (script 90): "todos" o la lista tildada en su ficha.
  let reportes: string[] | "todos" = isAdmin(auth) ? "todos" : [];
  try {
    const sb = await createServiceRoleClientForEmpresa(auth.empresa_id);
    descuentoMaximo = await descuentoMaximoDe(sb, auth.empresa_id, auth.usuarioCatalogId);
    facultades = [...(await facultadesDeUsuario(sb, auth))];
    perfil = await perfilClaveDeUsuario(sb, auth);
    reportes = await reportesPermitidosDe(sb, auth);
    if (auth.sucursal_id) {
      const r = await sb
        .from("sucursales")
        .select("nombre")
        .eq("empresa_id", auth.empresa_id)
        .eq("id", auth.sucursal_id)
        .maybeSingle();
      const n = (r.data as { nombre?: string } | null)?.nombre;
      if (typeof n === "string" && n.trim()) sucursalNombre = n.trim();
    }
  } catch {
    // Sin el dato la UI no limita nada y el servidor sigue validando igual.
  }

  return NextResponse.json(successResponse({
    rol: auth.rol ?? null,
    isAdmin: isAdmin(auth),
    isSupervisor: isErpRolSupervisor(auth.rol),
    facultades,
    perfil,
    reportes,
    descuentoMaximo,
    sucursal_nombre: sucursalNombre,
  }));
}
