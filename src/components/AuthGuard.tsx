"use client";

import { useEffect, useState, useMemo, useSyncExternalStore } from "react";
import Link from "next/link";
import { useRouter, usePathname } from "next/navigation";
import ZentraLoader from "@/components/ZentraLoader";
import { BootProvider, useBoot } from "@/components/BootContext";
import { getCurrentUser, getSession } from "@/lib/auth";
import { getModuleAccessCached } from "@/lib/modulos/module-access-cache";
import { isBootstrapSuperAdminEmail } from "@/lib/auth/super-admin-bootstrap-email";
import { AlertTriangle } from "lucide-react";
import {
  firstAccessibleHref,
  isModuleSlugGranted,
  pathRequiresModuleSlug,
} from "@/lib/modulos/route-slug-map";
import { slugsEfectivosPorRol } from "@/lib/roles/erp-role-access";
import { claveDeRutaReporte, puedeVerReporte } from "@/lib/reportes/permisos-reportes";
import { registrarIngresoUnaVez } from "@/lib/usuarios/registrar-ingreso";

const PUBLIC_ROUTES = ["/login"];
/**
 * El kiosco de fichaje (/fichar/<token>) es público: el empleado marca con el
 * token del puesto, sin iniciar sesión, y /api/public/fichar/[token] valida ese
 * token antes de escribir nada. src/app/fichar/layout.tsx decía que esto ya
 * estaba, pero solo se exceptuaba "/login" y el kiosco mandaba al login.
 *
 * Con la barra final a propósito: "/fichar" solo (que entrega el token) sigue
 * pidiendo sesión.
 */
const PUBLIC_PREFIXES = ["/fichar/"];

type ModuleAccess = {
  superAdmin: boolean;
  slugs: Set<string>;
  inactiveSlugs: Set<string>;
  strict: boolean;
  /** Qué reportes ve (script 90). "todos" = administración o sin configurar. */
  reportes: string[] | "todos";
};

/**
 * Wrapper exportado: envuelve la app con BootProvider para que el loader
 * se sincronice con el estado del Sidebar (sidebarReady).
 */
export default function AuthGuard({ children }: { children: React.ReactNode }) {
  return (
    <BootProvider>
      <AuthGuardInner>{children}</AuthGuardInner>
    </BootProvider>
  );
}

function AuthGuardInner({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const [loading, setLoading] = useState(true);
  const [access, setAccess] = useState<ModuleAccess | null>(null);
  const [blockedSlug, setBlockedSlug] = useState<string | null>(null);
  const { sidebarReady } = useBoot();
  const embebido = useSyncExternalStore(
    () => () => {},
    () => new URLSearchParams(window.location.search).get("embebido") === "1",
    () => false
  );

  const isPublic = useMemo(
    () => !!(pathname && (PUBLIC_ROUTES.includes(pathname) || PUBLIC_PREFIXES.some((p) => pathname.startsWith(p)))),
    [pathname]
  );

  useEffect(() => {
    if (isPublic) {
      setLoading(false);
      setAccess(null);
      return;
    }

    let cancelled = false;

    async function checkAuthAndModules() {
      setLoading(true);
      const session = await getSession();
      if (cancelled) return;
      if (!session) {
        router.push("/login");
        setLoading(false);
        return;
      }

      // Desde qué equipo entró (script 92): una vez por inicio de sesión, sin
      // esperar la respuesta.
      void registrarIngresoUnaVez(session.access_token);

      const { ok, data } = await getModuleAccessCached();
      if (cancelled) return;

      let superAdmin = false;
      let slugs: string[] = [];
      let inactiveSlugs: string[] = [];
      let strict = false;

      const bootstrapSuper = isBootstrapSuperAdminEmail(session.user.email ?? null);

      if (ok) {
        superAdmin = !!data.superAdmin || bootstrapSuper;
        slugs = Array.isArray(data.slugs) ? data.slugs : [];
        inactiveSlugs = Array.isArray(data.inactiveSlugs) ? data.inactiveSlugs : [];
        strict = !!data.strictAllowlist;
      } else {
        superAdmin = bootstrapSuper;
      }

      // El rol acota los módulos: un supervisor entra solo a los cierres de
      // caja (ver `slugsEfectivosPorRol`). Si esta lectura falla no se recorta
      // nada — el permiso de verdad lo aplica cada endpoint.
      let rolErp: string | null = null;
      // Un perfil puede abrir una pantalla que el nivel esconde (el vendedor
      // externo y las órdenes de venta). Si la lectura falla queda vacío y
      // rige la veda del nivel, que es lo de siempre.
      let facultades: string[] = [];
      let perfil: string | null = null;
      // Si la lectura falla no se recorta: la API de cada reporte igual controla.
      let reportes: string[] | "todos" = "todos";
      if (!superAdmin) {
        try {
          const cu = await getCurrentUser();
          rolErp = cu?.rol ?? null;
          if ((rolErp ?? "").trim() === "super_admin") superAdmin = true;
        } catch {
          /* sin fila usuarios en cliente */
        }
        if (!superAdmin) {
          try {
            const r = await fetch("/api/me/rol", { credentials: "include", cache: "no-store" });
            const j = await r.json();
            if (j?.success && Array.isArray(j.data?.facultades)) {
              facultades = j.data.facultades.filter((f: unknown): f is string => typeof f === "string");
            }
            if (j?.success && typeof j.data?.perfil === "string") perfil = j.data.perfil;
            if (j?.success) {
              const rp = j.data?.reportes;
              if (rp === "todos") reportes = "todos";
              else if (Array.isArray(rp)) reportes = rp.filter((x: unknown): x is string => typeof x === "string");
            }
          } catch {
            /* sin facultades: rige el nivel */
          }
        }
      }
      if (cancelled) return;

      setAccess({
        superAdmin,
        slugs: superAdmin ? new Set(slugs) : slugsEfectivosPorRol(new Set(slugs), rolErp, facultades, perfil),
        inactiveSlugs: new Set(inactiveSlugs),
        strict,
        reportes,
      });
      setLoading(false);
    }

    checkAuthAndModules();
    return () => {
      cancelled = true;
    };
  }, [isPublic, router]);

  useEffect(() => {
    if (loading || isPublic || !access || !pathname) {
      setBlockedSlug(null);
      return;
    }

    if (pathname.startsWith("/admin") && !access.superAdmin) {
      router.replace(
        firstAccessibleHref(access.slugs, {
          superAdmin: false,
          inactiveSlugs: access.inactiveSlugs,
          strict: access.strict,
        })
      );
      setBlockedSlug(null);
      return;
    }

    const slug = pathRequiresModuleSlug(pathname);
    if (
      slug &&
      !access.superAdmin &&
      !isModuleSlugGranted(slug, access.slugs, access.inactiveSlugs, { strict: access.strict })
    ) {
      // Landing por defecto ("/", dashboard): si el usuario NO tiene el módulo
      // dashboard (ej. un cajero con acceso acotado), en vez de bloquearlo con
      // "Módulo no habilitado" lo mandamos a su PRIMER módulo accesible (ej.
      // Caja). El login siempre redirige a "/", así que sin esto esos usuarios
      // quedaban trabados en la pantalla de bloqueo. Los deep-links a otros
      // módulos no permitidos sí muestran el bloqueo (correcto).
      const destino = firstAccessibleHref(access.slugs, {
        superAdmin: false,
        inactiveSlugs: access.inactiveSlugs,
        strict: access.strict,
      });
      // Solo redirigimos si hay un módulo real de destino. Si firstAccessibleHref
      // devuelve "/login" (el usuario no tiene NINGÚN módulo asignado) NO se
      // redirige — eso causaba un rebote a login. En ese caso mostramos el
      // bloqueo, que le dice al usuario que contacte al administrador.
      if (pathname === "/" && destino && destino !== "/" && destino !== "/login") {
        router.replace(destino);
        setBlockedSlug(null);
        return;
      }
      setBlockedSlug(slug);
      return;
    }
    // Un reporte que no le habilitaron (script 90): vuelve al índice, que
    // muestra solo los suyos.
    const claveReporte = claveDeRutaReporte(pathname);
    if (claveReporte && !access.superAdmin && !puedeVerReporte(claveReporte, access.reportes)) {
      router.replace("/reportes");
      setBlockedSlug(null);
      return;
    }
    setBlockedSlug(null);
  }, [pathname, access, loading, isPublic, router]);

  // Overlay de carga: el loader queda encima MIENTRAS children se montan en background.
  // Así el sidebar/dashboard ya están fetcheando sus datos al desaparecer el loader.
  // Esperamos a que termine la auth Y a que el Sidebar reporte que cargó sus módulos.
  //
  // Las pantallas sin Sidebar (la app del asesor, /m/asesor) no tienen a nadie
  // que avise "sidebarReady": si se lo esperara, el loader no se iría nunca y la
  // app quedaría cargando para siempre. Ahí alcanza con que termine la auth.
  // Lo mismo con una pantalla abierta dentro de un modal (?embebido=1, ver
  // AppShell): no lleva menú, así que no hay quién avise.
  const sinSidebar = (!!pathname && pathname.startsWith("/m/asesor")) || embebido;
  const showLoader = !isPublic && (loading || (!sinSidebar && !sidebarReady));

  if (blockedSlug && access) {
    const fallback = firstAccessibleHref(access.slugs, {
      superAdmin: access.superAdmin,
      inactiveSlugs: access.inactiveSlugs,
      strict: access.strict,
    });
    return (
      <div className="flex flex-col items-center justify-center min-h-screen px-6 text-center bg-gray-50">
        <div className="max-w-md w-full bg-white border border-gray-200 rounded-xl p-8">
          <AlertTriangle className="h-10 w-10 text-amber-500 mb-3" aria-hidden />
          <h1 className="text-lg font-semibold text-gray-900 mb-2">
            Módulo no habilitado para esta empresa.
          </h1>
          <p className="text-sm text-gray-600 mb-1">
            El módulo <code className="font-mono text-xs bg-gray-100 px-1.5 py-0.5 rounded">{blockedSlug}</code> no está activo en tu cuenta.
          </p>
          <p className="text-sm text-gray-600 mb-6">
            Si creés que esto es un error, contactá al administrador del sistema.
          </p>
          <Link
            href={fallback}
            className="inline-flex items-center justify-center rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 transition"
          >
            Volver al inicio
          </Link>
        </div>
      </div>
    );
  }

  return (
    <>
      {children}
      {showLoader ? <ZentraLoader overlay /> : null}
    </>
  );
}
