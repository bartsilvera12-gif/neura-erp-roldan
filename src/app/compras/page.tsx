"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { getCompras } from "@/lib/compras/storage";
import ExportExcelButton from "@/components/ui/ExportExcelButton";
import ImprimirTablaButton from "@/components/ui/ImprimirTablaButton";
import EdgeScrollArea from "@/components/ui/EdgeScrollArea";
import { FancySelect } from "@/components/ui/FancySelect";
import MobileFab from "@/components/ui/MobileFab";
import AnularCompraModal from "./AnularCompraModal";
import PagarCompraModal from "./PagarCompraModal";
import { useModoPersistido } from "@/components/ui/ToggleNutricionConsig";
import { apiFetch } from "@/lib/api/fetch-with-supabase-session";
import { useIsAdmin } from "@/lib/auth/use-is-admin";
import OrdenesEnCompras from "@/components/compras/OrdenesEnCompras";
import type { Compra, TipoPago, Moneda } from "@/lib/compras/types";
import NotaCreditoCompraModal from "@/components/compras/NotaCreditoCompraModal";

import { FileText, Paperclip, History } from "lucide-react";
import HistorialPreciosModal from "@/components/compras/HistorialPreciosModal";
import { formatearMoneda } from "@/lib/moneda";

/** Igual que LIMITE_COMPRAS_LISTADO en compras-pg.ts: llegar a ese número no es "el total". */
const LIMITE_LISTADO = 300;

const inputFilterClass =
  "border border-slate-200 rounded-lg px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-[#4FAEB2] focus:outline-none bg-white";

function formatGs(valor: number) {
  return `Gs. ${Math.round(valor).toLocaleString("es-PY")}`;
}

/**
 * Cuántos dólares fue la compra.
 *
 * El total se guarda SIEMPRE en guaraníes, y `tipo_cambio` es el que se usó al
 * registrarla. Para una compra hecha en dólares eso devuelve los dólares
 * reales de la factura. Para una compra en guaraníes no hay monto en dólares:
 * no se guardó ninguna cotización, y convertirla con la del día sería un
 * número inventado, así que va vacía.
 */
function montoEnDolares(g: { moneda: Moneda; total: number; tipo_cambio: number }): number | null {
  if (g.moneda !== "USD") return null;
  const tc = Number(g.tipo_cambio) || 0;
  if (tc <= 0) return null;
  return g.total / tc;
}

const formatUsd = (v: number) => `U$ ${v.toLocaleString("es-PY", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

function formatFecha(iso: string) {
  try {
    const d = new Date(iso);
    const dd = String(d.getDate()).padStart(2, "0");
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const yyyy = d.getFullYear();
    const hh = String(d.getHours()).padStart(2, "0");
    const min = String(d.getMinutes()).padStart(2, "0");
    return `${dd}/${mm}/${yyyy} ${hh}:${min}`;
  } catch {
    return iso;
  }
}

const tipoPagoBadge: Record<TipoPago, string> = {
  contado: "bg-blue-50 text-blue-700",
  credito: "bg-orange-50 text-orange-700",
};

const metodoPagoBadge: Record<string, { label: string; className: string }> = {
  efectivo: { label: "Efectivo", className: "bg-emerald-50 text-emerald-700" },
  transferencia: { label: "Transferencia", className: "bg-indigo-50 text-indigo-700" },
  tarjeta: { label: "Tarjeta", className: "bg-amber-50 text-amber-800" },
};

function formatFechaDate(fecha: string | null | undefined): string {
  if (!fecha) return "—";
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(fecha);
  if (m) return `${m[3]}/${m[2]}/${m[1]}`;
  return fecha;
}

type GrupoCompra = {
  numero_control: string;
  proveedor_id: string | null;
  proveedor_nombre: string;
  fecha: string;
  fecha_factura: string | null;
  metodo_pago: string | null;
  tipo_pago: TipoPago;
  plazo_dias?: number;
  moneda: Moneda;
  items: Compra[];
  /** Siempre en guaraníes: el costo se convierte al registrar la compra. */
  total: number;
  comprobante: boolean;
  anulada: boolean;
  pagada: boolean;
  /** Columnas del listado del sistema viejo (pedido del cliente). */
  numero_factura: string | null;
  /** El tipo de cambio CON EL QUE SE REGISTRÓ la compra. 1 si fue en guaraníes. */
  tipo_cambio: number;
  /** Para la hora de carga. */
  created_at: string | null;
  /** Aprobación y recepción (script 104). recepcion null = compra de antes. */
  recepcion: "pendiente" | "en_transito" | "recibida" | null;
  aprobada_1_nombre: string | null;
  aprobada_2_nombre: string | null;
  en_transito_nombre: string | null;
  recibida_nombre: string | null;
  yo_aprobe: boolean;
};

type EtapaCompra = "anulada" | "activa" | "pendiente" | "aprobada" | "en_transito" | "recibida";

/** En qué paso está la compra y cuántas aprobaciones tiene. */
function etapaCompra(g: GrupoCompra): { etapa: EtapaCompra; aprob: number } {
  const aprob = (g.aprobada_1_nombre ? 1 : 0) + (g.aprobada_2_nombre ? 1 : 0);
  if (g.anulada) return { etapa: "anulada", aprob };
  if (g.recepcion == null) return { etapa: "activa", aprob }; // de antes del script 104
  if (g.recepcion === "recibida") return { etapa: "recibida", aprob };
  if (g.recepcion === "en_transito") return { etapa: "en_transito", aprob };
  return { etapa: aprob >= 2 ? "aprobada" : "pendiente", aprob };
}

const ETAPA: Record<EtapaCompra, { txt: string; cls: string; dot: string }> = {
  anulada: { txt: "Anulado", cls: "bg-rose-50 text-rose-700", dot: "bg-rose-500" },
  activa: { txt: "Activo", cls: "bg-emerald-50 text-emerald-700", dot: "bg-emerald-500" },
  pendiente: { txt: "Pendiente", cls: "bg-amber-50 text-amber-800", dot: "bg-amber-500" },
  aprobada: { txt: "Aprobado", cls: "bg-emerald-50 text-emerald-700", dot: "bg-emerald-500" },
  en_transito: { txt: "En tránsito", cls: "bg-violet-50 text-violet-700", dot: "bg-violet-500" },
  recibida: { txt: "Recibido", cls: "bg-sky-50 text-sky-700", dot: "bg-sky-500" },
};

/** Etiqueta de estado + «1/2» + quién aprobó, como en las órdenes de compra. */
function EstadoCompra({ g }: { g: GrupoCompra }) {
  const { etapa, aprob } = etapaCompra(g);
  const e = ETAPA[etapa];
  const conFlujo = etapa !== "activa" && etapa !== "anulada";
  const quienes = [g.aprobada_1_nombre, g.aprobada_2_nombre].filter(Boolean).join(" · ");
  return (
    <div>
      <span className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${e.cls}`}>
        <span className={`h-1.5 w-1.5 rounded-full ${e.dot}`} />
        {e.txt}
      </span>
      {conFlujo && (
        <span
          className={`ml-1.5 rounded-full px-1.5 py-0.5 font-mono text-[10px] font-bold ${aprob >= 2 ? "bg-emerald-100 text-emerald-700" : "bg-slate-200 text-slate-600"}`}
          title="Aprobaciones de administradores: hacen falta dos"
        >
          {aprob}/2
        </span>
      )}
      {conFlujo && quienes && (
        <span className="mt-0.5 block text-[11px] text-slate-500">Aprobó {quienes}</span>
      )}
    </div>
  );
}

function agrupar(rows: Compra[]): GrupoCompra[] {
  const map = new Map<string, GrupoCompra>();
  for (const c of rows) {
    const key = c.numero_control || c.id;
    let g = map.get(key);
    if (!g) {
      g = {
        numero_control: c.numero_control,
        proveedor_id: c.proveedor_id ?? null,
        proveedor_nombre: c.proveedor_nombre,
        fecha: c.fecha,
        fecha_factura: c.fecha_factura ?? null,
        metodo_pago: c.metodo_pago ?? null,
        tipo_pago: c.tipo_pago,
        plazo_dias: c.plazo_dias,
        moneda: c.moneda,
        items: [],
        total: 0,
        comprobante: false,
        anulada: c.estado === "anulada",
        pagada: c.estado === "pagada",
        numero_factura: c.numero_factura ?? null,
        tipo_cambio: Number(c.tipo_cambio) || 1,
        created_at: c.created_at ?? null,
        recepcion: c.recepcion ?? null,
        aprobada_1_nombre: c.aprobada_1_nombre ?? null,
        aprobada_2_nombre: c.aprobada_2_nombre ?? null,
        en_transito_nombre: c.en_transito_nombre ?? null,
        recibida_nombre: c.recibida_nombre ?? null,
        yo_aprobe: c.yo_aprobe === true,
      };
      map.set(key, g);
    }
    g.items.push(c);
    g.total += Number(c.total) || 0;
    if (c.comprobante_storage_path) g.comprobante = true;
    if (c.estado === "anulada") g.anulada = true;
    // Una compra son varias filas: alcanza con que una esté pagada.
    if (c.estado === "pagada") g.pagada = true;
  }
  return [...map.values()].sort(
    (a, b) => new Date(b.fecha).getTime() - new Date(a.fecha).getTime()
  );
}

function resumenProductos(items: Compra[]): string {
  if (items.length === 0) return "—";
  if (items.length === 1) return items[0].producto_nombre;
  return `${items[0].producto_nombre} + ${items.length - 1} más`;
}

// ── Header con toggle ─────────────────────────────────────────────────────────
function Header({ modo, setModo }: { modo: "nutricion" | "consignataria"; setModo: (m: "nutricion" | "consignataria") => void }) {
  return (
    <div className="flex items-start justify-between gap-3">
      <div>
        <div className="flex items-center gap-2">
          <span
            aria-hidden="true"
            className="inline-block h-1.5 w-1.5 rounded-full bg-[#4FAEB2]"
            style={{ boxShadow: "0 0 0 3px rgba(79, 174, 178, 0.18)" }}
          />
          <p className="text-[11px] font-semibold uppercase tracking-[0.18em] text-[#4FAEB2]">
            Zentra · Adquisiciones
          </p>
        </div>
        <h1 className="mt-1 text-xl font-semibold tracking-tight text-slate-900">Compras</h1>
        <p className="mt-0.5 text-xs text-slate-500">Registro de órdenes de compra a proveedores</p>
      </div>
    </div>
  );
}

// ── VISTA NUTRICIÓN (comportamiento actual) ────────────────────────────────────
function VistaNutricion() {
  const [todas, setTodas] = useState<Compra[]>([]);
  const [busqueda, setBusqueda] = useState("");
  const [filtroTipoPago, setFiltroTipoPago] = useState<TipoPago | "">("");
  const [desde, setDesde] = useState("");
  const [hasta, setHasta] = useState("");
  const [expandidos, setExpandidos] = useState<Set<string>>(new Set());
  const [anularTarget, setAnularTarget] = useState<{ numero: string; proveedor: string } | null>(null);
  const [ncTarget, setNcTarget] = useState<GrupoCompra | null>(null);
  const [pagarTarget, setPagarTarget] = useState<GrupoCompra | null>(null);
  /** Compra abierta en el detalle (clic en la fila). Ahí van Nota de crédito, Pagar y Anular. */
  const [detalle, setDetalle] = useState<GrupoCompra | null>(null);
  const [avisoPago, setAvisoPago] = useState<{ nivel: "ok" | "aviso"; mensaje: string } | null>(null);
  // Aviso que deja Nueva compra al guardar (p. ej. «pendiente de aprobación»).
  useEffect(() => {
    let msg: string | null = null;
    try {
      msg = sessionStorage.getItem("compras:aviso");
      if (msg) sessionStorage.removeItem("compras:aviso");
    } catch { /* sin storage no hay aviso */ }
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (msg) setAvisoPago({ nivel: "ok", mensaje: msg });
  }, []);
  const [historial, setHistorial] = useState(false);
  // Notas de crédito de compra imputadas, sumadas por numero_control. Se usan para
  // mostrar el saldo neto (total − NC) en la fila, así el descuento se ve acá mismo.
  const [ncMap, setNcMap] = useState<Map<string, number>>(new Map());
  const { isAdmin } = useIsAdmin();

  async function cargarNc() {
    try {
      const res = await apiFetch("/api/compras/notas-credito");
      const body = await res.json().catch(() => ({}));
      const list = (body?.data?.notasCredito ?? []) as Array<{
        compra_numero_control: string | null;
        monto: number | string;
      }>;
      const m = new Map<string, number>();
      for (const r of list) {
        const k = r.compra_numero_control ?? "";
        if (!k) continue;
        m.set(k, (m.get(k) ?? 0) + (Number(r.monto) || 0));
      }
      setNcMap(m);
    } catch {
      /* si falla, simplemente no mostramos el neto */
    }
  }

  async function recargar() {
    const data = await getCompras();
    setTodas(data);
    void cargarNc();
  }

  useEffect(() => {
    let cancel = false;
    getCompras().then((data) => {
      if (cancel) return;
      setTodas(data);
    });
    void cargarNc();
    return () => { cancel = true; };
  }, []);

  const grupos = useMemo(() => agrupar(todas), [todas]);

  const filtrados = useMemo(() => {
    const texto = busqueda.toLowerCase().trim();
    return grupos.filter((g) => {
      const coincideTexto =
        texto === "" ||
        g.proveedor_nombre.toLowerCase().includes(texto) ||
        g.numero_control.toLowerCase().includes(texto) ||
        g.items.some((i) => i.producto_nombre.toLowerCase().includes(texto));
      const coincideTipoPago = filtroTipoPago === "" || g.tipo_pago === filtroTipoPago;
      let coincideFecha = true;
      if (desde || hasta) {
        const d = new Date(g.fecha);
        const dia = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
        if (desde && dia < desde) coincideFecha = false;
        if (hasta && dia > hasta) coincideFecha = false;
      }
      return coincideTexto && coincideTipoPago && coincideFecha;
    });
  }, [grupos, busqueda, filtroTipoPago, desde, hasta]);

  const hayFiltros = busqueda || filtroTipoPago || desde || hasta;

  function toggle(numero: string) {
    setExpandidos((prev) => {
      const next = new Set(prev);
      if (next.has(numero)) next.delete(numero);
      else next.add(numero);
      return next;
    });
  }

  return (
    <>
      {avisoPago && (
        <div className={`mb-4 flex items-start gap-3 rounded-xl border px-4 py-3 text-sm leading-snug shadow-sm ${
          avisoPago.nivel === "aviso"
            ? "border-amber-200 bg-amber-50 text-amber-900"
            : "border-emerald-200 bg-emerald-50 text-emerald-900"
        }`}>
          <span className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[11px] font-bold text-white ${
            avisoPago.nivel === "aviso" ? "bg-amber-500" : "bg-emerald-500"
          }`}>{avisoPago.nivel === "aviso" ? "!" : "✓"}</span>
          <span className="flex-1">{avisoPago.mensaje}</span>
          <button
            type="button" onClick={() => setAvisoPago(null)}
            className="shrink-0 rounded-md px-2 py-0.5 text-xs font-semibold hover:bg-black/5"
            aria-label="Cerrar aviso"
          >
            Cerrar
          </button>
        </div>
      )}
      <div className="rounded-xl border border-slate-200 bg-white p-4 ring-1 ring-[#4FAEB2]/15 sm:p-5 lg:p-6">
        <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-xl font-semibold">Órdenes de compra</h2>
          <div className="flex items-center gap-3">
            <span className="inline-flex items-start gap-2">
              <ExportExcelButton url="/api/compras/export" />
              <ImprimirTablaButton
              titulo="Compras"
              subtitulo={filtrados.length !== grupos.length ? "Filtrado" : undefined}
              columnas={["N° control", "Proveedor", "Productos", "Cant.", "Total", "Pago", "Método", "Fecha", "Fecha factura", "Estado"]}
              sumar={[3, 4]}
              filas={filtrados.map((g) => [
                g.numero_control,
                g.proveedor_nombre,
                g.items.length === 1 ? g.items[0].producto_nombre : `${g.items.length} productos`,
                g.items.length,
                g.total,
                g.tipo_pago,
                g.metodo_pago ?? "",
                formatFecha(g.fecha),
                formatFechaDate(g.fecha_factura),
                g.anulada ? "ANULADA" : "",
              ])}
            />
            </span>
            {/* A cuánto se compró cada artículo las veces anteriores. */}
            <button
              type="button" onClick={() => setHistorial(true)}
              className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-50"
            >
              <History className="h-4 w-4" /> Historial de precios
            </button>
            <Link
              href="/ordenes-compra"
              className="rounded-lg border border-[#4FAEB2] px-3 py-1.5 text-xs font-semibold text-[#3F8E91] transition-colors hover:bg-[#4FAEB2]/10"
            >
              <FileText className="h-4 w-4" /> Órdenes de compra
            </Link>
            <Link
              href="/compras/nueva"
              className="rounded-lg bg-[#4FAEB2] px-3 py-1.5 text-xs font-semibold text-white shadow-sm shadow-[#4FAEB2]/25 transition-colors hover:bg-[#3F8E91]"
            >
              + Nueva compra
            </Link>
          </div>
        </div>

        {/* Pedido del cliente: las órdenes sin factura, acá mismo. */}
        <OrdenesEnCompras />

        <div className="flex flex-wrap items-center gap-3 mb-5 pb-5 border-b border-gray-100">
          <input
            type="text"
            placeholder="Buscar por proveedor, producto o N° control..."
            value={busqueda}
            onChange={(e) => setBusqueda(e.target.value)}
            className={`${inputFilterClass} min-w-0 flex-1 sm:min-w-72`}
          />
          <FancySelect
            value={filtroTipoPago}
            onChange={(v) => setFiltroTipoPago(v as TipoPago | "")}
            ariaLabel="Filtrar por tipo de pago"
            className="w-44"
            size="sm"
            options={[
              { value: "", label: "Todos los pagos" },
              { value: "contado", label: "Contado" },
              { value: "credito", label: "Crédito" },
            ]}
          />
          <label className="text-xs font-semibold text-slate-500">
            Desde
            <input
              type="date"
              value={desde}
              onChange={(e) => setDesde(e.target.value)}
              className="ml-2 rounded-lg border border-slate-200 px-2 py-1.5 text-sm"
            />
          </label>
          <label className="text-xs font-semibold text-slate-500">
            Hasta
            <input
              type="date"
              value={hasta}
              onChange={(e) => setHasta(e.target.value)}
              className="ml-2 rounded-lg border border-slate-200 px-2 py-1.5 text-sm"
            />
          </label>
          {hayFiltros && (
            <button
              onClick={() => { setBusqueda(""); setFiltroTipoPago(""); setDesde(""); setHasta(""); }}
              className="text-sm text-gray-400 hover:text-gray-600 transition-colors px-2"
            >
              Limpiar filtros
            </button>
          )}
          <span className="ml-auto text-sm text-gray-400">
            {filtrados.length} de {grupos.length >= LIMITE_LISTADO ? `las últimas ${grupos.length}` : grupos.length} compras
          </span>
        </div>

        <EdgeScrollArea>
          {/* Las mismas columnas del listado de siempre (las del sistema viejo,
              pedidas por el cliente), con un estilo más prolijo: cabecera
              suave, sin títulos partidos, etiquetas de color y la hora bajo
              la fecha. */}
          <table className="w-full min-w-[960px] lg:min-w-0 text-left text-sm">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50/80 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                <th className="whitespace-nowrap py-3 pl-4 pr-3">N° Control</th>
                <th className="hidden whitespace-nowrap px-3 py-3 xl:table-cell">N° Factura</th>
                <th className="whitespace-nowrap px-3 py-3">Proveedor</th>
                <th className="whitespace-nowrap px-3 py-3">Productos</th>
                <th className="whitespace-nowrap px-3 py-3 text-right">Cant.</th>
                <th className="hidden whitespace-nowrap px-3 py-3 xl:table-cell">Estado</th>
                <th className="hidden whitespace-nowrap px-3 py-3 text-right xl:table-cell">M. Dólar</th>
                <th className="whitespace-nowrap px-3 py-3 text-right">Total Gs.</th>
                <th className="hidden whitespace-nowrap px-3 py-3 xl:table-cell">Moneda</th>
                <th className="hidden whitespace-nowrap px-3 py-3 text-right xl:table-cell">TC</th>
                <th className="hidden whitespace-nowrap px-3 py-3 lg:table-cell">Pago</th>
                <th className="hidden whitespace-nowrap px-3 py-3 lg:table-cell">Método</th>
                <th className="whitespace-nowrap px-3 py-3">Fecha</th>
                <th className="hidden whitespace-nowrap px-3 py-3 lg:table-cell">Fecha factura</th>
                <th className="w-8 py-3 pr-4" />
              </tr>
            </thead>
            <tbody>
              {filtrados.length === 0 ? (
                <tr>
                  <td colSpan={15} className="py-12 text-center text-gray-400">
                    {grupos.length === 0 ? "No hay compras registradas" : "Ninguna compra coincide con los filtros"}
                  </td>
                </tr>
              ) : (
                filtrados.map((g) => {
                  const abierto = expandidos.has(g.numero_control);
                  const multi = g.items.length > 1;
                  const usd = montoEnDolares(g);
                  const nc = g.tipo_pago === "credito" && !g.anulada ? (ncMap.get(g.numero_control) ?? 0) : 0;
                  const [fechaDia, fechaHora] = formatFecha(g.fecha).split(" ");
                  return (
                    <FragmentRow key={g.numero_control}>
                      <tr
                        className={`group cursor-pointer border-b border-slate-100 transition-colors hover:bg-[#4FAEB2]/[0.05] ${g.anulada ? "opacity-55" : ""}`}
                        onClick={() => setDetalle(g)}
                        title="Ver los datos de la compra"
                      >
                        <td className="whitespace-nowrap py-3.5 pl-4 pr-3">
                          <div className="flex items-center gap-1">
                            {multi && (
                              <button
                                type="button"
                                onClick={(e) => { e.stopPropagation(); toggle(g.numero_control); }}
                                className="-ml-1 rounded px-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                                title={abierto ? "Ocultar productos" : "Ver productos"}
                              >
                                {abierto ? "▾" : "▸"}
                              </button>
                            )}
                            <span className={`font-mono text-xs font-medium ${g.anulada ? "line-through text-slate-400" : "text-slate-700"}`}>
                              {g.numero_control}
                            </span>
                          </div>
                        </td>
                        <td className="hidden whitespace-nowrap px-3 py-3.5 font-mono text-xs text-slate-600 xl:table-cell">
                          {g.numero_factura || <span className="text-slate-300">—</span>}
                        </td>
                        <td className="px-3 py-3.5">
                          <span className={`font-medium text-slate-800 ${g.anulada ? "line-through" : ""}`}>{g.proveedor_nombre}</span>
                        </td>
                        <td className="max-w-[240px] px-3 py-3.5 text-slate-600">
                          <div className="line-clamp-2">{resumenProductos(g.items)}</div>
                          {g.comprobante && (
                            <a
                              href={`/api/compras/comprobante?numero_control=${encodeURIComponent(g.numero_control)}`}
                              target="_blank"
                              rel="noopener noreferrer"
                              onClick={(e) => e.stopPropagation()}
                              className="mt-0.5 inline-flex items-center gap-1 text-xs font-medium text-[#4FAEB2] hover:text-[#3F8E91] hover:underline"
                            >
                              <Paperclip className="h-3.5 w-3.5" /> Comprobante
                            </a>
                          )}
                        </td>
                        <td className="px-3 py-3.5 text-right tabular-nums text-slate-700">
                          {g.items.reduce((s, it) => s + (Number(it.cantidad) || 0), 0)}
                        </td>
                        <td className="hidden whitespace-nowrap px-3 py-3.5 xl:table-cell">
                          <EstadoCompra g={g} />
                        </td>
                        <td className="hidden whitespace-nowrap px-3 py-3.5 text-right tabular-nums font-semibold text-slate-900 xl:table-cell">
                          {usd == null ? <span className="text-slate-300 font-normal">—</span> : formatUsd(usd)}
                        </td>
                        <td className="whitespace-nowrap px-3 py-3.5 text-right tabular-nums">
                          {nc > 0 ? (
                            <div className="flex flex-col items-end leading-tight">
                              <span className="text-[11px] text-slate-400 line-through">{formatGs(g.total)}</span>
                              <span className="text-[11px] font-medium text-violet-600">NC −{formatGs(nc)}</span>
                              <span className="font-semibold text-slate-900">Saldo {formatGs(Math.max(0, g.total - nc))}</span>
                            </div>
                          ) : (
                            <span className={`font-semibold ${g.anulada ? "line-through text-slate-500" : "text-slate-900"}`}>{formatGs(g.total)}</span>
                          )}
                        </td>
                        <td className="hidden px-3 py-3.5 xl:table-cell">
                          <span className={`inline-flex rounded-md px-2 py-0.5 text-[11px] font-semibold ${
                            g.moneda === "USD" ? "bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200" : "bg-slate-100 text-slate-600"
                          }`}>
                            {g.moneda === "USD" ? "Dólar" : "Gs."}
                          </span>
                        </td>
                        <td className="hidden whitespace-nowrap px-3 py-3.5 text-right text-xs tabular-nums text-slate-600 xl:table-cell">
                          {g.moneda === "USD"
                            ? (Number(g.tipo_cambio) || 1).toLocaleString("es-PY")
                            : <span className="text-slate-300">—</span>}
                        </td>
                        <td className="hidden whitespace-nowrap px-3 py-3.5 lg:table-cell">
                          <span className={`inline-flex rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${g.tipo_pago ? tipoPagoBadge[g.tipo_pago] : "bg-gray-100 text-gray-500"}`}>
                            {g.tipo_pago === "contado" ? "Contado" : g.tipo_pago === "credito" ? `Crédito ${g.plazo_dias ?? ""}d` : "—"}
                          </span>
                        </td>
                        <td className="hidden whitespace-nowrap px-3 py-3.5 lg:table-cell">
                          {g.metodo_pago && metodoPagoBadge[g.metodo_pago] ? (
                            <span className={`inline-flex rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${metodoPagoBadge[g.metodo_pago].className}`}>
                              {metodoPagoBadge[g.metodo_pago].label}
                            </span>
                          ) : (
                            <span className="text-xs text-slate-300">—</span>
                          )}
                        </td>
                        <td className="whitespace-nowrap px-3 py-3.5 tabular-nums">
                          <div className="text-xs text-slate-700">{fechaDia}</div>
                          <div className="text-[11px] text-slate-400">{fechaHora}</div>
                        </td>
                        <td className="hidden whitespace-nowrap px-3 py-3.5 text-xs tabular-nums text-slate-500 lg:table-cell">
                          {g.fecha_factura ? formatFechaDate(g.fecha_factura) : <span className="text-slate-300">—</span>}
                        </td>
                        <td className="py-3.5 pr-4 text-right text-lg leading-none text-slate-300 transition-colors group-hover:text-[#3F8E91]">
                          {/* Nota de crédito, Pagar y Anular están en el detalle. */}
                          ›
                        </td>
                      </tr>

                      {abierto && multi && g.items.map((it) => (
                        // Las celdas vacías acompañan a las columnas de la
                        // cabecera: el nombre cae bajo «Productos», la cantidad
                        // bajo «Cant.» y el importe bajo «Total Gs.».
                        <tr key={it.id} className="border-b border-slate-100 bg-slate-50/60 text-xs">
                          <td className="py-2 pl-4 pr-3" />
                          <td className="hidden xl:table-cell" />
                          <td className="px-3 py-2" />
                          <td className="px-3 py-2 text-slate-700">
                            <span className="font-medium">{it.producto_nombre}</span>
                            <span className="ml-2 font-mono text-slate-400">{formatGs(it.costo_unitario)}/u</span>
                          </td>
                          <td className="px-3 py-2 text-right tabular-nums text-slate-600">{it.cantidad}</td>
                          <td className="hidden xl:table-cell" />
                          <td className="hidden xl:table-cell" />
                          <td className="px-3 py-2 text-right tabular-nums text-slate-700">{formatGs(it.total)}</td>
                          <td className="hidden xl:table-cell" />
                          <td className="hidden xl:table-cell" />
                          <td className="hidden lg:table-cell" />
                          <td className="hidden lg:table-cell" />
                          <td />
                          <td className="hidden lg:table-cell" />
                          <td />
                        </tr>
                      ))}
                    </FragmentRow>
                  );
                })
              )}
            </tbody>
            {/* Totales de lo que se está viendo (con los filtros aplicados).
                Las anuladas no suman: revirtieron su stock y su plata. Una
                celda por columna, con la misma visibilidad que la cabecera:
                con colSpan el pie se corre donde se ocultan columnas. */}
            {filtrados.length > 0 && (() => {
              const vivas = filtrados.filter((g) => !g.anulada);
              const totalGs = vivas.reduce((s, g) => s + (Number(g.total) || 0), 0);
              const totalUsd = vivas.reduce((s, g) => s + (montoEnDolares(g) ?? 0), 0);
              const hayAnuladas = filtrados.length > vivas.length;
              return (
                <tfoot>
                  <tr className="border-t border-slate-200 bg-slate-50/80 font-semibold text-slate-800">
                    <td className="whitespace-nowrap py-3 pl-4 pr-3 text-[11px] uppercase tracking-wide text-slate-500">
                      Totales
                    </td>
                    <td className="hidden xl:table-cell" />
                    <td className="px-3 py-3 text-xs font-normal text-slate-500">
                      {vivas.length} compra{vivas.length === 1 ? "" : "s"}
                      {hayAnuladas ? " (sin las anuladas)" : ""}
                    </td>
                    <td className="px-3 py-3" />
                    <td className="px-3 py-3 text-right tabular-nums">
                      {vivas.reduce((s, g) => s + g.items.reduce((t, it) => t + (Number(it.cantidad) || 0), 0), 0)}
                    </td>
                    <td className="hidden xl:table-cell" />
                    <td className="hidden whitespace-nowrap px-3 py-3 text-right tabular-nums xl:table-cell" title="Suma de las compras hechas en dólares">
                      {totalUsd > 0 ? formatUsd(totalUsd) : <span className="font-normal text-slate-300">—</span>}
                    </td>
                    <td className="whitespace-nowrap px-3 py-3 text-right tabular-nums">{formatGs(totalGs)}</td>
                    <td className="hidden xl:table-cell" />
                    <td className="hidden xl:table-cell" />
                    <td className="hidden lg:table-cell" />
                    <td className="hidden lg:table-cell" />
                    <td />
                    <td className="hidden lg:table-cell" />
                    <td />
                  </tr>
                </tfoot>
              );
            })()}
          </table>
        </EdgeScrollArea>
      </div>

      {/* Qué pasó con el pago. El caso que hay que avisar sí o sí es que no
          hubiera turno abierto: la compra queda pagada igual, pero la plata no
          salió de ninguna caja y antes eso pasaba en silencio. */}

      <MobileFab href="/compras/nueva" label="Nueva compra" />

      {pagarTarget && (
        <PagarCompraModal
          numero={pagarTarget.numero_control}
          proveedor={pagarTarget.proveedor_nombre}
          total={pagarTarget.total}
          moneda={pagarTarget.moneda}
          onClose={() => setPagarTarget(null)}
          onPagada={(aviso) => { setPagarTarget(null); setAvisoPago(aviso); void recargar(); }}
        />
      )}

      {detalle && (
        <DetalleCompraModal
          g={detalle}
          nc={detalle.tipo_pago === "credito" && !detalle.anulada ? (ncMap.get(detalle.numero_control) ?? 0) : 0}
          isAdmin={isAdmin}
          onClose={() => setDetalle(null)}
          onNotaCredito={() => { setNcTarget(detalle); setDetalle(null); }}
          onPagar={() => { setPagarTarget(detalle); setDetalle(null); }}
          onAnular={() => { setAnularTarget({ numero: detalle.numero_control, proveedor: detalle.proveedor_nombre }); setDetalle(null); }}
          onFlujo={async (accion) => {
            const r = await apiFetch(`/api/compras/${encodeURIComponent(detalle.numero_control)}/flujo`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ accion }),
            });
            const j = await r.json().catch(() => null);
            if (!r.ok || !j?.success) return j?.error ?? `No se pudo registrar (${r.status}).`;
            setDetalle(null);
            setAvisoPago({
              nivel: j.data?.warning ? "aviso" : "ok",
              mensaje: [j.data?.mensaje, j.data?.warning].filter(Boolean).join(" "),
            });
            void recargar();
            return null;
          }}
        />
      )}

      {anularTarget && (
        <AnularCompraModal
          numeroControl={anularTarget.numero}
          proveedorNombre={anularTarget.proveedor}
          onClose={() => setAnularTarget(null)}
          onAnulada={() => {
            setAnularTarget(null);
            void recargar();
          }}
        />
      )}

      {ncTarget && (
        <NotaCreditoCompraModal
          proveedorId={ncTarget.proveedor_id}
          proveedorNombre={ncTarget.proveedor_nombre}
          numeroControl={ncTarget.numero_control}
          total={ncTarget.total}
          moneda={ncTarget.moneda}
          onClose={() => setNcTarget(null)}
          onExito={() => {
            setNcTarget(null);
            void recargar();
          }}
        />
      )}

      {historial && <HistorialPreciosModal onClose={() => setHistorial(false)} />}

    </>
  );
}


// ── VISTA CONSIGNATARIA ────────────────────────────────────────────────────────
interface CompraConsigRow {
  id: string;
  fecha: string | null;
  numero_control: string | null;
  proveedor_nombre: string | null;
  proveedor_ruc: string | null;
  concepto: string | null;
  cantidad: number | null;
  unidad_medida: string | null;
  monto_total: number;
  moneda: string;
  estado: string;
  iva_tipo: string | null;
  monto_iva: number | null;
  consignacion_id: string | null;
  consignacion_numero: string | null;
}

/**
 * Detalle de una compra: cabecera, productos y las acciones (Nota de crédito,
 * Pagar, Anular), que antes ocupaban la última columna de cada fila.
 */
function DetalleCompraModal({
  g, nc, isAdmin, onClose, onNotaCredito, onPagar, onAnular, onFlujo,
}: {
  g: GrupoCompra;
  nc: number;
  isAdmin: boolean;
  onClose: () => void;
  onNotaCredito: () => void;
  onPagar: () => void;
  onAnular: () => void;
  /** Aprobar / En tránsito / Recibido. Devuelve el error para mostrar, o null. */
  onFlujo: (accion: "aprobar" | "en_transito" | "recibido") => Promise<string | null>;
}) {
  const [flujoOcupado, setFlujoOcupado] = useState(false);
  const [flujoError, setFlujoError] = useState<string | null>(null);
  async function paso(accion: "aprobar" | "en_transito" | "recibido") {
    setFlujoOcupado(true);
    setFlujoError(null);
    try {
      const err = await onFlujo(accion);
      if (err) setFlujoError(err);
    } catch {
      setFlujoError("No se pudo conectar. Probá de nuevo.");
    } finally {
      setFlujoOcupado(false);
    }
  }
  const { etapa, aprob } = etapaCompra(g);
  const conFlujo = etapa !== "activa" && etapa !== "anulada";
  const puedeAprobar = isAdmin && conFlujo && aprob < 2 && !g.yo_aprobe;
  const puedeTransito = isAdmin && conFlujo && aprob >= 2 && etapa === "aprobada";
  const puedeRecibir = isAdmin && conFlujo && aprob >= 2 && (etapa === "aprobada" || etapa === "en_transito");

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  const usd = montoEnDolares(g);
  const enDolares = g.moneda === "USD";
  const timbrado = g.items[0]?.nro_timbrado || "";
  const dato = (label: string, valor: React.ReactNode) => (
    <div>
      <p className="text-[11px] uppercase tracking-wide text-slate-400">{label}</p>
      <p className="text-sm text-slate-800">{valor}</p>
    </div>
  );

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4" onClick={onClose}>
      <div
        className="flex max-h-[90vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl bg-white shadow-xl"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
      >
        <div className="flex items-start justify-between gap-4 border-b border-slate-100 px-6 py-4">
          <div>
            <p className="font-mono text-xs text-slate-500">{g.numero_control}</p>
            <p className="text-lg font-semibold text-slate-900">{g.proveedor_nombre || "—"}</p>
          </div>
          <div className="flex items-center gap-2">
            <EstadoCompra g={g} />
            {g.pagada && !g.anulada && (
              <span className="rounded-full bg-emerald-50 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-700">Pagada</span>
            )}
            <button type="button" onClick={onClose} className="rounded-lg px-2 py-1 text-sm text-slate-500 hover:bg-slate-100">
              Cerrar
            </button>
          </div>
        </div>

        <div className="space-y-5 overflow-y-auto px-6 py-5">
          <div className="grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-4">
            {dato("N° factura", g.numero_factura || "—")}
            {dato("Timbrado", timbrado || "—")}
            {dato("Fecha factura", formatFechaDate(g.fecha_factura))}
            {dato("Cargada", formatFecha(g.fecha))}
            {dato("Moneda", enDolares ? "Dólares" : "Guaraníes")}
            {dato("Tipo de cambio", enDolares ? (Number(g.tipo_cambio) || 1).toLocaleString("es-PY") : "—")}
            {dato("Pago", g.tipo_pago === "contado" ? "Contado" : g.tipo_pago === "credito" ? `Crédito ${g.plazo_dias ?? ""} días` : "—")}
            {dato("Método", g.metodo_pago && metodoPagoBadge[g.metodo_pago] ? metodoPagoBadge[g.metodo_pago].label : "—")}
          </div>

          {conFlujo && (
            <div className="rounded-xl border border-slate-200 bg-slate-50/60 p-4">
              <p className="mb-3 text-[11px] font-semibold uppercase tracking-wide text-slate-500">Aprobación y recepción</p>
              <ol className="grid grid-cols-2 gap-3 text-xs sm:grid-cols-4">
                {[
                  { t: "Aprobación 1", v: g.aprobada_1_nombre },
                  { t: "Aprobación 2", v: g.aprobada_2_nombre },
                  { t: "En tránsito", v: g.en_transito_nombre },
                  { t: "Recibido", v: g.recibida_nombre },
                ].map((p) => (
                  <li key={p.t} className={`rounded-lg border px-3 py-2 ${p.v ? "border-emerald-200 bg-emerald-50" : "border-slate-200 bg-white"}`}>
                    <p className={`font-semibold ${p.v ? "text-emerald-800" : "text-slate-500"}`}>{p.v ? "✓ " : ""}{p.t}</p>
                    <p className="mt-0.5 truncate text-slate-500">{p.v || "Falta"}</p>
                  </li>
                ))}
              </ol>
              {etapa !== "recibida" && (
                <p className="mt-3 text-xs text-slate-500">
                  {aprob < 2
                    ? "Necesita la aprobación de dos administradores. La mercadería entra al stock recién al marcar «Recibido»."
                    : "Aprobada. La mercadería entra al stock al marcar «Recibido»."}
                </p>
              )}
              {flujoError && (
                <p className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800">{flujoError}</p>
              )}
              {(puedeAprobar || puedeTransito || puedeRecibir) && (
                <div className="mt-3 flex flex-wrap gap-2">
                  {puedeAprobar && (
                    <button type="button" disabled={flujoOcupado} onClick={() => void paso("aprobar")}
                      className="rounded-lg bg-amber-600 px-4 py-2 text-sm font-semibold text-white hover:bg-amber-700 disabled:opacity-50">
                      Aprobar ({aprob + 1}/2)
                    </button>
                  )}
                  {puedeTransito && (
                    <button type="button" disabled={flujoOcupado} onClick={() => void paso("en_transito")}
                      className="rounded-lg border border-violet-200 bg-white px-4 py-2 text-sm font-medium text-violet-700 hover:bg-violet-50 disabled:opacity-50">
                      En tránsito
                    </button>
                  )}
                  {puedeRecibir && (
                    <button type="button" disabled={flujoOcupado} onClick={() => void paso("recibido")}
                      className="rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-700 disabled:opacity-50">
                      Recibido
                    </button>
                  )}
                </div>
              )}
              {isAdmin && g.yo_aprobe && aprob < 2 && (
                <p className="mt-2 text-xs text-amber-800">Ya la aprobaste. Falta otro administrador.</p>
              )}
            </div>
          )}

          <div className="overflow-x-auto rounded-xl border border-slate-100">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-slate-100 bg-slate-50 text-left text-xs text-slate-500">
                  <th className="px-3 py-2 font-medium">Producto</th>
                  <th className="px-3 py-2 text-right font-medium">Cant.</th>
                  <th className="px-3 py-2 text-right font-medium">Costo unit.</th>
                  <th className="px-3 py-2 text-right font-medium">IVA</th>
                  <th className="px-3 py-2 text-right font-medium">Total</th>
                </tr>
              </thead>
              <tbody>
                {g.items.map((it) => (
                  <tr key={it.id} className="border-b border-slate-50 last:border-0">
                    <td className="px-3 py-2 text-slate-800">{it.producto_nombre}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{it.cantidad}</td>
                    <td className="px-3 py-2 text-right tabular-nums">
                      {enDolares ? (
                        <>
                          {formatUsd(Number(it.costo_unitario_original) || 0)}
                          <span className="block text-[11px] text-slate-400">{formatGs(Number(it.costo_unitario) || 0)}</span>
                        </>
                      ) : formatGs(Number(it.costo_unitario) || 0)}
                    </td>
                    <td className="px-3 py-2 text-right text-xs text-slate-500">
                      {it.iva_tipo === "exenta" ? "Exenta" : `${it.iva_tipo}%`}
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums font-medium">{formatGs(Number(it.total) || 0)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="flex flex-col items-end gap-0.5 text-sm">
            {usd != null ? (
              <>
                <span className="text-slate-500">Total en dólares: <strong className="text-base text-slate-900">{formatUsd(usd)}</strong></span>
                <span className="text-xs text-slate-500">Equivalente en guaraníes: <strong className="text-slate-700">{formatGs(g.total)}</strong></span>
              </>
            ) : (
              <span className="text-slate-500">Total: <strong className="text-base text-slate-900">{formatGs(g.total)}</strong></span>
            )}
            {nc > 0 && (
              <>
                <span className="text-violet-600">Nota de crédito −{formatGs(nc)}</span>
                <span className="text-slate-800">Saldo {formatGs(Math.max(0, g.total - nc))}</span>
              </>
            )}
          </div>

          {g.comprobante && (
            <a
              href={`/api/compras/comprobante?numero_control=${encodeURIComponent(g.numero_control)}`}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-sm font-medium text-[#4FAEB2] hover:text-[#3F8E91] hover:underline"
            >
              <Paperclip className="h-4 w-4" /> Ver comprobante
            </a>
          )}
        </div>

        {isAdmin && !g.anulada && (
          <div className="flex flex-wrap justify-end gap-2 border-t border-slate-100 px-6 py-4">
            {g.tipo_pago === "credito" && (
              <button
                type="button"
                onClick={onNotaCredito}
                className="inline-flex items-center justify-center rounded-lg border border-violet-200 bg-white px-4 py-2 text-sm font-medium text-violet-700 hover:bg-violet-50"
                title="Cargar una nota de crédito recibida del proveedor e imputarla a esta compra"
              >
                Nota de crédito
              </button>
            )}
            {!g.pagada && (
              <button
                type="button"
                onClick={onPagar}
                className="inline-flex items-center justify-center rounded-lg border border-emerald-200 bg-white px-4 py-2 text-sm font-medium text-emerald-700 hover:bg-emerald-50"
                title="Registrar el pago y descontarlo del turno de caja abierto"
              >
                Pagar
              </button>
            )}
            <button
              type="button"
              onClick={onAnular}
              className="inline-flex items-center justify-center rounded-lg border border-rose-200 bg-white px-4 py-2 text-sm font-medium text-rose-700 hover:bg-rose-50"
              title="Anular esta compra (reintegra stock en reverso)"
            >
              Anular
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

function formatFechaSolo(iso: string | null) {
  if (!iso) return "—";
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  if (m) return `${m[3]}/${m[2]}/${m[1]}`;
  return iso;
}

type GrupoConsig = {
  numero_control: string;
  consignacion_id: string | null;
  consignacion_numero: string | null;
  proveedor_nombre: string | null;
  fecha: string | null;
  moneda: string;
  estado: string;
  lineas: CompraConsigRow[];
  monto_total: number;
  monto_iva: number;
};

function agruparConsig(rows: CompraConsigRow[]): GrupoConsig[] {
  const map = new Map<string, GrupoConsig>();
  for (const r of rows) {
    const key = r.numero_control ?? r.id;
    let g = map.get(key);
    if (!g) {
      g = {
        numero_control: r.numero_control ?? "—",
        consignacion_id: r.consignacion_id,
        consignacion_numero: r.consignacion_numero,
        proveedor_nombre: r.proveedor_nombre,
        fecha: r.fecha,
        moneda: r.moneda,
        estado: r.estado,
        lineas: [],
        monto_total: 0,
        monto_iva: 0,
      };
      map.set(key, g);
    }
    g.lineas.push(r);
    g.monto_total += Number(r.monto_total) || 0;
    g.monto_iva += Number(r.monto_iva) || 0;
    if (r.estado === "anulada") g.estado = "anulada";
  }
  return [...map.values()];
}

function VistaConsignataria() {
  const [rows, setRows] = useState<CompraConsigRow[]>([]);
  const [cargando, setCargando] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busqueda, setBusqueda] = useState("");
  const [desde, setDesde] = useState("");
  const [hasta, setHasta] = useState("");
  const [expandidos, setExpandidos] = useState<Set<string>>(new Set());
  const [accionBusy, setAccionBusy] = useState<string | null>(null);

  function toggleExpand(numero: string) {
    setExpandidos((prev) => {
      const next = new Set(prev);
      if (next.has(numero)) next.delete(numero);
      else next.add(numero);
      return next;
    });
  }

  async function anularCompra(numero: string) {
    if (!window.confirm(`¿Anular la compra ${numero}? Quedará marcada como anulada.`)) return;
    setAccionBusy(numero);
    try {
      const res = await apiFetch("/api/consignaciones/compras", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ numero_control: numero, estado: "anulada" }),
      });
      const j = await res.json();
      if (!res.ok || !j?.success) throw new Error(j?.error ?? `Error ${res.status}`);
      await cargar();
    } catch (e) {
      window.alert(e instanceof Error ? e.message : "No se pudo anular.");
    } finally {
      setAccionBusy(null);
    }
  }

  async function eliminarCompra(numero: string) {
    if (!window.confirm(`¿Eliminar definitivamente la compra ${numero}? Esta acción no se puede deshacer.`)) return;
    setAccionBusy(numero);
    try {
      const res = await apiFetch(`/api/consignaciones/compras?numero_control=${encodeURIComponent(numero)}`, {
        method: "DELETE",
      });
      const j = await res.json();
      if (!res.ok || !j?.success) throw new Error(j?.error ?? `Error ${res.status}`);
      await cargar();
    } catch (e) {
      window.alert(e instanceof Error ? e.message : "No se pudo eliminar.");
    } finally {
      setAccionBusy(null);
    }
  }

  const qs = useMemo(() => {
    const p = new URLSearchParams();
    if (desde) p.set("desde", desde);
    if (hasta) p.set("hasta", hasta);
    return p.toString();
  }, [desde, hasta]);

  async function cargar() {
    setCargando(true);
    setError(null);
    try {
      const res = await apiFetch(`/api/consignaciones/compras-agregadas?${qs}`);
      const j = await res.json();
      if (!res.ok || !j?.success) throw new Error(j?.error ?? `Error ${res.status}`);
      setRows((j.data?.compras ?? []) as CompraConsigRow[]);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Error de red");
      setRows([]);
    } finally {
      setCargando(false);
    }
  }

  useEffect(() => {
    void cargar();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [qs]);

  const filtrados = useMemo(() => {
    const t = busqueda.toLowerCase().trim();
    if (!t) return rows;
    return rows.filter(
      (r) =>
        (r.proveedor_nombre ?? "").toLowerCase().includes(t) ||
        (r.concepto ?? "").toLowerCase().includes(t) ||
        (r.numero_control ?? "").toLowerCase().includes(t)
    );
  }, [rows, busqueda]);

  const grupos = useMemo(() => agruparConsig(filtrados), [filtrados]);

  return (
    <>
      <div className="rounded-xl border border-slate-200 bg-white p-4 ring-1 ring-[#4FAEB2]/15 sm:p-5 lg:p-6">
        <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-xl font-semibold">Compras de consignación</h2>
          <Link
            href="/compras/nueva-consig"
            className="rounded-lg bg-[#4FAEB2] px-3 py-1.5 text-xs font-semibold text-white shadow-sm shadow-[#4FAEB2]/25 transition-colors hover:bg-[#3F8E91]"
          >
            + Nueva compra consig.
          </Link>
        </div>

        <div className="mb-5 flex flex-wrap items-center gap-3 border-b border-gray-100 pb-5">
          <input
            type="text"
            placeholder="Buscar por proveedor, concepto o N° control..."
            value={busqueda}
            onChange={(e) => setBusqueda(e.target.value)}
            className={`${inputFilterClass} min-w-0 flex-1 sm:min-w-72`}
          />
          <label className="text-xs font-semibold text-slate-500">
            Desde
            <input
              type="date"
              value={desde}
              onChange={(e) => setDesde(e.target.value)}
              className="ml-2 rounded-lg border border-slate-200 px-2 py-1.5 text-sm"
            />
          </label>
          <label className="text-xs font-semibold text-slate-500">
            Hasta
            <input
              type="date"
              value={hasta}
              onChange={(e) => setHasta(e.target.value)}
              className="ml-2 rounded-lg border border-slate-200 px-2 py-1.5 text-sm"
            />
          </label>
          {(busqueda || desde || hasta) && (
            <button
              onClick={() => { setBusqueda(""); setDesde(""); setHasta(""); }}
              className="px-2 text-sm text-gray-400 transition-colors hover:text-gray-600"
            >
              Limpiar filtros
            </button>
          )}
          <span className="ml-auto text-sm text-gray-400">
            {grupos.length} {grupos.length === 1 ? "compra" : "compras"}
          </span>
        </div>

        {error && (
          <div className="mb-4 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">
            {error}
          </div>
        )}

        <EdgeScrollArea>
          <table className="w-full min-w-[900px] lg:min-w-0 text-left text-sm">
            <thead>
              <tr className="border-b text-gray-500">
                <th className="py-3 pr-4 font-medium w-6"></th>
                <th className="py-3 pr-4 font-medium">Fecha</th>
                <th className="py-3 pr-4 font-medium">N° Consig.</th>
                <th className="py-3 pr-4 font-medium">Proveedor</th>
                <th className="py-3 pr-4 font-medium">Concepto</th>
                <th className="py-3 pr-4 font-medium text-right">Monto</th>
                <th className="py-3 pr-4 font-medium text-center">IVA</th>
                <th className="py-3 pr-4 font-medium">Estado</th>
                <th className="py-3 font-medium text-right">Acciones</th>
              </tr>
            </thead>
            <tbody>
              {cargando ? (
                <tr><td colSpan={9} className="py-12 text-center text-gray-400">Cargando…</td></tr>
              ) : grupos.length === 0 ? (
                <tr>
                  <td colSpan={9} className="py-12 text-center text-gray-400">
                    {rows.length === 0 ? "No hay compras de consignación" : "Ninguna compra coincide con los filtros"}
                  </td>
                </tr>
              ) : (
                grupos.map((g) => {
                  const abierto = expandidos.has(g.numero_control);
                  const anulada = g.estado === "anulada";
                  const resumen =
                    g.lineas.length === 1
                      ? (g.lineas[0].concepto ?? "—")
                      : `${g.lineas[0].concepto ?? "—"} + ${g.lineas.length - 1} más`;
                  /* Los importes de una compra se guardan en guaraníes aunque
                     se haya pactado en dólares: comprobado sobre 500 líneas
                     marcadas USD, en las 500 el total es el precio en
                     guaraníes por la cantidad. Ponerle "USD" adelante mostraba
                     el número 7.000 veces más grande de lo que es. */
                  const fmtMonto = (n: number) => formatearMoneda(n, "PYG");
                  return (
                    <FragmentRow key={g.numero_control}>
                      <tr
                        className={`border-b border-slate-100 hover:bg-[#4FAEB2]/[0.04] cursor-pointer ${anulada ? "opacity-60" : ""}`}
                        onClick={() => toggleExpand(g.numero_control)}
                      >
                        <td className="py-3 pr-2 text-center text-slate-400">{abierto ? "▾" : "▸"}</td>
                        <td className="py-3 pr-4 text-xs tabular-nums text-slate-600">{formatFechaSolo(g.fecha)}</td>
                        <td className="py-3 pr-4 font-mono text-xs">
                          <Link
                            href={`/compras/nueva-consig?numero=${encodeURIComponent(g.numero_control)}`}
                            className="text-[#3F8E91] hover:text-[#2F6F72] hover:underline"
                            onClick={(e) => e.stopPropagation()}
                            title="Abrir / editar esta compra"
                          >
                            {g.numero_control}
                          </Link>
                        </td>
                        <td className="py-3 pr-4 font-medium text-slate-800">{g.proveedor_nombre || "—"}</td>
                        <td className="py-3 pr-4 text-slate-600">{resumen}</td>
                        <td className="py-3 pr-4 text-right tabular-nums font-semibold text-slate-800">{fmtMonto(g.monto_total)}</td>
                        <td className="py-3 pr-4 text-center text-xs text-slate-600">
                          {g.monto_iva > 0 ? fmtMonto(g.monto_iva) : "Ex."}
                        </td>
                        <td className="py-3 pr-4">
                          <span className={`inline-block rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                            g.estado === "pagada" ? "bg-emerald-50 text-emerald-700"
                              : anulada ? "bg-rose-50 text-rose-700"
                              : "bg-amber-50 text-amber-700"
                          }`}>
                            {g.estado}
                          </span>
                        </td>
                        <td className="py-3 text-right whitespace-nowrap">
                          <Link
                            href={`/compras/nueva-consig?numero=${encodeURIComponent(g.numero_control)}`}
                            onClick={(e) => e.stopPropagation()}
                            className="mr-3 text-xs font-medium text-teal-700 hover:text-teal-900"
                            title="Abrir / editar esta compra"
                          >
                            Editar
                          </Link>
                          {!anulada && (
                            <button
                              onClick={(e) => { e.stopPropagation(); void anularCompra(g.numero_control); }}
                              disabled={accionBusy === g.numero_control}
                              className="mr-3 text-xs font-medium text-amber-600 hover:text-amber-800 disabled:opacity-50"
                              title="Anular esta compra"
                            >
                              Anular
                            </button>
                          )}
                          <button
                            onClick={(e) => { e.stopPropagation(); void eliminarCompra(g.numero_control); }}
                            disabled={accionBusy === g.numero_control}
                            className="text-xs font-medium text-rose-600 hover:text-rose-800 disabled:opacity-50"
                            title="Eliminar esta compra"
                          >
                            Eliminar
                          </button>
                        </td>
                      </tr>
                      {abierto &&
                        g.lineas.map((l) => (
                          <tr key={l.id} className="bg-slate-50/60 text-xs">
                            <td></td>
                            <td colSpan={3} className="py-2 pr-4 text-slate-500">
                              {l.unidad_medida ? `${l.cantidad ?? 1} ${l.unidad_medida}` : `${l.cantidad ?? 1}`}
                            </td>
                            <td className="py-2 pr-4 text-slate-700">{l.concepto ?? "—"}</td>
                            <td className="py-2 pr-4 text-right tabular-nums text-slate-700">{fmtMonto(Number(l.monto_total))}</td>
                            <td className="py-2 pr-4 text-center text-slate-500">
                              {l.iva_tipo === "5" ? "5%" : l.iva_tipo === "10" ? "10%" : "Ex."}
                            </td>
                            <td colSpan={2}></td>
                          </tr>
                        ))}
                    </FragmentRow>
                  );
                })
              )}
            </tbody>
          </table>
        </EdgeScrollArea>
      </div>
    </>
  );
}


// ── Page ──────────────────────────────────────────────────────────────────────
export default function ComprasPage() {
  // Roldán e Hijos: sólo "Nutrición" (operación normal). Vista Consignataria oculta.
  const [modo, setModo] = useModoPersistido("compras.modo");
  return (
    <div className="space-y-8">
      <Header modo={modo} setModo={setModo} />
      <VistaNutricion />
    </div>
  );
}

function FragmentRow({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
