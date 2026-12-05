import { NextResponse } from "next/server";
import { errorResponse } from "@/lib/api/response";
import { esPerfilVendedor } from "@/lib/roles/erp-role-access";
import type { AppSupabaseClient } from "@/lib/supabase/schema";
import {
  facultadesDeNivel,
  soloFacultadesConocidas,
  type Facultad,
} from "@/lib/perfiles/facultades";
import { normalizeErpRolSlug } from "@/lib/usuarios/erp-rol-normalize";

/**
 * Qué puede hacer este usuario.
 *
 * ── EL ORDEN IMPORTA ──────────────────────────────────────────────────────
 *   1. Si tiene PERFIL asignado, manda el perfil. Punto.
 *   2. Si no tiene, manda su NIVEL, con las mismas facultades que el sistema
 *      le daba antes de que existieran los perfiles.
 *
 *   El paso 2 no es una cortesía: sin él, correr el script de perfiles dejaría
 *   a todo el mundo sin poder anular, autorizar ni ver un costo hasta que
 *   alguien configure usuario por usuario. Una migración que apaga el negocio
 *   hasta que se la configure es una migración que no se corre.
 *
 * ── POR QUÉ EL PERFIL NO SE SUMA AL NIVEL ─────────────────────────────────
 *   Si se sumaran, sacarle una facultad a un perfil no se la sacaría a nadie
 *   que además fuera supervisor, y la pantalla de configuración estaría
 *   mintiendo. El perfil reemplaza: es la respuesta completa.
 *
 * Nunca lanza. Si la consulta falla —o si el script 63 todavía no se corrió—
 * se cae al nivel, que es el comportamiento de siempre.
 */
export async function facultadesDeUsuario(
  sb: AppSupabaseClient,
  auth: { empresa_id: string; rol?: string | null; usuarioCatalogId?: string | null }
): Promise<Set<Facultad>> {
  const porNivel = new Set(facultadesDeNivel(nivelDeRol(auth.rol)));

  const usuarioId = auth.usuarioCatalogId ?? null;
  if (!usuarioId) return porNivel;

  try {
    const uQ = await sb
      .from("usuarios")
      .select("perfil_id")
      .eq("empresa_id", auth.empresa_id)
      .eq("id", usuarioId)
      .maybeSingle();
    if (uQ.error) return porNivel;

    const perfilId = (uQ.data as { perfil_id?: string | null } | null)?.perfil_id ?? null;
    if (!perfilId) return porNivel;

    const fQ = await sb
      .from("perfil_facultades")
      .select("facultad")
      .eq("perfil_id", perfilId);
    if (fQ.error) return porNivel;

    // Un perfil SIN facultades es una decisión válida —el cajero no tiene
    // ninguna— así que un resultado vacío se respeta en vez de caer al nivel.
    const lista = soloFacultadesConocidas(
      ((fQ.data ?? []) as Array<{ facultad: string }>).map((r) => r.facultad)
    );
    return new Set(lista);
  } catch {
    return porNivel;
  }
}

/** Atajo para los guards: `await tieneFacultad(sb, auth, "anular_venta")`. */
export async function tieneFacultad(
  sb: AppSupabaseClient,
  auth: { empresa_id: string; rol?: string | null; usuarioCatalogId?: string | null },
  facultad: Facultad
): Promise<boolean> {
  return (await facultadesDeUsuario(sb, auth)).has(facultad);
}

/** Clave del perfil asignado al usuario (ej. "vendedor_externo"), o null si no tiene. Nunca lanza. */
export async function perfilClaveDeUsuario(
  sb: AppSupabaseClient,
  auth: { empresa_id: string; usuarioCatalogId?: string | null }
): Promise<string | null> {
  const usuarioId = auth.usuarioCatalogId ?? null;
  if (!usuarioId) return null;
  try {
    const uQ = await sb
      .from("usuarios")
      .select("perfil_id")
      .eq("empresa_id", auth.empresa_id)
      .eq("id", usuarioId)
      .maybeSingle();
    const perfilId = (uQ.data as { perfil_id?: string | null } | null)?.perfil_id ?? null;
    if (uQ.error || !perfilId) return null;
    const pQ = await sb.from("perfiles_usuario").select("clave").eq("id", perfilId).maybeSingle();
    const clave = (pQ.data as { clave?: string | null } | null)?.clave ?? null;
    return pQ.error ? null : clave;
  } catch {
    return null;
  }
}

/**
 * Guard de backend (#993): un vendedor no entra a Compras ni Proveedores aunque
 * llame a la API directo. Devuelve la respuesta 403 si corresponde, o null.
 */
export async function bloquearVendedorComprasProveedores(
  sb: AppSupabaseClient,
  auth: { empresa_id: string; rol?: string | null; usuarioCatalogId?: string | null }
): Promise<NextResponse | null> {
  let rol = auth.rol ?? null;
  if (!rol && auth.usuarioCatalogId) {
    try {
      const r = await sb
        .from("usuarios")
        .select("rol")
        .eq("empresa_id", auth.empresa_id)
        .eq("id", auth.usuarioCatalogId)
        .maybeSingle();
      rol = (r.data as { rol?: string | null } | null)?.rol ?? null;
    } catch {
      return null;
    }
  }
  if (normalizeErpRolSlug(rol) !== "usuario") return null;
  const perfil = await perfilClaveDeUsuario(sb, auth);
  if (!esPerfilVendedor(perfil)) return null;
  return NextResponse.json(
    errorResponse("Tu perfil de vendedor no tiene acceso a Compras ni Proveedores."),
    { status: 403 }
  );
}

function nivelDeRol(rol: string | null | undefined): "administrador" | "supervisor" | "usuario" {
  const r = normalizeErpRolSlug(rol);
  if (r === "administrador" || r === "admin" || r === "super_admin") return "administrador";
  if (r === "supervisor") return "supervisor";
  return "usuario";
}
