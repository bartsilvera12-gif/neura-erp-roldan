import type { AppSupabaseClient } from "@/lib/supabase/schema";

export type OrigenRecibo = "venta_contado" | "cobro_cxc" | "manual";

export interface CrearReciboInput {
  origen: OrigenRecibo;
  venta_id?: string | null;
  cobro_cliente_id?: string | null;
  observaciones?: string | null;
}

export class ReciboError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "ReciboError";
    this.status = status;
  }
}

const RECIBO_COLS =
  "id, numero_recibo, cliente_id, cliente_nombre, cliente_documento, origen, venta_id, " +
  "cuenta_por_cobrar_id, cobro_cliente_id, fecha, moneda, monto, metodo_pago, referencia, concepto, observaciones, usuario_nombre, sucursal_id, anulado";

async function siguienteNumero(sb: AppSupabaseClient, empresaId: string): Promise<string> {
  const { data, error } = await sb
    .from("recibos_dinero")
    .select("numero_recibo")
    .eq("empresa_id", empresaId)
    .like("numero_recibo", "REC-%")
    .order("numero_recibo", { ascending: false })
    .limit(1);
  if (error) throw new ReciboError(error.message, 500);
  let next = 1;
  const last = (data?.[0] as { numero_recibo?: string } | undefined)?.numero_recibo;
  if (last) {
    const m = last.match(/^REC-(\d+)$/);
    if (m) next = parseInt(m[1], 10) + 1;
  }
  return `REC-${String(next).padStart(6, "0")}`;
}

async function nombreYDoc(
  sb: AppSupabaseClient,
  empresaId: string,
  clienteId: string | null
): Promise<{ nombre: string; documento: string | null }> {
  if (!clienteId) return { nombre: "Consumidor final", documento: null };
  const { data } = await sb
    .from("clientes")
    .select("empresa, nombre_contacto, nombre, ruc, documento")
    .eq("empresa_id", empresaId)
    .eq("id", clienteId)
    .maybeSingle();
  const c = (data ?? {}) as unknown as Record<string, unknown>;
  const s = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  return {
    nombre: s(c.empresa) || s(c.nombre_contacto) || s(c.nombre) || "Cliente",
    documento: s(c.ruc) || s(c.documento) || null,
  };
}

/**
 * Crea (o reutiliza si ya existe) un recibo de dinero para una venta contado o un cobro de CxC.
 * NO toca stock, ventas, cobros ni cuentas por cobrar. Idempotente por venta_contado/cobro.
 * Devuelve el recibo + flag `existed`.
 */
export async function crearOReusarRecibo(
  sb: AppSupabaseClient,
  empresaId: string,
  input: CrearReciboInput,
  usuario: { id: string | null; nombre: string | null },
  // Sucursal emisora del recibo (emitente). Se guarda para poder imprimirla,
  // igual que en el ticket. Opcional: si falta, el recibo queda sin sucursal.
  sucursalId: string | null = null
): Promise<{ recibo: Record<string, unknown>; existed: boolean }> {
  // ── Venta contado ───────────────────────────────────────────────────────
  if (input.origen === "venta_contado") {
    const ventaId = input.venta_id;
    if (!ventaId) throw new ReciboError("Falta venta_id.");
    const vq = await sb
      .from("ventas")
      .select("id, numero_control, total, moneda, cliente_id, tipo_venta, metodo_pago, sucursal_id")
      .eq("empresa_id", empresaId)
      .eq("id", ventaId)
      .maybeSingle();
    if (vq.error) throw new ReciboError(vq.error.message, 500);
    if (!vq.data) throw new ReciboError("Venta no encontrada.", 404);
    const v = vq.data as unknown as Record<string, unknown>;

    // ¿Ya existe recibo para esta venta contado?
    const ex = await sb
      .from("recibos_dinero")
      .select(RECIBO_COLS)
      .eq("empresa_id", empresaId)
      .eq("venta_id", ventaId)
      .eq("origen", "venta_contado")
      .maybeSingle();
    if (ex.data) return { recibo: ex.data as unknown as Record<string, unknown>, existed: true };

    const { nombre, documento } = await nombreYDoc(sb, empresaId, v.cliente_id ? String(v.cliente_id) : null);
    // Detalle de pago (método/referencia/entidad) si existe.
    const pd = await sb
      .from("ventas_pagos_detalle")
      .select("metodo_pago, entidad_bancaria_id, referencia")
      .eq("empresa_id", empresaId)
      .eq("venta_id", ventaId)
      .order("created_at", { ascending: false })
      .limit(1);
    const det = (pd.data?.[0] ?? {}) as unknown as Record<string, unknown>;
    const metodo = (det.metodo_pago as string) || (v.metodo_pago as string) || "efectivo";

    return await insertarRecibo(sb, empresaId, usuario, {
      cliente_id: v.cliente_id ? String(v.cliente_id) : null,
      cliente_nombre: nombre,
      cliente_documento: documento,
      origen: "venta_contado",
      venta_id: ventaId,
      cuenta_por_cobrar_id: null,
      cobro_cliente_id: null,
      moneda: (v.moneda as string) === "USD" ? "USD" : "PYG",
      monto: Number(v.total) || 0,
      metodo_pago: metodo,
      entidad_bancaria_id: (det.entidad_bancaria_id as string) || null,
      referencia: (det.referencia as string) || null,
      concepto: `Pago de venta contado ${String(v.numero_control ?? "")}`.trim(),
      observaciones: input.observaciones ?? null,
    }, (v.sucursal_id ? String(v.sucursal_id) : null) ?? sucursalId);
  }

  // ── Cobro de cuenta por cobrar ──────────────────────────────────────────
  if (input.origen === "cobro_cxc") {
    const cobroId = input.cobro_cliente_id;
    if (!cobroId) throw new ReciboError("Falta cobro_cliente_id.");
    const cq = await sb
      .from("cobros_clientes")
      .select("id, cliente_id, cuenta_por_cobrar_id, venta_id, monto, metodo_pago, referencia, entidad_bancaria_id, anulado_at")
      .eq("empresa_id", empresaId)
      .eq("id", cobroId)
      .maybeSingle();
    if (cq.error) throw new ReciboError(cq.error.message, 500);
    if (!cq.data) throw new ReciboError("Cobro no encontrado.", 404);
    // Un recibo es la constancia de que el cliente pagó. Emitirlo sobre un
    // cobro anulado le daría un papel que respalda una plata que volvió a su
    // saldo (punto 10.3).
    if ((cq.data as { anulado_at?: string | null }).anulado_at) {
      throw new ReciboError("Ese cobro está anulado: no se le puede emitir recibo.", 409);
    }
    const cob = cq.data as unknown as Record<string, unknown>;

    const ex = await sb
      .from("recibos_dinero")
      .select(RECIBO_COLS)
      .eq("empresa_id", empresaId)
      .eq("cobro_cliente_id", cobroId)
      .maybeSingle();
    if (ex.data) return { recibo: ex.data as unknown as Record<string, unknown>, existed: true };

    // Concepto según saldo de la cuenta (cancelación vs parcial).
    let numeroVenta = "";
    let saldo = 0;
    let moneda = "PYG";
    if (cob.cuenta_por_cobrar_id) {
      const ctaQ = await sb
        .from("cuentas_por_cobrar")
        .select("numero_venta, saldo, moneda")
        .eq("empresa_id", empresaId)
        .eq("id", String(cob.cuenta_por_cobrar_id))
        .maybeSingle();
      const cta = (ctaQ.data ?? {}) as unknown as Record<string, unknown>;
      numeroVenta = (cta.numero_venta as string) || "";
      saldo = Number(cta.saldo) || 0;
      moneda = (cta.moneda as string) === "USD" ? "USD" : "PYG";
    }
    const concepto = saldo <= 0.001
      ? `Cancelación de cuenta ${numeroVenta}`.trim()
      : `Pago parcial de cuenta ${numeroVenta}`.trim();

    const { nombre, documento } = await nombreYDoc(sb, empresaId, cob.cliente_id ? String(cob.cliente_id) : null);

    return await insertarRecibo(sb, empresaId, usuario, {
      cliente_id: cob.cliente_id ? String(cob.cliente_id) : null,
      cliente_nombre: nombre,
      cliente_documento: documento,
      origen: "cobro_cxc",
      venta_id: cob.venta_id ? String(cob.venta_id) : null,
      cuenta_por_cobrar_id: cob.cuenta_por_cobrar_id ? String(cob.cuenta_por_cobrar_id) : null,
      cobro_cliente_id: cobroId,
      moneda,
      monto: Number(cob.monto) || 0,
      metodo_pago: (cob.metodo_pago as string) || "efectivo",
      entidad_bancaria_id: (cob.entidad_bancaria_id as string) || null,
      referencia: (cob.referencia as string) || null,
      concepto,
      observaciones: input.observaciones ?? null,
    }, sucursalId);
  }

  throw new ReciboError("Origen de recibo inválido.");
}

/**
 * Recibo único para un cobro agrupado (varias facturas, un solo cheque/pago).
 * Guarda una línea por factura en `recibos_dinero_items` con el importe
 * aplicado. Idempotente: si los mismos cobros ya tienen recibo agrupado, se
 * devuelve ese (evita emitir dos recibos del mismo cheque).
 */
export async function crearReciboAgrupado(
  sb: AppSupabaseClient,
  empresaId: string,
  cobroIds: string[],
  usuario: { id: string | null; nombre: string | null },
  sucursalId: string | null = null,
  observaciones: string | null = null
): Promise<{ recibo: Record<string, unknown>; existed: boolean }> {
  const ids = [...new Set(cobroIds.filter(Boolean))];
  if (ids.length === 0) throw new ReciboError("Faltan los cobros del recibo.");

  const cq = await sb
    .from("cobros_clientes")
    .select("id, cliente_id, cuenta_por_cobrar_id, venta_id, monto, metodo_pago, referencia, titular, observaciones, entidad_bancaria_id, entidad_nombre_snapshot, anulado_at")
    .eq("empresa_id", empresaId)
    .in("id", ids);
  if (cq.error) throw new ReciboError(cq.error.message, 500);
  const cobros = (cq.data ?? []) as unknown as {
    id: string; cliente_id: string; cuenta_por_cobrar_id: string | null; venta_id: string | null; monto: number | string;
    metodo_pago: string | null; referencia: string | null; titular: string | null; observaciones: string | null;
    entidad_bancaria_id: string | null; entidad_nombre_snapshot: string | null; anulado_at: string | null;
  }[];
  if (cobros.length !== ids.length) throw new ReciboError("Algún cobro no se encontró.", 404);
  if (cobros.some((c) => c.anulado_at)) throw new ReciboError("Hay un cobro anulado: no se le puede emitir recibo.", 409);
  if (new Set(cobros.map((c) => c.cliente_id)).size !== 1) throw new ReciboError("Los cobros son de clientes distintos.");

  // ¿Ya hay recibo para alguno de estos cobros?
  const ya = await sb
    .from("recibos_dinero_items")
    .select("recibo_id, cobro_cliente_id")
    .eq("empresa_id", empresaId)
    .in("cobro_cliente_id", ids);
  const previos = (ya.data ?? []) as unknown as { recibo_id: string }[];
  if (previos.length > 0) {
    const rid = previos[0].recibo_id;
    const ex = await sb.from("recibos_dinero").select(RECIBO_COLS).eq("empresa_id", empresaId).eq("id", rid).maybeSingle();
    if (ex.data) return { recibo: ex.data as unknown as Record<string, unknown>, existed: true };
  }

  const cuentaIds = cobros.map((c) => c.cuenta_por_cobrar_id).filter((x): x is string => !!x);
  const ctaQ = await sb
    .from("cuentas_por_cobrar")
    .select("id, numero_venta, fecha_vencimiento, saldo, moneda")
    .eq("empresa_id", empresaId)
    .in("id", cuentaIds);
  const cuentas = (ctaQ.data ?? []) as unknown as {
    id: string; numero_venta: string | null; fecha_vencimiento: string | null; saldo: number | string; moneda: string;
  }[];

  const primero = cobros[0];
  const { nombre, documento } = await nombreYDoc(sb, empresaId, primero.cliente_id);
  const total = cobros.reduce((a, c) => a + (Number(c.monto) || 0), 0);
  const obsCheque = [
    primero.entidad_nombre_snapshot ? `Banco: ${primero.entidad_nombre_snapshot}` : "",
    primero.titular ? `Titular: ${primero.titular}` : "",
    primero.observaciones ?? "",
    observaciones ?? "",
  ].filter(Boolean).join(" · ");

  const { recibo, existed } = await insertarRecibo(sb, empresaId, usuario, {
    cliente_id: primero.cliente_id,
    cliente_nombre: nombre,
    cliente_documento: documento,
    origen: "cobro_cxc",
    venta_id: null,
    cuenta_por_cobrar_id: null,
    cobro_cliente_id: null,
    moneda: cuentas[0]?.moneda === "USD" ? "USD" : "PYG",
    monto: total,
    metodo_pago: primero.metodo_pago || "efectivo",
    entidad_bancaria_id: primero.entidad_bancaria_id,
    referencia: primero.referencia,
    concepto: `Cobro agrupado de ${cobros.length} factura${cobros.length === 1 ? "" : "s"}`,
    observaciones: obsCheque || null,
  }, sucursalId);

  const filas = cobros.map((c) => {
    const cta = cuentas.find((x) => x.id === c.cuenta_por_cobrar_id);
    return {
      recibo_id: String(recibo.id),
      empresa_id: empresaId,
      cuenta_por_cobrar_id: c.cuenta_por_cobrar_id,
      cobro_cliente_id: c.id,
      numero_documento: cta?.numero_venta ?? null,
      fecha_vencimiento: cta?.fecha_vencimiento ?? null,
      importe_aplicado: Number(c.monto) || 0,
    };
  });
  const it = await sb.from("recibos_dinero_items").insert(filas);
  if (it.error) throw new ReciboError(it.error.message, 500);
  return { recibo, existed };
}

type InsertData = {
  cliente_id: string | null;
  cliente_nombre: string;
  cliente_documento: string | null;
  origen: OrigenRecibo;
  venta_id: string | null;
  cuenta_por_cobrar_id: string | null;
  cobro_cliente_id: string | null;
  moneda: string;
  monto: number;
  metodo_pago: string | null;
  entidad_bancaria_id: string | null;
  referencia: string | null;
  concepto: string | null;
  observaciones: string | null;
};

async function insertarRecibo(
  sb: AppSupabaseClient,
  empresaId: string,
  usuario: { id: string | null; nombre: string | null },
  d: InsertData,
  sucursalId: string | null = null
): Promise<{ recibo: Record<string, unknown>; existed: boolean }> {
  const numero = await siguienteNumero(sb, empresaId);
  const ins = await sb
    .from("recibos_dinero")
    .insert({
      empresa_id: empresaId,
      numero_recibo: numero,
      ...d,
      usuario_id: usuario.id,
      usuario_nombre: usuario.nombre,
      sucursal_id: sucursalId,
    })
    .select(RECIBO_COLS)
    .single();
  if (ins.error) {
    // Carrera: si otro proceso creó el recibo (índice único por cobro/venta), reutilizar.
    const code = (ins.error as { code?: string }).code;
    if (code === "23505") {
      let q = sb.from("recibos_dinero").select(RECIBO_COLS).eq("empresa_id", empresaId);
      if (d.cobro_cliente_id) q = q.eq("cobro_cliente_id", d.cobro_cliente_id);
      else if (d.venta_id) q = q.eq("venta_id", d.venta_id).eq("origen", "venta_contado");
      const again = await q.maybeSingle();
      if (again.data) return { recibo: again.data as unknown as Record<string, unknown>, existed: true };
    }
    throw new ReciboError(ins.error.message, 500);
  }
  return { recibo: ins.data as unknown as Record<string, unknown>, existed: false };
}
