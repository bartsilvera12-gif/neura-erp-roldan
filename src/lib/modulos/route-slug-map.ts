/**
 * Asocia pathname del App Router a slug de `modulos.slug`.
 * `null` = no aplica gate de módulo (acceso con sesión).
 */

/** Orden del menú lateral (misma idea que Sidebar): primera entrada accesible = “home” sin dashboard. */
const SIDEBAR_SLUG_HREF_ORDER: { slug: string; href: string }[] = [
  { slug: "dashboard", href: "/" },
  { slug: "conversaciones", href: "/dashboard/conversaciones" },
  { slug: "historial-omnicanal", href: "/dashboard/historial-omnicanal" },
  { slug: "conversaciones-finalizadas", href: "/dashboard/conversaciones-finalizadas" },
  { slug: "monitoreo", href: "/dashboard/monitoreo" },
  { slug: "ventas", href: "/ventas" },
  { slug: "presupuestos", href: "/presupuestos" },
  { slug: "recetas", href: "/dashboard/recetas" },
  { slug: "reposicion", href: "/inventario/reposicion" },
  { slug: "inventario", href: "/inventario" },
  { slug: "clientes", href: "/clientes" },
  { slug: "compras", href: "/compras" },
  { slug: "proveedores", href: "/proveedores" },
  { slug: "sucursales", href: "/configuracion/sucursales" },
  { slug: "gastos", href: "/gastos" },
  // Antes que Reportes: un supervisor que solo tiene los cierres de caja
  // aterriza ahí, no en un hub al que no puede entrar.
  { slug: "cierres-caja", href: "/reportes/cajas" },
  { slug: "reportes", href: "/reportes" },
  { slug: "productos-a-vencer", href: "/reportes/productos-a-vencer" },
  // Cobranzas es un módulo aparte de Pagos (script 90, pedido del cliente).
  { slug: "cobranzas", href: "/cobranzas" },
  { slug: "pagos", href: "/pagos/proveedores" },
  { slug: "comisiones", href: "/comisiones" },
  { slug: "notas_credito", href: "/notas-credito" },
  { slug: "usuarios", href: "/usuarios" },
  { slug: "configuracion", href: "/configuracion" },
  { slug: "planes", href: "/planes" },
  { slug: "gestion-clientes", href: "/gestion-clientes" },
  { slug: "crm", href: "/crm" },
  { slug: "marketing", href: "/marketing" },
  { slug: "marketing_ops", href: "/dashboard/marketing-ops" },
  { slug: "sorteos", href: "/sorteos" },
  { slug: "campanas", href: "/dashboard/campanas" },
  { slug: "proyectos", href: "/dashboard/proyectos" },
  { slug: "rrhh", href: "/rrhh/empleados" },
  { slug: "contabilidad", href: "/reportes/libro-diario" },
  { slug: "consignataria", href: "/consignaciones" },
];

const OMNICANAL_DASHBOARD_SLUGS = [
  "conversaciones",
  "historial-omnicanal",
  "conversaciones-finalizadas",
  "monitoreo",
] as const;

function isOmnicanalDashboardSlug(slug: string): boolean {
  return (OMNICANAL_DASHBOARD_SLUGS as readonly string[]).includes(slug);
}

/**
 * Slugs otorgados explícitamente o por alias (p. ej. `clientes` incluye gestión de cartera).
 *
 * - `inactiveSlugs` opcional: slugs presentes en `empresa_modulos` con `activo=false`. Cuando un slug
 *   está en este set, ningún alias lo re-otorga (la desactivación explícita gana sobre el paquete legacy).
 * - `strict` opcional: si es `true`, se aplica allowlist estricta — solo `grantedSlugs` otorga acceso,
 *   los alias legacy (omnicanal → sub-slugs, clientes → gestion-clientes, ventas → notas_credito) NO
 *   otorgan nada. Pensado para instancias dedicadas monocliente donde `empresa_modulos` es la única
 *   fuente de verdad. Default `false` para compatibilidad multi-tenant.
 */
export function isModuleSlugGranted(
  routeSlug: string,
  grantedSlugs: Set<string>,
  inactiveSlugs?: Set<string>,
  opts?: { strict?: boolean }
): boolean {
  if (grantedSlugs.has(routeSlug)) return true;
  if (inactiveSlugs?.has(routeSlug)) return false;
  /**
   * `cierres-caja` es un SUB-permiso de Reportes, no un alias legacy: existe
   * para poder dar los cierres de caja SIN dar el resto de la reportería (el
   * supervisor, que controla el arqueo y anula, pero no mira rentabilidad ni
   * márgenes). Por eso se evalúa antes del modo estricto: quien ya tiene
   * `reportes` completo tiene que seguir entrando a los cierres igual que
   * antes, y si esto quedara debajo del `strict` se les cerraría la pantalla
   * a todos los que hoy entran.
   */
  if (routeSlug === "cierres-caja" && grantedSlugs.has("reportes")) return true;
  /**
   * Las cobranzas eran parte de Pagos y pasaron a su propio módulo (script
   * 90). Quien tiene Pagos las sigue viendo, también en modo estricto: si no,
   * hasta correr el script nadie podría registrar un cobro.
   */
  if (routeSlug === "cobranzas" && grantedSlugs.has("pagos") && !inactiveSlugs?.has("cobranzas")) return true;
  /**
   * Notas de crédito es un submódulo de Caja (`ventas`): quien tiene Caja entra,
   * también en modo estricto. El permiso fino es la facultad "gestionar_notas_credito".
   */
  if (routeSlug === "notas_credito" && grantedSlugs.has("ventas")) return true;
  if (opts?.strict) return false;
  // Paquete legacy: un solo permiso para todo el stack dashboard omnicanal.
  if (grantedSlugs.has("omnicanal") && isOmnicanalDashboardSlug(routeSlug)) return true;
  // Compatibilidad: quien solo tiene "conversaciones" sigue entrando a historial / finalizadas / monitoreo.
  if (
    grantedSlugs.has("conversaciones") &&
    routeSlug !== "conversaciones" &&
    isOmnicanalDashboardSlug(routeSlug)
  ) {
    return true;
  }
  if (routeSlug === "gestion-clientes" && grantedSlugs.has("clientes")) return true;
  if (routeSlug === "notas_credito" && grantedSlugs.has("ventas")) return true;
  return false;
}

/**
 * Acceso a un ítem del menú (super admin ve todo; resto según empresa_modulos ∩ usuario_modulos).
 *
 * - `inactiveSlugs` opcional: ver `isModuleSlugGranted`.
 * - `strict` opcional: ver `isModuleSlugGranted`. Permite ocultar items que no estén explícitamente
 *   activos en `empresa_modulos`, ignorando aliases legacy.
 */
export function canAccessSidebarSlug(
  slug: string,
  grantedSlugs: Set<string>,
  esSuperAdmin: boolean,
  inactiveSlugs?: Set<string>,
  opts?: { strict?: boolean }
): boolean {
  if (esSuperAdmin) return true;
  if (slug === "dashboard") return grantedSlugs.has("dashboard");
  return isModuleSlugGranted(slug, grantedSlugs, inactiveSlugs, opts);
}

/**
 * Ítems del menú que son un ATAJO a una pantalla que ya se alcanza desde otro
 * lado, y que por eso sobran para quien tiene las dos puertas.
 *
 * `cierres-caja` abre `/reportes/cajas`, que además es una tarjeta adentro del
 * hub de Reportes. El atajo existe por el permiso: al supervisor se le dan los
 * arqueos SIN darle el resto de la reportería —rentabilidad, márgenes, costos—,
 * y si la única puerta fuera la tarjeta habría que abrirle el hub entero.
 *
 * Pero a quien tiene Reportes completo el atajo le muestra dos veces el mismo
 * link, sin ninguna diferencia entre uno y otro. Para esa persona se oculta.
 */
const ATAJOS_REDUNDANTES: Record<string, string> = {
  "cierres-caja": "reportes",
};

/**
 * `true` si este ítem del menú es un atajo que ya está cubierto por otro módulo
 * al que la persona también entra. No cambia permisos: solo saca el duplicado.
 */
export function esAtajoRedundante(
  slug: string,
  grantedSlugs: Set<string>,
  esSuperAdmin: boolean,
  inactiveSlugs?: Set<string>,
  opts?: { strict?: boolean }
): boolean {
  const cubiertoPor = ATAJOS_REDUNDANTES[slug];
  if (!cubiertoPor) return false;
  return canAccessSidebarSlug(cubiertoPor, grantedSlugs, esSuperAdmin, inactiveSlugs, opts);
}

/** Primera ruta de app a la que puede entrar el usuario (p. ej. tras login en `/` sin módulo dashboard). */
export function firstAccessibleHref(
  grantedSlugs: Set<string>,
  opts?: { superAdmin?: boolean; inactiveSlugs?: Set<string>; strict?: boolean }
): string {
  if (opts?.superAdmin) return "/";
  for (const { slug, href } of SIDEBAR_SLUG_HREF_ORDER) {
    if (
      canAccessSidebarSlug(slug, grantedSlugs, false, opts?.inactiveSlugs, { strict: opts?.strict })
    ) {
      return href;
    }
  }
  return "/login";
}

export function pathRequiresModuleSlug(pathname: string): string | null {
  const p = pathname.split("?")[0] ?? pathname;
  if (!p) return null;
  if (p === "/") return "dashboard";
  if (p.startsWith("/login")) return null;
  if (p.startsWith("/admin")) return null;
  if (p.startsWith("/api")) return null;
  if (p.startsWith("/usuarios")) return "usuarios";

  if (p.startsWith("/dashboard")) {
    if (p.startsWith("/dashboard/marketing-ops")) return "marketing_ops";
    if (p.startsWith("/dashboard/proyectos")) return "proyectos";
    if (p.startsWith("/dashboard/conversaciones-finalizadas")) return "conversaciones-finalizadas";
    if (p.startsWith("/dashboard/historial-omnicanal")) return "historial-omnicanal";
    if (p.startsWith("/dashboard/monitoreo")) return "monitoreo";
    if (p.startsWith("/dashboard/sorteos")) return "sorteos";
    if (p.startsWith("/dashboard/campanas")) return "campanas";
    if (p.startsWith("/dashboard/recetas")) return "recetas";
    if (p.startsWith("/dashboard/conversaciones")) return "conversaciones";
    return "conversaciones";
  }
  if (p.startsWith("/notas-credito")) return "notas_credito";
  if (p.startsWith("/presupuestos")) return "presupuestos";
  if (p.startsWith("/ventas")) return "ventas";
  // Más específico primero: Reposición es su propio módulo, no Inventario.
  if (p.startsWith("/inventario/reposicion")) return "reposicion";
  if (p.startsWith("/inventario")) return "inventario";
  if (p.startsWith("/clientes")) return "clientes";
  if (p.startsWith("/proveedores")) return "proveedores";
  if (p.startsWith("/compras")) return "compras";
  // La orden de compra es el pedido previo a la compra: mismo permiso. No cae
  // en el `startsWith("/compras")` de arriba porque la ruta es /ordenes-compra.
  if (p.startsWith("/ordenes-compra")) return "compras";
  // El tipo de cambio es lo que convierte una compra en dólares a guaraníes:
  // su permiso es el de Compras, no un módulo aparte.
  if (p.startsWith("/tipos-cambio")) return "compras";
  if (p.startsWith("/gastos")) return "gastos";
  // Más específico primero: el reporte de productos a vencer es su propio módulo.
  if (p.startsWith("/reportes/productos-a-vencer")) return "productos-a-vencer";
  // Libros contables y el paquete de cierre: módulo Contabilidad, no Reportes
  // operativos. El paquete junta los libros en un ZIP, así que si alguien tiene
  // Reportes pero no Contabilidad tampoco tiene que poder bajárselo de una.
  if (
    p.startsWith("/reportes/libro-diario") ||
    p.startsWith("/reportes/libro-mayor") ||
    p.startsWith("/reportes/libro-ventas") ||
    p.startsWith("/reportes/libro-compras") ||
    p.startsWith("/reportes/paquete-mensual") ||
    // El punto de equilibrio muestra márgenes, costos y gastos del mes: es el
    // mismo permiso que los libros, no el de Reportes operativos.
    p.startsWith("/reportes/punto-equilibrio")
  ) {
    return "contabilidad";
  }
  // Los cierres de caja tienen su propio permiso para que el supervisor pueda
  // entrar solo acá. Quien tiene `reportes` completo también entra: lo
  // resuelve `isModuleSlugGranted`.
  if (p.startsWith("/reportes/cajas")) return "cierres-caja";
  // El reporte de cobranzas es del módulo Cobranzas, no de la reportería.
  if (p.startsWith("/reportes/cobranzas") || p.startsWith("/cobranzas") || p.startsWith("/cobros")) return "cobranzas";
  if (p.startsWith("/reportes")) return "reportes";
  if (p.startsWith("/pagos")) return "pagos";
  if (p.startsWith("/comisiones")) return "comisiones";
  if (p.startsWith("/configuracion")) {
    // Las pantallas de configuración pertenecen al módulo que las usa: así un tenant
    // puede tener Sucursales o Contabilidad sin abrirle Configuración completa.
    if (p.startsWith("/configuracion/sucursales")) return "sucursales";
    // Los bancos y cajas se dan de alta acá, pero el módulo dueño es Pagos:
    // sin esto la pantalla existe y no hay forma de llegar sin Configuración.
    if (p.startsWith("/configuracion/entidades-bancarias")) return "pagos";
    if (p.startsWith("/configuracion/plan-de-cuentas")) return "contabilidad";
    if (p.startsWith("/configuracion/contable")) return "contabilidad";
    if (p.startsWith("/configuracion/rrhh")) return "rrhh";
    if (p.startsWith("/configuracion/categorias-cliente")) return "clientes";
    if (p.startsWith("/configuracion/crm")) return "crm";
    if (p.startsWith("/configuracion/canales")) return "conversaciones";
    if (p.startsWith("/configuracion/colas")) return "conversaciones";
    if (p.startsWith("/configuracion/conversaciones")) return "conversaciones";
    if (p.startsWith("/configuracion/omnicanal-")) return "conversaciones";
    if (p.startsWith("/configuracion/facturacion")) return "ventas";
    return "configuracion";
  }
  if (p.startsWith("/planes")) return "planes";
  if (p.startsWith("/gestion-clientes")) return "gestion-clientes";
  if (p.startsWith("/crm")) return "crm";
  if (p.startsWith("/marketing")) return "marketing";
  if (p.startsWith("/sorteos")) return "sorteos";
  if (p.startsWith("/consignaciones")) return "consignataria";
  // Rutas que no tenían gate y quedaban accesibles con solo estar logueado.
  if (p.startsWith("/rrhh")) return "rrhh";
  if (p.startsWith("/depositos")) return "inventario";
  if (p.startsWith("/notas-remision")) return "notas_remision";
  if (p.startsWith("/ordenes-venta")) return "ordenes_venta";
  if (p.startsWith("/facturas")) return "ventas";
  if (p.startsWith("/cobros")) return "pagos";
  return null;
}
