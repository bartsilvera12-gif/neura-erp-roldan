/**
 * Helpers server-side para el modulo Caja (1 sola caja por empresa).
 */
import type { AppSupabaseClient } from "@/lib/supabase/schema";
import type {
  Caja,
  CajaDetalle,
  CajaDetalleVenta,
  CajaDetalleMovimiento,
  CajaMovimiento,
  CajaResumen,
  CajaReporteRow,
  CajasReporte,
  EstadoCaja,
  MedioPagoCaja,
  TipoMovimientoCaja,
} from "./types";
import { calcularTotalArqueo, normalizarArqueo, type ArqueoItem } from "./denominaciones";
import { applyTokenSearch } from "@/lib/productos/token-search";

function num(v: unknown): number {
  const n = typeof v === "number" ? v : Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Lee `ventas` pidiendo además `anticipo_aplicado`, y si la base todavía no
 * tiene esa columna (script 50 sin correr) repite la consulta sin ella.
 *
 * POR QUÉ ES NECESARIO Y NO PARANOIA: PostgREST rechaza la consulta COMPLETA
 * cuando una columna del select no existe (42703) — no devuelve null en ese
 * campo. Sin este reintento, agregar la columna al select dejaría el arqueo y
 * el reporte de cajas sin NINGUNA venta hasta que alguien corra el script.
 */
async function leerVentasConAnticipo<T>(
  consultar: (columnas: string) => PromiseLike<{ data: unknown; error: { message?: string } | null }>,
  columnasBase: string
): Promise<{ data: T[]; error: { message?: string } | null }> {
  const r = await consultar(`${columnasBase}, anticipo_aplicado`);
  if (!r.error) return { data: (r.data ?? []) as T[], error: null };
  if (/anticipo_aplicado/.test(r.error.message ?? "")) {
    const r2 = await consultar(columnasBase);
    return { data: (r2.data ?? []) as T[], error: r2.error };
  }
  return { data: [], error: r.error };
}

/**
 * Cuánto de esta venta lo puso un anticipo del cliente: plata que entró al
 * cajón en un turno ANTERIOR, que ese arqueo ya contó. No se vuelve a contar
 * hoy — si no, el cajero cerraría con un faltante que no cometió.
 */
function anticipoDe(v: { anticipo_aplicado?: number | string | null }): number {
  const n = num(v.anticipo_aplicado);
  return n > 0 ? n : 0;
}

const CAJA_COLS =
  "id, numero_caja, estado, abierta_por, cerrada_por, fecha_apertura, fecha_cierre, " +
  "monto_apertura, monto_cierre_contado, monto_esperado_efectivo, diferencia, " +
  "observacion_apertura, observacion_cierre, arqueo_apertura_json, arqueo_cierre_json";

/**
 * Diferencia arrastrada del turno anterior (punto 5.5).
 *
 * Va en una consulta aparte y no en CAJA_COLS a propósito: esas columnas
 * llegan con el script 25, y si se pidieran en el SELECT principal, una base
 * sin migrar dejaría de poder abrir, cerrar y consultar cajas — todo el
 * módulo, no solo el renglón nuevo.
 *
 * Nunca lanza: sin el dato, la diferencia arrastrada es cero, que es
 * exactamente como se comportaba antes.
 */
async function leerArrastre(
  sb: AppSupabaseClient,
  empresaId: string,
  cajaId: string
): Promise<number> {
  try {
    const r = await sb
      .from("cajas")
      .select("diferencia_arrastrada")
      .eq("empresa_id", empresaId)
      .eq("id", cajaId)
      .maybeSingle();
    if (r.error) return 0;
    return num((r.data as { diferencia_arrastrada?: number | string } | null)?.diferencia_arrastrada ?? 0);
  } catch {
    return 0;
  }
}

interface CajaRow {
  id: string;
  numero_caja: number | string;
  estado: string;
  abierta_por: string | null;
  cerrada_por: string | null;
  fecha_apertura: string;
  fecha_cierre: string | null;
  monto_apertura: number | string;
  monto_cierre_contado: number | string | null;
  monto_esperado_efectivo: number | string | null;
  diferencia: number | string | null;
  observacion_apertura: string | null;
  observacion_cierre: string | null;
  arqueo_apertura_json: ArqueoItem[] | null;
  arqueo_cierre_json: ArqueoItem[] | null;
}

/** Normaliza el estado del turno a uno de los 3 válidos. */
function estadoCaja(v: string): EstadoCaja {
  return v === "cerrada" ? "cerrada" : v === "en_cierre" ? "en_cierre" : "abierta";
}

function mapCaja(r: CajaRow): Caja {
  return {
    id: r.id,
    numero_caja: num(r.numero_caja) || 1,
    estado: estadoCaja(r.estado),
    abierta_por: r.abierta_por,
    cerrada_por: r.cerrada_por,
    fecha_apertura: r.fecha_apertura,
    fecha_cierre: r.fecha_cierre,
    monto_apertura: num(r.monto_apertura),
    monto_cierre_contado:
      r.monto_cierre_contado == null ? null : num(r.monto_cierre_contado),
    monto_esperado_efectivo:
      r.monto_esperado_efectivo == null ? null : num(r.monto_esperado_efectivo),
    diferencia: r.diferencia == null ? null : num(r.diferencia),
    observacion_apertura: r.observacion_apertura,
    observacion_cierre: r.observacion_cierre,
    arqueo_apertura_json: r.arqueo_apertura_json ?? null,
    arqueo_cierre_json: r.arqueo_cierre_json ?? null,
  };
}

/** Devuelve la caja abierta actual de la empresa (o null). */
export async function getCajaAbierta(
  sb: AppSupabaseClient,
  empresaId: string,
  sucursalId: string | null = null
): Promise<Caja | null> {
  let q = sb
    .from("cajas")
    .select(CAJA_COLS)
    .eq("empresa_id", empresaId)
    .eq("estado", "abierta");
  if (sucursalId) q = q.eq("sucursal_id", sucursalId);
  const r = await q.order("fecha_apertura", { ascending: false }).limit(1).maybeSingle();
  if (r.error) throw new Error(r.error.message);
  return r.data ? mapCaja(r.data as unknown as CajaRow) : null;
}

/** Cajas ACTIVAS (abiertas o en cierre/conteo) de la sucursal, por número. */
export async function listarCajasActivas(
  sb: AppSupabaseClient,
  empresaId: string,
  sucursalId: string | null = null
): Promise<Caja[]> {
  let q = sb
    .from("cajas")
    .select(CAJA_COLS)
    .eq("empresa_id", empresaId)
    .in("estado", ["abierta", "en_cierre"]);
  if (sucursalId) q = q.eq("sucursal_id", sucursalId);
  const r = await q.order("numero_caja", { ascending: true });
  if (r.error) throw new Error(r.error.message);
  return ((r.data ?? []) as unknown as CajaRow[]).map(mapCaja);
}

/** Estado de todas las cajas activas (abiertas/en_cierre) con su resumen/arqueo en vivo. */
export async function getEstadoCajas(
  sb: AppSupabaseClient,
  empresaId: string,
  sucursalId: string | null = null
): Promise<CajaResumen[]> {
  const cajas = await listarCajasActivas(sb, empresaId, sucursalId);
  const resumenes = await Promise.all(cajas.map((c) => computeResumen(sb, empresaId, c)));
  return resumenes;
}

/** Números de caja actualmente activos en la sucursal (para asignar el próximo libre). */
async function numerosActivos(
  sb: AppSupabaseClient,
  empresaId: string,
  sucursalId: string | null = null
): Promise<number[]> {
  let q = sb
    .from("cajas")
    .select("numero_caja")
    .eq("empresa_id", empresaId)
    .in("estado", ["abierta", "en_cierre"]);
  if (sucursalId) q = q.eq("sucursal_id", sucursalId);
  const r = await q;
  if (r.error) throw new Error(r.error.message);
  return ((r.data ?? []) as Array<{ numero_caja: number | string }>).map((x) => num(x.numero_caja) || 1);
}

/** Historial de cajas de la sucursal (mas reciente primero). */
export async function listarCajas(
  sb: AppSupabaseClient,
  empresaId: string,
  sucursalId: string | null = null,
  limit = 50
): Promise<Caja[]> {
  let q = sb
    .from("cajas")
    .select(CAJA_COLS)
    .eq("empresa_id", empresaId);
  if (sucursalId) q = q.eq("sucursal_id", sucursalId);
  const r = await q.order("fecha_apertura", { ascending: false }).limit(limit);
  if (r.error) throw new Error(r.error.message);
  return ((r.data ?? []) as unknown as CajaRow[]).map(mapCaja);
}

/**
 * Reporte de cierres de caja por rango de fechas (turnos abiertos en el
 * rango). Agrega ventas y movimientos en lote (2 queries totales, sin N+1)
 * y resuelve los nombres de quien abrio/cerro cada turno.
 */
export async function getReporteCajas(
  sb: AppSupabaseClient,
  empresaId: string,
  rango: { start: string; end: string; desde: string; hasta: string },
  sucursalId: string | null = null
): Promise<CajasReporte> {
  // 1) Cajas cuyo turno abrio dentro del rango.
  let cQb = sb
    .from("cajas")
    .select(CAJA_COLS)
    .eq("empresa_id", empresaId)
    .gte("fecha_apertura", rango.start)
    .lte("fecha_apertura", rango.end);
  if (sucursalId) cQb = cQb.eq("sucursal_id", sucursalId);
  const cQ = await cQb.order("fecha_apertura", { ascending: false });
  if (cQ.error) throw new Error(cQ.error.message);
  const cajas = ((cQ.data ?? []) as unknown as CajaRow[]).map(mapCaja);

  const empty: CajasReporte = {
    desde: rango.desde,
    hasta: rango.hasta,
    totales: {
      cantidad_cajas: 0,
      cajas_abiertas: 0,
      cajas_cerradas: 0,
      total_vendido: 0,
      total_efectivo: 0,
      total_tarjeta: 0,
      total_transferencia: 0,
      total_cheque: 0,
      total_diferencia: 0,
      faltantes: 0,
      sobrantes: 0,
      cajas_con_diferencia: 0,
    },
    cajas: [],
  };
  if (cajas.length === 0) return empty;

  const cajaIds = cajas.map((c) => c.id);

  // 2) Ventas de esas cajas (en lote).
  const vQ = await leerVentasConAnticipo<{
    id: string;
    caja_id: string | null;
    total: number | string;
    metodo_pago: string | null;
    tipo_venta: string | null;
    estado: string | null;
    anticipo_aplicado?: number | string | null;
  }>(
    (cols) => sb.from("ventas").select(cols).eq("empresa_id", empresaId).in("caja_id", cajaIds),
    "id, caja_id, total, metodo_pago, tipo_venta, estado"
  );
  if (vQ.error) throw new Error(vQ.error.message ?? "No se pudieron leer las ventas del turno.");
  const ventas = vQ.data;

  // 2b) Desglose por metodo desde ventas_pagos_detalle (pago mixto).
  //     Solo lo cargamos para las ventas de estos turnos.
  const ventaIds = ventas.map((v) => v.id);
  type PagosBreakdown = { efectivo: number; tarjeta: number; transferencia: number; cheque: number };
  const pagosByVenta = new Map<string, PagosBreakdown>();
  if (ventaIds.length > 0) {
    const pdQ = await sb
      .from("ventas_pagos_detalle")
      .select("venta_id, metodo_pago, monto")
      .eq("empresa_id", empresaId)
      .in("venta_id", ventaIds);
    if (!pdQ.error) {
      const rows = (pdQ.data ?? []) as unknown as Array<{
        venta_id: string;
        metodo_pago: string | null;
        monto: number | string;
      }>;
      for (const r of rows) {
        let b = pagosByVenta.get(r.venta_id);
        if (!b) {
          b = { efectivo: 0, tarjeta: 0, transferencia: 0, cheque: 0 };
          pagosByVenta.set(r.venta_id, b);
        }
        const monto = num(r.monto);
        /*
          ── EL CHEQUE NO ES EFECTIVO ──────────────────────────────────────
          Este `else` mandaba a efectivo TODO lo que no fuera tarjeta ni
          transferencia, cheque incluido. En el pago mixto eso no es solo un
          número mal en el resumen: el efectivo ESPERADO del arqueo sale de
          acá, así que a la cajera le aparecía un faltante del tamaño del
          cheque, y el cheque mismo no figuraba en ningún lado.
          Sigue cayendo a efectivo lo que no tiene medio cargado ("otro",
          null): eso sí es plata del cajón mientras no se diga otra cosa.
        */
        if (r.metodo_pago === "tarjeta") b.tarjeta += monto;
        else if (r.metodo_pago === "transferencia") b.transferencia += monto;
        else if (r.metodo_pago === "cheque") b.cheque += monto;
        else b.efectivo += monto;
      }
    }
  }

  // 3) Movimientos activos de esas cajas (en lote).
  const mQ = await sb
    .from("caja_movimientos")
    .select("caja_id, tipo, monto, medio_pago, venta_id")
    .eq("empresa_id", empresaId)
    .in("caja_id", cajaIds)
    .is("anulado_at", null);
  if (mQ.error) throw new Error(mQ.error.message);
  const movs = (mQ.data ?? []) as unknown as Array<{
    caja_id: string | null;
    tipo: string;
    monto: number | string;
    medio_pago: string | null;
    venta_id: string | null;
  }>;

  // 4) Nombres de usuarios (abierta_por / cerrada_por).
  const userIds = [
    ...new Set(
      cajas.flatMap((c) => [c.abierta_por, c.cerrada_por]).filter((x): x is string => !!x)
    ),
  ];
  const nombrePorUsuario = new Map<string, string>();
  if (userIds.length > 0) {
    const uQ = await sb
      .from("usuarios")
      .select("id, nombre, email")
      .eq("empresa_id", empresaId)
      .in("id", userIds);
    if (!uQ.error) {
      for (const u of (uQ.data ?? []) as Array<{ id: string; nombre: string | null; email: string | null }>) {
        nombrePorUsuario.set(u.id, (u.nombre?.trim() || u.email?.trim() || "—") as string);
      }
    }
  }

  // 5) Acumuladores por caja.
  type Acc = {
    cantidad_ventas: number;
    total_vendido: number;
    total_efectivo: number;
    total_tarjeta: number;
    total_transferencia: number;
    total_cheque: number;
    ingresos_efectivo: number;
    egresos_efectivo: number;
    retiros_efectivo: number;
    ajustes_efectivo: number;
  };
  const accById = new Map<string, Acc>();
  const newAcc = (): Acc => ({
    cantidad_ventas: 0,
    total_vendido: 0,
    total_efectivo: 0,
    total_tarjeta: 0,
    total_transferencia: 0,
    total_cheque: 0,
    ingresos_efectivo: 0,
    egresos_efectivo: 0,
    retiros_efectivo: 0,
    ajustes_efectivo: 0,
  });
  for (const id of cajaIds) accById.set(id, newAcc());

  // Ventas totalmente devueltas: se excluyen del reporte junto con su caja_movimiento
  // asociado (via venta_id) para que EFECTIVO y ESPERADO reflejen el neto real.
  const ventasDevueltas = new Set(
    ventas.filter((v) => v.estado === "devuelta_total").map((v) => v.id)
  );

  for (const v of ventas) {
    if (!v.caja_id || v.estado === "anulada" || v.estado === "devuelta_total") continue;
    const a = accById.get(v.caja_id);
    if (!a) continue;
    const t = num(v.total);
    a.cantidad_ventas++;
    a.total_vendido += t;
    // Ventas a credito: NO entra plata a caja al momento de la venta.
    // Se cuentan en total_vendido pero no en ningun medio de pago.
    // El cobro efectivo llega despues via cobros_clientes.
    if ((v.tipo_venta ?? "").toLowerCase() === "credito") continue;
    // Si es mixto (o hay pagos_detalle registrados), usar el desglose real.
    const bk = pagosByVenta.get(v.id);
    // Lo cobrado HOY: el total menos la parte que puso un anticipo viejo. En
    // el pago mixto no hace falta restar: el desglose ya tiene solo lo de hoy.
    const cobradoHoy = t - anticipoDe(v);
    if (v.metodo_pago === "mixto" && bk) {
      a.total_efectivo += bk.efectivo;
      a.total_tarjeta += bk.tarjeta;
      a.total_transferencia += bk.transferencia;
      a.total_cheque += bk.cheque;
    } else if (v.metodo_pago === "tarjeta") a.total_tarjeta += cobradoHoy;
    else if (v.metodo_pago === "cheque") a.total_cheque += cobradoHoy;
    else if (v.metodo_pago === "transferencia") a.total_transferencia += cobradoHoy;
    else a.total_efectivo += cobradoHoy;
  }

  for (const m of movs) {
    if (!m.caja_id) continue;
    // Si es reembolso/diferencia de una venta que ya excluimos por devuelta_total, saltarlo.
    if (m.venta_id && ventasDevueltas.has(m.venta_id)) continue;
    const a = accById.get(m.caja_id);
    if (!a) continue;
    if ((m.medio_pago ?? "efectivo") !== "efectivo") continue;
    const monto = num(m.monto);
    if (m.tipo === "ingreso") a.ingresos_efectivo += monto;
    else if (m.tipo === "egreso") a.egresos_efectivo += monto;
    else if (m.tipo === "retiro") a.retiros_efectivo += monto;
    else if (m.tipo === "ajuste") a.ajustes_efectivo += monto;
  }

  // 6) Filas + totales.
  const filas: CajaReporteRow[] = cajas.map((c) => {
    const a = accById.get(c.id) ?? newAcc();
    const efectivoEsperado =
      c.monto_apertura +
      a.total_efectivo +
      a.ingresos_efectivo -
      a.egresos_efectivo -
      a.retiros_efectivo +
      a.ajustes_efectivo;
    return {
      id: c.id,
      numero_caja: c.numero_caja,
      estado: c.estado,
      fecha_apertura: c.fecha_apertura,
      fecha_cierre: c.fecha_cierre,
      abierta_por_nombre: c.abierta_por ? nombrePorUsuario.get(c.abierta_por) ?? null : null,
      cerrada_por_nombre: c.cerrada_por ? nombrePorUsuario.get(c.cerrada_por) ?? null : null,
      monto_apertura: c.monto_apertura,
      cantidad_ventas: a.cantidad_ventas,
      total_vendido: a.total_vendido,
      total_efectivo: a.total_efectivo,
      total_tarjeta: a.total_tarjeta,
      total_transferencia: a.total_transferencia,
      total_cheque: a.total_cheque,
      ingresos_efectivo: a.ingresos_efectivo,
      egresos_efectivo: a.egresos_efectivo,
      retiros_efectivo: a.retiros_efectivo,
      ajustes_efectivo: a.ajustes_efectivo,
      efectivo_esperado: efectivoEsperado,
      monto_esperado_efectivo: c.monto_esperado_efectivo,
      monto_cierre_contado: c.monto_cierre_contado,
      diferencia: c.diferencia,
      observacion_cierre: c.observacion_cierre,
      arqueo_apertura_json: c.arqueo_apertura_json,
      arqueo_cierre_json: c.arqueo_cierre_json,
    };
  });

  const totales = empty.totales;
  totales.cantidad_cajas = filas.length;
  for (const f of filas) {
    if (f.estado === "cerrada") totales.cajas_cerradas++;
    else totales.cajas_abiertas++;
    totales.total_vendido += f.total_vendido;
    totales.total_efectivo += f.total_efectivo;
    totales.total_tarjeta += f.total_tarjeta;
    totales.total_transferencia += f.total_transferencia;
    if (f.diferencia != null && f.diferencia !== 0) {
      totales.cajas_con_diferencia++;
      totales.total_diferencia += f.diferencia;
      if (f.diferencia < 0) totales.faltantes += -f.diferencia;
      else totales.sobrantes += f.diferencia;
    }
  }

  return { desde: rango.desde, hasta: rango.hasta, totales, cajas: filas };
}

/**
 * Detalle de UN turno de caja para el reporte: cabecera agregada (misma forma
 * que una fila de getReporteCajas) + las ventas y movimientos manuales
 * individuales realizados durante el turno (para el "Ver detalles").
 */
export async function getDetalleCaja(
  sb: AppSupabaseClient,
  empresaId: string,
  cajaId: string,
  sucursalId: string | null = null
): Promise<CajaDetalle | null> {
  let cQb = sb
    .from("cajas")
    .select(CAJA_COLS)
    .eq("empresa_id", empresaId)
    .eq("id", cajaId);
  if (sucursalId) cQb = cQb.eq("sucursal_id", sucursalId);
  const cQ = await cQb.maybeSingle();
  if (cQ.error) throw new Error(cQ.error.message);
  if (!cQ.data) return null;
  const caja = mapCaja(cQ.data as unknown as CajaRow);

  // Ventas individuales del turno (cronológico).
  const vQ = await leerVentasConAnticipo<{
    id: string;
    numero_control: string | null;
    fecha: string;
    metodo_pago: string | null;
    tipo_venta: string | null;
    total: number | string;
    estado: string | null;
    usuario_nombre: string | null;
    vendedor_nombre: string | null;
    cliente_id: string | null;
    anulacion_motivo: string | null;
    anticipo_aplicado?: number | string | null;
  }>(
    (cols) =>
      sb
        .from("ventas")
        .select(cols)
        .eq("empresa_id", empresaId)
        .eq("caja_id", cajaId)
        .order("fecha", { ascending: true }),
    "id, numero_control, fecha, metodo_pago, tipo_venta, total, estado, usuario_nombre, vendedor_nombre, cliente_id, anulacion_motivo"
  );
  if (vQ.error) throw new Error(vQ.error.message ?? "No se pudieron leer las ventas del turno.");
  const ventasRaw = vQ.data;

  // Nombres de los clientes del turno (punto 5.2). Una sola consulta para
  // todos: un cierre con cincuenta ventas no puede hacer cincuenta consultas.
  const clienteIds = [...new Set(ventasRaw.map((v) => v.cliente_id).filter((x): x is string => Boolean(x)))];
  const nombreCliente = new Map<string, string>();
  if (clienteIds.length > 0) {
    const clQ = await sb
      .from("clientes")
      .select("id, nombre, empresa, nombre_contacto, nombre_facturacion")
      .eq("empresa_id", empresaId)
      .in("id", clienteIds.slice(0, 1000));
    for (const c of (clQ.data ?? []) as Array<Record<string, unknown>>) {
      const t = (v: unknown) => (typeof v === "string" ? v.trim() : "");
      nombreCliente.set(
        String(c.id),
        t(c.nombre_facturacion) || t(c.empresa) || t(c.nombre_contacto) || t(c.nombre)
      );
    }
  }

  const ventas: CajaDetalleVenta[] = ventasRaw.map((v) => ({
    id: v.id,
    numero_control: v.numero_control,
    fecha: v.fecha,
    metodo_pago: (v.metodo_pago ?? "efectivo") as MedioPagoCaja,
    tipo_venta: v.tipo_venta,
    total: num(v.total),
    estado: v.estado,
    usuario_nombre: v.usuario_nombre,
    // Quién vendió, que no siempre es quién cobró: el cierre tiene que poder
    // contestar las dos preguntas.
    vendedor_nombre: v.vendedor_nombre,
    cliente_nombre: v.cliente_id ? (nombreCliente.get(v.cliente_id) || null) : null,
    anulacion_motivo: v.anulacion_motivo,
    desglose_pago: null, // se rellena mas abajo cuando la venta es mixto
    anticipo_aplicado: anticipoDe(v),
  }));

  // Movimientos manuales activos del turno (cronológico).
  const mQ = await sb
    .from("caja_movimientos")
    .select(
      "id, caja_id, tipo, concepto, monto, medio_pago, usuario_id, usuario_email, observacion, created_at, venta_id, tipo_egreso, proveedor, adjuntos"
    )
    .eq("empresa_id", empresaId)
    .eq("caja_id", cajaId)
    .is("anulado_at", null)
    .order("created_at", { ascending: true });
  if (mQ.error) throw new Error(mQ.error.message);
  const movsRaw = (mQ.data ?? []) as unknown as Array<{
    id: string;
    caja_id: string;
    tipo: string;
    concepto: string;
    monto: number | string;
    medio_pago: string | null;
    usuario_id: string | null;
    usuario_email: string | null;
    observacion: string | null;
    created_at: string;
    venta_id: string | null;
  }>;
  const ventasDevueltasSet = new Set(
    ventas.filter((v) => v.estado === "devuelta_total").map((v) => v.id)
  );
  // Filtramos aca los movimientos que son reembolso/diferencia de una venta devuelta_total:
  // no deben contarse (la venta tampoco se cuenta) y no deben aparecer en la linea de tiempo.
  const movs = movsRaw.filter((m) => !(m.venta_id && ventasDevueltasSet.has(m.venta_id)));

  // Desglose por metodo desde ventas_pagos_detalle (para pago mixto).
  const detalleIds = ventas.map((v) => v.id);
  const detallePagos = new Map<string, { efectivo: number; tarjeta: number; transferencia: number; cheque: number }>();
  if (detalleIds.length > 0) {
    const pdQ = await sb
      .from("ventas_pagos_detalle")
      .select("venta_id, metodo_pago, monto")
      .eq("empresa_id", empresaId)
      .in("venta_id", detalleIds);
    if (!pdQ.error) {
      for (const r of (pdQ.data ?? []) as Array<{ venta_id: string; metodo_pago: string | null; monto: number | string }>) {
        let b = detallePagos.get(r.venta_id);
        if (!b) { b = { efectivo: 0, tarjeta: 0, transferencia: 0, cheque: 0 }; detallePagos.set(r.venta_id, b); }
        const monto = num(r.monto);
        /*
          ── EL CHEQUE NO ES EFECTIVO ──────────────────────────────────────
          Este `else` mandaba a efectivo TODO lo que no fuera tarjeta ni
          transferencia, cheque incluido. En el pago mixto eso no es solo un
          número mal en el resumen: el efectivo ESPERADO del arqueo sale de
          acá, así que a la cajera le aparecía un faltante del tamaño del
          cheque, y el cheque mismo no figuraba en ningún lado.
          Sigue cayendo a efectivo lo que no tiene medio cargado ("otro",
          null): eso sí es plata del cajón mientras no se diga otra cosa.
        */
        if (r.metodo_pago === "tarjeta") b.tarjeta += monto;
        else if (r.metodo_pago === "transferencia") b.transferencia += monto;
        else if (r.metodo_pago === "cheque") b.cheque += monto;
        else b.efectivo += monto;
      }
    }
  }
  // Anexar el desglose a cada venta mixta para que el cliente lo pueda mostrar.
  for (const v of ventas) {
    if (v.metodo_pago === "mixto") {
      v.desglose_pago = detallePagos.get(v.id) ?? null;
    }
  }

  // Acumuladores para la cabecera (misma lógica que getReporteCajas).
  let cantidadVentas = 0,
    totalVendido = 0,
    totalEfectivo = 0,
    totalTarjeta = 0,
    totalTransferencia = 0,
    totalCheque = 0;
  for (const v of ventas) {
    if (v.estado === "anulada" || v.estado === "devuelta_total") continue;
    cantidadVentas++;
    totalVendido += v.total;
    // Ventas a credito: no impactan la caja hasta que se cobren via cobros_clientes.
    if ((v.tipo_venta ?? "").toLowerCase() === "credito") continue;
    const bk = detallePagos.get(v.id);
    // Lo cobrado HOY: el total menos lo que puso un anticipo de un turno
    // anterior. En el pago mixto el desglose ya trae solo lo de hoy.
    const cobradoHoy = v.total - anticipoDe(v);
    if (v.metodo_pago === "mixto" && bk) {
      totalEfectivo += bk.efectivo;
      totalTarjeta += bk.tarjeta;
      totalTransferencia += bk.transferencia;
    } else if (v.metodo_pago === "tarjeta") totalTarjeta += cobradoHoy;
    else if (v.metodo_pago === "transferencia") totalTransferencia += cobradoHoy;
    // El cheque no es efectivo: queda fuera del arqueo del cajón.
    else if (v.metodo_pago === "cheque") totalCheque += cobradoHoy;
    else totalEfectivo += cobradoHoy;
  }
  let ingresosEf = 0,
    egresosEf = 0,
    retirosEf = 0,
    ajustesEf = 0;
  for (const m of movs) {
    if ((m.medio_pago ?? "efectivo") !== "efectivo") continue;
    const monto = num(m.monto);
    if (m.tipo === "ingreso") ingresosEf += monto;
    else if (m.tipo === "egreso") egresosEf += monto;
    else if (m.tipo === "retiro") retirosEf += monto;
    else if (m.tipo === "ajuste") ajustesEf += monto;
  }
  // ── Anticipos cobrados en este turno (puntos 5.3 y 5.6) ─────────────────
  // Van aparte de las ventas: es plata que entro pero que todavia se le debe
  // al cliente en mercaderia. Si el script 25 no se corrio, la tabla no existe
  // y el resumen sigue andando sin ese renglon.
  let totalAnticipos = 0;
  let anticiposEfectivo = 0;
  {
    const aQ = await sb
      .from("anticipos")
      .select("monto, medio_pago, estado")
      .eq("empresa_id", empresaId)
      .eq("caja_id", caja.id)
      .neq("estado", "anulado");
    if (!aQ.error) {
      for (const a of (aQ.data ?? []) as Array<{ monto: number | string; medio_pago: string | null }>) {
        const m = num(a.monto);
        totalAnticipos += m;
        if ((a.medio_pago ?? "efectivo") === "efectivo") anticiposEfectivo += m;
      }
    }
  }

  // El faltante del turno anterior se descuenta de lo que se espera encontrar.
  //
  // ── POR QUÉ ENTRA EN LA CUENTA Y NO SOLO EN UNA LÍNEA DE AVISO ──────────
  //   Hasta acá el arrastre se guardaba al abrir y se mostraba en el arqueo,
  //   pero el esperado lo ignoraba. Eso hace que el turno nuevo arranque
  //   esperando una plata que no está en el cajón —se fue ayer— y que el
  //   cajero de hoy aparezca con el faltante de ayer en su propio cierre, un
  //   día tras otro, mientras nadie lo resuelve.
  //
  //   Con el arrastre adentro, el turno de hoy cuadra en cero si hoy no hubo
  //   errores, y el faltante queda donde corresponde: en `diferencia_arrastrada`,
  //   a la vista, hasta que alguien lo marque resuelto.
  //
  //   SOLO SE DESCUENTA EL FALTANTE, NUNCA SE SUMA EL SOBRANTE
  //   Un faltante es plata que no está: se fue ayer, así que el esperado de
  //   hoy baja. Un sobrante es al revés: la plata de más quedó en el cajón y
  //   el turno nuevo la contó al abrir, porque la apertura es un conteo
  //   físico de lo que hay. Sumarla también al esperado la contaría dos
  //   veces, y el cierre de hoy mostraría un faltante exactamente igual al
  //   sobrante de ayer. El sobrante entra por la apertura y nada más.
  //   Ticket #1234: se arrastran SOLO los faltantes (y se acumulan turno a
  //   turno); el sobrante nunca pasa al turno siguiente.
  // Ticket #1274: el esperado nunca baja de cero (no puede haber menos de
  // nada en el cajón), así que el faltante solo resta hasta agotar lo que hay.
  const baseEsperado =
    caja.monto_apertura +
    totalEfectivo +
    anticiposEfectivo +
    ingresosEf -
    egresosEf -
    retirosEf +
    ajustesEf;
  const arrastreQueResta = Math.max(
    Math.min(0, await leerArrastre(sb, empresaId, caja.id)),
    -Math.max(0, baseEsperado)
  );

  const efectivoEsperado = baseEsperado + arrastreQueResta;

  // Nombres de usuarios (quién abrió/cerró + autores de movimientos).
  const userIds = [
    ...new Set(
      [caja.abierta_por, caja.cerrada_por, ...movsRaw.map((m) => m.usuario_id)].filter(
        (x): x is string => !!x
      )
    ),
  ];
  const nombrePorUsuario = new Map<string, string>();
  if (userIds.length > 0) {
    const uQ = await sb
      .from("usuarios")
      .select("id, nombre, email")
      .eq("empresa_id", empresaId)
      .in("id", userIds);
    if (!uQ.error) {
      for (const u of (uQ.data ?? []) as Array<{ id: string; nombre: string | null; email: string | null }>) {
        nombrePorUsuario.set(u.id, (u.nombre?.trim() || u.email?.trim() || "—") as string);
      }
    }
  }

  // Timeline muestra TODOS los movimientos (para auditoria); los totales ya excluyen los de devuelta_total.
  const movimientos: CajaDetalleMovimiento[] = movsRaw.map((m) => ({
    id: m.id,
    caja_id: m.caja_id,
    tipo: m.tipo as TipoMovimientoCaja,
    concepto: m.concepto,
    monto: num(m.monto),
    medio_pago: (m.medio_pago ?? "efectivo") as MedioPagoCaja,
    usuario_id: m.usuario_id,
    observacion: m.observacion,
    created_at: m.created_at,
    usuario_email: m.usuario_email,
    usuario_nombre: m.usuario_id ? nombrePorUsuario.get(m.usuario_id) ?? null : null,
    tipo_egreso: (m as { tipo_egreso?: string | null }).tipo_egreso ?? null,
    proveedor: (m as { proveedor?: string | null }).proveedor ?? null,
    // El `url` que viene de la base se ignora a propósito: las firmadas
    // vencen, y la pantalla pide una nueva al abrir el comprobante.
    adjuntos: (m as { adjuntos?: Array<{ tipo: string; nombre: string; path: string | null }> | null }).adjuntos ?? null,
  }));

  const row: CajaReporteRow = {
    id: caja.id,
    numero_caja: caja.numero_caja,
    estado: caja.estado,
    fecha_apertura: caja.fecha_apertura,
    fecha_cierre: caja.fecha_cierre,
    abierta_por_nombre: caja.abierta_por ? nombrePorUsuario.get(caja.abierta_por) ?? null : null,
    cerrada_por_nombre: caja.cerrada_por ? nombrePorUsuario.get(caja.cerrada_por) ?? null : null,
    monto_apertura: caja.monto_apertura,
    cantidad_ventas: cantidadVentas,
    total_vendido: totalVendido,
    total_efectivo: totalEfectivo,
    total_tarjeta: totalTarjeta,
    total_transferencia: totalTransferencia,
    total_cheque: totalCheque,
    ingresos_efectivo: ingresosEf,
    egresos_efectivo: egresosEf,
    retiros_efectivo: retirosEf,
    ajustes_efectivo: ajustesEf,
    efectivo_esperado: efectivoEsperado,
    monto_esperado_efectivo: caja.monto_esperado_efectivo,
    monto_cierre_contado: caja.monto_cierre_contado,
    diferencia: caja.diferencia,
    observacion_cierre: caja.observacion_cierre,
    arqueo_apertura_json: caja.arqueo_apertura_json,
    arqueo_cierre_json: caja.arqueo_cierre_json,
  };

  return { caja: row, ventas, movimientos };
}

/** Resumen/arqueo de UNA caja (ventas + movs + efectivo esperado). */
export async function getResumenCaja(
  sb: AppSupabaseClient,
  empresaId: string,
  cajaId: string,
  sucursalId: string | null = null
): Promise<CajaResumen | null> {
  let qb = sb
    .from("cajas")
    .select(CAJA_COLS)
    .eq("empresa_id", empresaId)
    .eq("id", cajaId);
  if (sucursalId) qb = qb.eq("sucursal_id", sucursalId);
  const q = await qb.maybeSingle();
  if (q.error) throw new Error(q.error.message);
  if (!q.data) return null;
  return await computeResumen(sb, empresaId, mapCaja(q.data as unknown as CajaRow));
}

/**
 * Último cierre de ESA caja (mismo número y sucursal) cuyo efectivo final
 * todavía no se recuperó en otra apertura. Devuelve null si no hay.
 */
export async function getCierreRecuperable(
  sb: AppSupabaseClient,
  empresaId: string,
  sucursalId: string | null,
  cierreId?: string
): Promise<{ id: string; fecha_cierre: string | null; monto: number; arqueo: ArqueoItem[] } | null> {
  let q = sb
    .from("cajas")
    .select("id, fecha_cierre, monto_cierre_contado, arqueo_cierre_json")
    .eq("empresa_id", empresaId)
    .eq("estado", "cerrada");
  if (sucursalId) q = q.eq("sucursal_id", sucursalId);
  if (cierreId) q = q.eq("id", cierreId);
  const r = await q.order("fecha_cierre", { ascending: false }).limit(1);
  if (r.error) throw new Error(r.error.message);
  const c = (r.data ?? [])[0] as
    | { id: string; fecha_cierre: string | null; monto_cierre_contado: number | null; arqueo_cierre_json: unknown }
    | undefined;
  if (!c) return null;
  const arqueo = normalizarArqueo(c.arqueo_cierre_json);
  if (!arqueo) return null;
  const usada = await sb.from("cajas").select("id").eq("recuperada_de_caja_id", c.id).limit(1);
  if (usada.error) throw new Error(usada.error.message);
  if ((usada.data ?? []).length > 0) return null;
  return {
    id: c.id,
    fecha_cierre: c.fecha_cierre,
    monto: calcularTotalArqueo(arqueo),
    arqueo,
  };
}

/**
 * Abre una nueva caja (turno). Permite MULTIPLES cajas activas: cada una con su
 * `numero_caja`. El índice único parcial en DB garantiza que no haya dos turnos
 * activos (abierta/en_cierre) sobre el mismo número. Si no se pasa número, se
 * asigna el más bajo libre (1, 2, …).
 */
export async function abrirCaja(
  sb: AppSupabaseClient,
  params: {
    empresaId: string;
    sucursalId?: string | null;
    montoApertura: number;
    observacion: string | null;
    usuarioId: string | null;
    numeroCaja?: number | null;
    /**
     * Detalle del conteo físico (monedas/billetes). Si viene (incluso con
     * total 0), el saldo inicial se CALCULA desde acá — el monto manual se
     * ignora — y se persiste el detalle para auditoría. Si es null/undefined,
     * se usa `montoApertura` tal cual (flujo manual de siempre).
     */
    arqueoApertura?: ArqueoItem[] | null;
    /**
     * Una sola caja por persona (pedido del cliente): si quien abre ya tiene
     * una caja abierta o en cierre a su nombre, no puede abrir otra. La
     * administración queda afuera de la regla.
     */
    unaPorUsuario?: boolean;
    /**
     * Quiénes pueden operar la caja además de los administradores (script
     * 105). null = sin restricción. Si la columna no existe, se ignora.
     */
    responsables?: string[] | null;
    /**
     * Una sola caja por día en la sucursal (pedido del cliente), salvo que la
     * abra un administrador. Cuenta cualquier caja abierta hoy, aunque ya se
     * haya cerrado.
     */
    unaPorDiaSucursal?: boolean;
    /** Cierre anterior cuyo efectivo final se recupera como conteo inicial. */
    recuperarDeCajaId?: string | null;
  }
): Promise<Caja> {
  const sucursalId = params.sucursalId ?? null;
  if (params.unaPorDiaSucursal) {
    // Hoy en Paraguay (UTC−3): desde las 00:00 de acá.
    const hoyPy = new Date(Date.now() - 3 * 3600_000).toISOString().slice(0, 10);
    let q = sb
      .from("cajas")
      .select("numero_caja, estado")
      .eq("empresa_id", params.empresaId)
      .gte("fecha_apertura", `${hoyPy}T00:00:00-03:00`)
      .order("fecha_apertura", { ascending: true })
      .limit(1);
    if (sucursalId) q = q.eq("sucursal_id", sucursalId);
    const hoy = await q;
    if (!hoy.error && (hoy.data ?? []).length > 0) {
      const c = (hoy.data as Array<{ numero_caja?: number | null; estado?: string }>)[0];
      throw new Error(
        `Hoy ya se abrió la Caja ${c.numero_caja ?? ""} en esta sucursal${c.estado === "cerrada" ? " (ya está cerrada)" : ""}. ` +
        "Se abre una sola caja por día: si hace falta otra, la abre un administrador."
      );
    }
  }
  if (params.unaPorUsuario && params.usuarioId) {
    const ya = await sb
      .from("cajas")
      .select("numero_caja, estado, sucursal_id")
      .eq("empresa_id", params.empresaId)
      .eq("abierta_por", params.usuarioId)
      .in("estado", ["abierta", "en_cierre"])
      .limit(1);
    if (!ya.error && (ya.data ?? []).length > 0) {
      const c = (ya.data as Array<{ numero_caja?: number | null; estado?: string }>)[0];
      throw new Error(
        `Ya tenés abierta la Caja ${c.numero_caja ?? ""}${c.estado === "en_cierre" ? " (en cierre)" : ""}. ` +
        "Cerrala antes de abrir otra: cada cajero trabaja con una sola caja."
      );
    }
  }
  // Números activos acotados a la sucursal: cada sucursal puede tener su Caja 1.
  const activos = await numerosActivos(sb, params.empresaId, sucursalId);
  // Una única caja por sucursal: siempre es la Caja 1 y no puede haber otra
  // abierta o en cierre en la misma sucursal. (El historial con Caja 2 se conserva.)
  if (activos.length > 0) {
    throw new Error("Ya hay una caja activa en esta sucursal. Cerrala antes de abrir otra.");
  }
  const numero = 1;

  // Recuperar el cierre anterior: el conteo sale del cierre guardado (no de lo
  // que mande el cliente) y cada cierre se puede recuperar una sola vez.
  let arqueoFinal = params.arqueoApertura ?? null;
  if (params.recuperarDeCajaId) {
    const rec = await getCierreRecuperable(sb, params.empresaId, sucursalId, params.recuperarDeCajaId);
    if (!rec) {
      throw new Error(
        "No se puede recuperar ese cierre: ya se usó en otra apertura o no corresponde a esta caja."
      );
    }
    arqueoFinal = rec.arqueo;
  }
  const usaArqueo = arqueoFinal != null;
  const montoFinal = usaArqueo ? calcularTotalArqueo(arqueoFinal!) : params.montoApertura;

  // ── Punto 5.5: heredar la diferencia que quedó sin explicar ─────────────
  // Un faltante que se olvida al cerrar el turno es un faltante que nadie
  // investiga. El turno nuevo abre sabiendo que hay plata que explicar.
  // Ticket #1234: se hereda solo el FALTANTE (acumulado); el sobrante no.
  const arrastre = await calcularArrastrePendiente(sb, params.empresaId, sucursalId);

  const ins = await sb
    .from("cajas")
    .insert({
      empresa_id: params.empresaId,
      sucursal_id: sucursalId,
      numero_caja: numero,
      estado: "abierta",
      abierta_por: params.usuarioId,
      monto_apertura: Math.round(montoFinal),
      observacion_apertura: params.observacion,
      arqueo_apertura_json: usaArqueo ? arqueoFinal : null,
      ...(arrastre
        ? { diferencia_arrastrada: arrastre.monto, arrastre_de_caja_id: arrastre.cajaId }
        : {}),
      ...(params.recuperarDeCajaId ? { recuperada_de_caja_id: params.recuperarDeCajaId } : {}),
    })
    .select(CAJA_COLS)
    .single();
  if (ins.error) {
    if (/recuperada_de_caja/i.test(ins.error.message)) {
      throw new Error("Ese cierre anterior ya fue recuperado en otra apertura.");
    }
    if (/duplicate|23505/i.test(ins.error.message)) {
      throw new Error(`La Caja ${numero} ya está activa. Cerrala antes de reabrir ese número.`);
    }
    throw new Error(ins.error.message);
  }
  if (params.responsables && params.responsables.length > 0) {
    // Aparte del insert: sin el script 105 la columna no existe y la caja
    // tiene que abrirse igual (queda sin restricción, como antes).
    const up = await sb
      .from("cajas")
      .update({ responsables: params.responsables })
      .eq("id", (ins.data as unknown as { id: string }).id);
    if (up.error && !/responsables/i.test(up.error.message)) {
      console.error("[caja] responsables", up.error.message);
    }
  }
  return mapCaja(ins.data as unknown as CajaRow);
}

/** Pasa una caja abierta a estado 'en_cierre' (conteo): deja de recibir ventas/movimientos. */
export async function ponerCajaEnCierre(
  sb: AppSupabaseClient,
  empresaId: string,
  cajaId: string,
  sucursalId: string | null = null
): Promise<Caja> {
  let updb = sb
    .from("cajas")
    .update({ estado: "en_cierre", updated_at: new Date().toISOString() })
    .eq("empresa_id", empresaId)
    .eq("id", cajaId)
    .eq("estado", "abierta");
  if (sucursalId) updb = updb.eq("sucursal_id", sucursalId);
  const upd = await updb.select(CAJA_COLS).maybeSingle();
  if (upd.error) throw new Error(upd.error.message);
  if (!upd.data) throw new Error("La caja no está abierta.");
  return mapCaja(upd.data as unknown as CajaRow);
}

/** Cierra la caja (turno): calcula esperado + diferencia y persiste el arqueo.
 *  Cierra tanto desde 'abierta' como desde 'en_cierre'. */
export async function cerrarCaja(
  sb: AppSupabaseClient,
  params: {
    empresaId: string;
    sucursalId?: string | null;
    cajaId: string;
    montoCierreContado: number;
    observacion: string | null;
    usuarioId: string | null;
    /**
     * Detalle del conteo físico al cerrar. Si viene, el saldo contado se
     * CALCULA desde acá (el monto manual se ignora) y se persiste el
     * detalle. Si es null/undefined, se usa `montoCierreContado` tal cual.
     */
    arqueoCierre?: ArqueoItem[] | null;
  }
): Promise<CajaResumen> {
  const sucursalId = params.sucursalId ?? null;
  const resumen = await getResumenCaja(sb, params.empresaId, params.cajaId, sucursalId);
  if (!resumen) throw new Error("Caja no encontrada.");
  if (resumen.caja.estado === "cerrada") {
    throw new Error("La caja ya está cerrada.");
  }
  const usaArqueo = params.arqueoCierre != null;
  const contado = Math.round(usaArqueo ? calcularTotalArqueo(params.arqueoCierre!) : params.montoCierreContado);
  const esperado = Math.round(resumen.efectivo_esperado);
  const diferencia = contado - esperado;

  const upd = await sb
    .from("cajas")
    .update({
      estado: "cerrada",
      cerrada_por: params.usuarioId,
      fecha_cierre: new Date().toISOString(),
      monto_cierre_contado: contado,
      monto_esperado_efectivo: esperado,
      diferencia,
      observacion_cierre: params.observacion,
      arqueo_cierre_json: usaArqueo ? params.arqueoCierre : null,
    })
    .eq("empresa_id", params.empresaId)
    .eq("id", params.cajaId)
    .in("estado", ["abierta", "en_cierre"])
    .select(CAJA_COLS)
    .single();
  if (upd.error) throw new Error(upd.error.message);
  // Nota: el turno ya se validó por sucursal en getResumenCaja de arriba.

  // Ticket #1274: se guarda el faltante que de verdad entró en la cuenta (el
  // esperado no baja de cero). Así el próximo turno hereda contado − base y
  // no cuenta dos veces la parte que no se pudo descontar.
  const previoGuardado = Math.min(0, await leerArrastre(sb, params.empresaId, params.cajaId));
  if (previoGuardado !== resumen.diferencia_arrastrada) {
    const ajuste = await sb
      .from("cajas")
      .update({ diferencia_arrastrada: resumen.diferencia_arrastrada })
      .eq("empresa_id", params.empresaId)
      .eq("id", params.cajaId);
    if (ajuste.error) console.error("[caja] arrastre aplicado", ajuste.error.message);
  }

  return {
    ...resumen,
    caja: mapCaja(upd.data as unknown as CajaRow),
    efectivo_esperado: esperado,
  };
}

/**
 * Diferencia pendiente del último turno cerrado (punto 5.5).
 *
 * Solo se arrastra lo que NO fue explicado: si alguien marcó la diferencia
 * como resuelta, el turno nuevo arranca limpio. Arrastrar una diferencia ya
 * aclarada la haría reaparecer todos los días hasta que alguien la ignore,
 * que es como un aviso deja de servir.
 *
 * Nunca lanza: sin las columnas del script 25, no hay arrastre y la caja abre
 * exactamente como antes.
 */
async function calcularArrastrePendiente(
  sb: AppSupabaseClient,
  empresaId: string,
  sucursalId: string | null
): Promise<{ monto: number; cajaId: string } | null> {
  try {
    let qb = sb
      .from("cajas")
      .select("id, diferencia, diferencia_resuelta, diferencia_arrastrada")
      .eq("empresa_id", empresaId)
      .eq("estado", "cerrada")
      .order("fecha_cierre", { ascending: false })
      .limit(1);
    if (sucursalId) qb = qb.eq("sucursal_id", sucursalId);
    const r = await qb.maybeSingle();
    if (r.error || !r.data) return null;

    const row = r.data as {
      id: string; diferencia: number | string | null;
      diferencia_resuelta?: boolean; diferencia_arrastrada?: number | string | null;
    };
    if (row.diferencia_resuelta) return null;

    // Solo faltantes (negativos). Un sobrante o un cierre en cero no se
    // arrastra. La diferencia guardada ya descuenta lo heredado, así que el
    // pendiente acumulado es lo heredado + el faltante nuevo.
    const dif = num(row.diferencia ?? 0);
    if (dif >= 0) return null;
    const previo = Math.min(0, num(row.diferencia_arrastrada ?? 0));
    return { monto: dif + previo, cajaId: row.id };
  } catch {
    return null;
  }
}

/** Registra un movimiento manual en la caja abierta. */
export async function registrarMovimiento(
  sb: AppSupabaseClient,
  params: {
    empresaId: string;
    sucursalId?: string | null;
    cajaId: string;
    tipo: TipoMovimientoCaja;
    concepto: string;
    monto: number;
    medioPago: MedioPagoCaja;
    observacion: string | null;
    usuarioId: string | null;
    /** Email snapshot del usuario (para listados sin JOIN). Opcional. */
    usuarioEmail?: string | null;
    /** Punto 5.7: clasificación del egreso. Solo aplica a tipo='egreso'. */
    tipoEgreso?: string | null;
    /** A quién se le pagó. Texto libre: en caja se paga también a quien no
     *  está dado de alta (el flete de una vez, el service del portón). */
    proveedor?: string | null;
    /** Punto 5.7: factura y recibo que respaldan el egreso. */
    adjuntos?: Array<{ tipo: string; nombre: string; path: string | null; url: string | null }> | null;
  }
): Promise<CajaMovimiento> {
  const sucursalId = params.sucursalId ?? null;
  let cQb = sb
    .from("cajas")
    .select("id, estado, sucursal_id")
    .eq("empresa_id", params.empresaId)
    .eq("id", params.cajaId);
  if (sucursalId) cQb = cQb.eq("sucursal_id", sucursalId);
  const cQ = await cQb.maybeSingle();
  if (cQ.error) throw new Error(cQ.error.message);
  if (!cQ.data) throw new Error("Caja no encontrada.");
  if ((cQ.data as { estado: string }).estado !== "abierta") {
    throw new Error("La caja no está abierta; no se pueden registrar movimientos.");
  }
  // El movimiento hereda la sucursal del turno de caja.
  const sucursalMovimiento =
    (cQ.data as { sucursal_id?: string | null }).sucursal_id ?? sucursalId;

  const ins = await sb
    .from("caja_movimientos")
    .insert({
      empresa_id: params.empresaId,
      sucursal_id: sucursalMovimiento,
      caja_id: params.cajaId,
      tipo: params.tipo,
      concepto: params.concepto.trim(),
      monto: Math.round(params.monto),
      medio_pago: params.medioPago,
      usuario_id: params.usuarioId,
      usuario_email: params.usuarioEmail ?? null,
      observacion: params.observacion,
      // Punto 5.7. Las columnas llegan con el script 25; si no está corrido,
      // el insert falla y se reintenta sin ellas (ver más abajo).
      ...(params.tipo === "egreso" && params.tipoEgreso ? { tipo_egreso: params.tipoEgreso } : {}),
      // En la retención, `proveedor` guarda el CLIENTE que retuvo: es la
      // contraparte del movimiento, igual que el proveedor en un egreso.
      ...((params.tipo === "egreso" || params.tipo === "retencion") && params.proveedor ? { proveedor: params.proveedor } : {}),
      ...(params.adjuntos && params.adjuntos.length > 0 ? { adjuntos: params.adjuntos } : {}),
    })
    .select(
      "id, caja_id, tipo, concepto, monto, medio_pago, usuario_id, observacion, created_at"
    )
    .single();
  if (ins.error) {
    // Sin el script 25 esas dos columnas no existen. Antes que perder el
    // movimiento entero -que es plata que salió de la caja- se registra sin
    // la clasificación.
    if (/tipo_egreso|adjuntos|proveedor/.test(ins.error.message ?? "")) {
      return await registrarMovimiento(sb, {
        ...params, tipoEgreso: null, adjuntos: null, proveedor: null,
      });
    }
    throw new Error(ins.error.message);
  }
  const m = ins.data as unknown as {
    id: string;
    caja_id: string;
    tipo: string;
    concepto: string;
    monto: number | string;
    medio_pago: string | null;
    usuario_id: string | null;
    observacion: string | null;
    created_at: string;
  };
  return {
    id: m.id,
    caja_id: m.caja_id,
    tipo: m.tipo as TipoMovimientoCaja,
    concepto: m.concepto,
    monto: num(m.monto),
    medio_pago: (m.medio_pago ?? "efectivo") as MedioPagoCaja,
    usuario_id: m.usuario_id,
    observacion: m.observacion,
    created_at: m.created_at,
  };
}

// ============================================================
// Internos
// ============================================================

async function computeResumen(
  sb: AppSupabaseClient,
  empresaId: string,
  caja: Caja
): Promise<CajaResumen> {
  // Ventas asociadas (excluye anuladas si la columna estado existe).
  const vQ = await leerVentasConAnticipo<{
    id: string;
    total: number | string;
    metodo_pago: string | null;
    tipo_venta: string | null;
    estado: string | null;
    anticipo_aplicado?: number | string | null;
  }>(
    (cols) => sb.from("ventas").select(cols).eq("empresa_id", empresaId).eq("caja_id", caja.id),
    "id, total, metodo_pago, tipo_venta, estado"
  );
  if (vQ.error) throw new Error(vQ.error.message ?? "No se pudieron leer las ventas del turno.");
  const ventas = vQ.data;

  // Desglose por metodo desde ventas_pagos_detalle (pago mixto).
  const ventaIdsR = ventas.map((v) => v.id);
  const detalleByVenta = new Map<string, { efectivo: number; tarjeta: number; transferencia: number; cheque: number }>();
  if (ventaIdsR.length > 0) {
    const pdQ = await sb
      .from("ventas_pagos_detalle")
      .select("venta_id, metodo_pago, monto")
      .eq("empresa_id", empresaId)
      .in("venta_id", ventaIdsR);
    if (!pdQ.error) {
      for (const r of (pdQ.data ?? []) as Array<{ venta_id: string; metodo_pago: string | null; monto: number | string }>) {
        let b = detalleByVenta.get(r.venta_id);
        if (!b) { b = { efectivo: 0, tarjeta: 0, transferencia: 0, cheque: 0 }; detalleByVenta.set(r.venta_id, b); }
        const monto = num(r.monto);
        /*
          ── EL CHEQUE NO ES EFECTIVO ──────────────────────────────────────
          Este `else` mandaba a efectivo TODO lo que no fuera tarjeta ni
          transferencia, cheque incluido. En el pago mixto eso no es solo un
          número mal en el resumen: el efectivo ESPERADO del arqueo sale de
          acá, así que a la cajera le aparecía un faltante del tamaño del
          cheque, y el cheque mismo no figuraba en ningún lado.
          Sigue cayendo a efectivo lo que no tiene medio cargado ("otro",
          null): eso sí es plata del cajón mientras no se diga otra cosa.
        */
        if (r.metodo_pago === "tarjeta") b.tarjeta += monto;
        else if (r.metodo_pago === "transferencia") b.transferencia += monto;
        else if (r.metodo_pago === "cheque") b.cheque += monto;
        else b.efectivo += monto;
      }
    }
  }

  let totalVendido = 0;
  let totalContado = 0;
  let totalCredito = 0;
  let totalEfectivo = 0;
  let totalTarjeta = 0;
  let totalTransferencia = 0;
  let totalCheque = 0;
  let count = 0;
  for (const v of ventas) {
    if (v.estado === "anulada") continue;
    count++;
    const t = num(v.total);
    totalVendido += t;
    // Ventas a credito: se cuentan en total_vendido pero no en ningun medio de pago
    // (el cobro efectivo llega despues via cobros_clientes).
    // El punto 5.3 pide verlas separadas: una venta a credito es facturacion
    // pero NO es plata en el cajon, y mezclarlas hace que el cierre no cuadre.
    if ((v.tipo_venta ?? "").toLowerCase() === "credito") { totalCredito += t; continue; }
    totalContado += t;
    const bk = detalleByVenta.get(v.id);
    // Lo cobrado HOY: el total menos lo que puso un anticipo de un turno
    // anterior. En el pago mixto el desglose ya trae solo lo de hoy.
    const cobradoHoy = t - anticipoDe(v);
    if (v.metodo_pago === "mixto" && bk) {
      totalEfectivo += bk.efectivo;
      totalTarjeta += bk.tarjeta;
      totalTransferencia += bk.transferencia;
    } else if (v.metodo_pago === "tarjeta") totalTarjeta += cobradoHoy;
    else if (v.metodo_pago === "transferencia") totalTransferencia += cobradoHoy;
    // El cheque no entra al cajón: no suma al efectivo esperado.
    else if (v.metodo_pago === "cheque") totalCheque += cobradoHoy;
    else totalEfectivo += cobradoHoy; // efectivo o sin especificar
  }

  // Movimientos manuales ACTIVOS (excluye anulados — soft delete del modulo
  // 'Otros ingresos' que usa esta misma tabla via tipo='ingreso').
  const mQ = await sb
    .from("caja_movimientos")
    .select(
      "id, caja_id, tipo, concepto, monto, medio_pago, usuario_id, observacion, created_at, tipo_egreso, proveedor, adjuntos"
    )
    .eq("empresa_id", empresaId)
    .eq("caja_id", caja.id)
    .is("anulado_at", null)
    .order("created_at", { ascending: true });
  if (mQ.error) throw new Error(mQ.error.message);
  const rows = (mQ.data ?? []) as unknown as Array<{
    id: string;
    caja_id: string;
    tipo: string;
    concepto: string;
    monto: number | string;
    medio_pago: string | null;
    usuario_id: string | null;
    observacion: string | null;
    created_at: string;
  }>;

  let ingresosEf = 0,
    egresosEf = 0,
    retirosEf = 0,
    ajustesEf = 0;
  const movimientos: CajaMovimiento[] = rows.map((m) => {
    const medio = (m.medio_pago ?? "efectivo") as MedioPagoCaja;
    const tipo = m.tipo as TipoMovimientoCaja;
    const monto = num(m.monto);
    if (medio === "efectivo") {
      if (tipo === "ingreso") ingresosEf += monto;
      else if (tipo === "egreso") egresosEf += monto;
      else if (tipo === "retiro") retirosEf += monto;
      else if (tipo === "ajuste") ajustesEf += monto;
    }
    return {
      id: m.id,
      caja_id: m.caja_id,
      tipo,
      concepto: m.concepto,
      monto,
      medio_pago: medio,
      usuario_id: m.usuario_id,
      observacion: m.observacion,
      tipo_egreso: (m as { tipo_egreso?: string | null }).tipo_egreso ?? null,
      proveedor: (m as { proveedor?: string | null }).proveedor ?? null,
      // El `path` viene en el jsonb y es lo que necesita la pantalla para pedir
      // el enlace firmado: sin declararlo acá, el tipo decía que no existía.
      adjuntos: (m as { adjuntos?: Array<{ tipo: string; nombre: string; path?: string | null }> | null }).adjuntos ?? null,
      created_at: m.created_at,
    };
  });

  // ── Anticipos cobrados en este turno (puntos 5.3 y 5.6) ─────────────────
  // Van aparte de las ventas: es plata que entró pero que todavía se le debe
  // al cliente en mercadería. Si el script 25 no se corrió, la tabla no existe
  // y el resumen sigue andando sin ese renglón.
  let totalAnticipos = 0;
  let anticiposEfectivo = 0;
  const anticiposLista: NonNullable<CajaResumen["anticipos_lista"]> = [];
  {
    let aQ = await sb
      .from("anticipos")
      .select("id, numero, cliente_nombre, monto, medio_pago, estado, created_at")
      .eq("empresa_id", empresaId)
      .eq("caja_id", caja.id)
      .neq("estado", "anulado");
    if (aQ.error) {
      aQ = await sb.from("anticipos").select("monto, medio_pago, estado")
        .eq("empresa_id", empresaId).eq("caja_id", caja.id).neq("estado", "anulado") as typeof aQ;
    }
    if (!aQ.error) {
      for (const a of (aQ.data ?? []) as Array<{ id?: string; numero?: string | null; cliente_nombre?: string | null; monto: number | string; medio_pago: string | null; created_at?: string | null }>) {
        const m = num(a.monto);
        totalAnticipos += m;
        if ((a.medio_pago ?? "efectivo") === "efectivo") anticiposEfectivo += m;
        if (a.id) anticiposLista.push({
          id: a.id, numero: a.numero ?? null, cliente_nombre: a.cliente_nombre ?? null,
          monto: m, medio_pago: a.medio_pago, created_at: a.created_at ?? null,
        });
      }
    }
  }

  // Mismo criterio que en `computeResumen`: baja el faltante del turno
  // anterior y NO suma el sobrante, que quedó en el cajón y ya se contó al
  // abrir. Las dos cuentas tienen que dar igual o el panel de Caja y el
  // arqueo dirían cosas distintas del mismo turno.
  // Ticket #1234: solo el faltante arrastrado (negativo) entra en la cuenta.
  // Ticket #1274: el esperado nunca baja de cero; el faltante solo resta
  // hasta agotar lo que hay en el cajón.
  const baseEsperado =
    caja.monto_apertura +
    totalEfectivo +
    anticiposEfectivo +
    ingresosEf -
    egresosEf -
    retirosEf +
    ajustesEf;
  const arrastrePrevio = Math.max(
    Math.min(0, await leerArrastre(sb, empresaId, caja.id)),
    -Math.max(0, baseEsperado)
  );

  const efectivoEsperado = baseEsperado + arrastrePrevio;

  // Lo que hay que entregar: todo menos el fondo con el que se abrió, que
  // queda para el turno siguiente.
  const dineroARendir = efectivoEsperado - caja.monto_apertura;

  return {
    caja,
    cantidad_ventas: count,
    total_vendido: totalVendido,
    total_contado: totalContado,
    total_credito: totalCredito,
    total_anticipos: totalAnticipos,
    anticipos_efectivo: anticiposEfectivo,
    dinero_a_rendir: dineroARendir,
    diferencia_arrastrada: arrastrePrevio,
    anticipos_lista: anticiposLista,
    total_efectivo: totalEfectivo,
    total_tarjeta: totalTarjeta,
    total_transferencia: totalTransferencia,
    total_cheque: totalCheque,
    ingresos_efectivo: ingresosEf,
    egresos_efectivo: egresosEf,
    retiros_efectivo: retirosEf,
    ajustes_efectivo: ajustesEf,
    efectivo_esperado: efectivoEsperado,
    movimientos,
  };
}

// ============================================================
// Otros ingresos (modulo dedicado)
// ============================================================
//
// Convencion: 'Otros ingresos' es una vista filtrada de caja_movimientos
// donde tipo='ingreso'. Reusa la misma tabla, asi suman a caja por
// computeResumen sin codigo extra. Lo nuevo aca es:
//  - Listado con filtros + caja info embebida.
//  - Anulacion soft (anulado_at + auditoria).

export interface OtroIngreso {
  id: string;
  caja_id: string;
  concepto: string;
  monto: number;
  medio_pago: MedioPagoCaja;
  observacion: string | null;
  usuario_id: string | null;
  usuario_email: string | null;
  created_at: string;
  anulado_at: string | null;
  anulado_por_id: string | null;
  anulado_motivo: string | null;
  // Info de la caja asociada (snapshot embebido).
  caja_estado: EstadoCaja | null;
  caja_fecha_apertura: string | null;
}

/**
 * Lista Otros Ingresos (tipo='ingreso' en caja_movimientos) con filtros.
 * Incluye anulados para mostrarlos tachados en el listado.
 */
export async function listOtrosIngresos(
  sb: AppSupabaseClient,
  empresaId: string,
  opts: {
    fechaDesde?: string;     // YYYY-MM-DD
    fechaHasta?: string;     // YYYY-MM-DD
    medioPago?: MedioPagoCaja;
    cajaId?: string;
    estado?: "activos" | "anulados" | "todos";
    q?: string;              // busca en concepto + observacion
    limit?: number;
  } = {}
): Promise<OtroIngreso[]> {
  const limit = Math.max(1, Math.min(500, opts.limit ?? 200));
  let q = sb
    .from("caja_movimientos")
    .select(
      "id, caja_id, tipo, concepto, monto, medio_pago, observacion, usuario_id, usuario_email, created_at, anulado_at, anulado_por_id, anulado_motivo"
    )
    .eq("empresa_id", empresaId)
    .eq("tipo", "ingreso")
    .order("created_at", { ascending: false })
    .limit(limit);

  if (opts.medioPago) q = q.eq("medio_pago", opts.medioPago);
  if (opts.cajaId) q = q.eq("caja_id", opts.cajaId);
  if (opts.estado === "activos") q = q.is("anulado_at", null);
  else if (opts.estado === "anulados") q = q.not("anulado_at", "is", null);
  if (opts.fechaDesde) q = q.gte("created_at", `${opts.fechaDesde}T00:00:00`);
  if (opts.fechaHasta) q = q.lte("created_at", `${opts.fechaHasta}T23:59:59.999`);
  if (opts.q && opts.q.trim()) {
    // Búsqueda por tokens (cada palabra en cualquier orden) en concepto + observación.
    q = applyTokenSearch(q, opts.q, ["concepto", "observacion"]);
  }

  const { data, error } = await q;
  if (error) throw new Error(error.message);
  const rows = (data ?? []) as unknown as Array<{
    id: string;
    caja_id: string;
    concepto: string;
    monto: number | string;
    medio_pago: string | null;
    observacion: string | null;
    usuario_id: string | null;
    usuario_email: string | null;
    created_at: string;
    anulado_at: string | null;
    anulado_por_id: string | null;
    anulado_motivo: string | null;
  }>;

  // Enrich con info de cajas (estado + fecha_apertura) para mostrar en UI.
  const cajaIds = [...new Set(rows.map((r) => r.caja_id))];
  const cajasById = new Map<string, { estado: EstadoCaja; fecha_apertura: string }>();
  if (cajaIds.length > 0) {
    const cQ = await sb
      .from("cajas")
      .select("id, estado, fecha_apertura")
      .eq("empresa_id", empresaId)
      .in("id", cajaIds);
    if (!cQ.error) {
      for (const c of (cQ.data ?? []) as Array<{ id: string; estado: string; fecha_apertura: string }>) {
        cajasById.set(c.id, {
          estado: estadoCaja(c.estado),
          fecha_apertura: c.fecha_apertura,
        });
      }
    }
  }

  function num(v: unknown): number {
    const n = typeof v === "number" ? v : Number(v ?? 0);
    return Number.isFinite(n) ? n : 0;
  }

  return rows.map((r) => {
    const c = cajasById.get(r.caja_id);
    return {
      id: r.id,
      caja_id: r.caja_id,
      concepto: r.concepto,
      monto: num(r.monto),
      medio_pago: (r.medio_pago ?? "efectivo") as MedioPagoCaja,
      observacion: r.observacion,
      usuario_id: r.usuario_id,
      usuario_email: r.usuario_email,
      created_at: r.created_at,
      anulado_at: r.anulado_at,
      anulado_por_id: r.anulado_por_id,
      anulado_motivo: r.anulado_motivo,
      caja_estado: c?.estado ?? null,
      caja_fecha_apertura: c?.fecha_apertura ?? null,
    };
  });
}

/**
 * Anula un movimiento. Idempotente: si ya esta anulado devuelve OK sin
 * sobreescribir. Por seguridad solo se permite anular movimientos
 * tipo='ingreso' (Otros ingresos). Egresos/retiros/ajustes manejan su
 * vida desde el panel de Caja.
 */
export async function anularMovimiento(
  sb: AppSupabaseClient,
  params: {
    empresaId: string;
    movimientoId: string;
    usuarioId: string | null;
    motivo: string | null;
  }
): Promise<void> {
  const q = await sb
    .from("caja_movimientos")
    .select("id, tipo, anulado_at")
    .eq("empresa_id", params.empresaId)
    .eq("id", params.movimientoId)
    .maybeSingle();
  if (q.error) throw new Error(q.error.message);
  if (!q.data) throw new Error("Movimiento no encontrado.");
  const row = q.data as { tipo: string; anulado_at: string | null };
  if (row.tipo !== "ingreso") {
    throw new Error("Solo se pueden anular Otros ingresos desde este modulo.");
  }
  if (row.anulado_at) return; // idempotente

  const upd = await sb
    .from("caja_movimientos")
    .update({
      anulado_at: new Date().toISOString(),
      anulado_por_id: params.usuarioId,
      anulado_motivo: (params.motivo ?? "").trim().slice(0, 500) || null,
    })
    .eq("empresa_id", params.empresaId)
    .eq("id", params.movimientoId)
    .is("anulado_at", null);
  if (upd.error) throw new Error(upd.error.message);
}
