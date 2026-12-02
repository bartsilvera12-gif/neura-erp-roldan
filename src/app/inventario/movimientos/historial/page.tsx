"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { getProductos } from "@/lib/inventario/storage";
import type { Producto } from "@/lib/inventario/types";
import PageHeader from "@/components/ui/PageHeader";
import BarraFiltros, { CampoFiltro, campoClase } from "@/components/ui/BarraFiltros";
import Selector from "@/components/ui/Selector";
import AccionesTabla from "@/components/ui/AccionesTabla";

type Mov = {
  id: string;
  tipo: "ENTRADA" | "SALIDA" | "AJUSTE";
  cantidad: number;
  costo_unitario: number;
  origen: string;
  referencia: string | null;
  fecha: string;
  usuario_nombre: string | null;
  ubicacion_id: string | null;
  stock_antes: number | null;
  stock_despues: number | null;
  contraparte?: string | null;
  comprobante?: string | null;
  precio_unitario?: number | null;
  total_linea?: number | null;
};

const gs = (v: number | null | undefined) => (v == null ? "—" : `Gs. ${Math.round(v).toLocaleString("es-PY")}`);

type Ubicacion = { id: string; nombre: string };

const origenLabel: Record<string, string> = {
  compra: "Compra",
  venta: "Venta",
  ajuste_manual: "Ajuste manual",
  inventario_inicial: "Inventario inicial",
  anulacion_venta: "Anulación de venta",
  anulacion_compra: "Anulación de compra",
  produccion: "Producción",
  devolucion_venta: "Devolución de venta",
  devolucion_proveedor: "Devolución a proveedor",
  transferencia: "Transferencia entre depósitos",
  transferencia_salida: "Transferencia enviada",
  transferencia_entrada: "Transferencia recibida",
  edicion_venta: "Edición de venta",
  edicion_venta_reversa: "Edición de venta (reversa)",
};

const tipoBadge: Record<string, string> = {
  ENTRADA: "bg-green-100 text-green-700",
  SALIDA: "bg-red-100 text-red-700",
  AJUSTE: "bg-yellow-100 text-yellow-700",
};

function formatFecha(iso: string) {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${String(d.getFullYear()).slice(2)} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

type Clase = "" | "ventas" | "compras";

const ORIGENES_VENTA = ["venta", "anulacion_venta", "devolucion_venta", "edicion_venta", "edicion_venta_reversa"];
const ORIGENES_COMPRA = ["compra", "anulacion_compra", "devolucion_proveedor"];

const signada = (m: Mov) => (m.tipo === "SALIDA" ? -Math.abs(m.cantidad) : m.tipo === "ENTRADA" ? Math.abs(m.cantidad) : m.cantidad);

export default function HistorialProductoPage() {
  const [productos, setProductos] = useState<Producto[]>([]);
  const [ubicaciones, setUbicaciones] = useState<Ubicacion[]>([]);
  const [busqueda, setBusqueda] = useState("");
  const [producto, setProducto] = useState<Producto | null>(null);
  const [deposito, setDeposito] = useState("");
  const [desde, setDesde] = useState("");
  const [hasta, setHasta] = useState("");
  const [clase, setClase] = useState<Clase>("");
  const [movsTodos, setMovs] = useState<Mov[]>([]);
  const movs = useMemo(() => {
    if (clase === "ventas") return movsTodos.filter((m) => ORIGENES_VENTA.includes(m.origen));
    if (clase === "compras") return movsTodos.filter((m) => ORIGENES_COMPRA.includes(m.origen));
    return movsTodos;
  }, [movsTodos, clase]);
  const [cargando, setCargando] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    getProductos().then(setProductos);
    fetch("/api/inventario/ubicaciones", { credentials: "include", cache: "no-store" })
      .then((r) => r.json())
      .then((j) => setUbicaciones((j?.data?.ubicaciones ?? []) as Ubicacion[]))
      .catch(() => setUbicaciones([]));
  }, []);

  const sugerencias = useMemo(() => {
    const t = busqueda.trim().toLowerCase();
    if (!t || producto) return [];
    return productos
      .filter(
        (p) =>
          p.nombre.toLowerCase().includes(t) ||
          p.sku.toLowerCase().includes(t) ||
          (p.codigos_anteriores ?? []).some((c) => c.toLowerCase().includes(t))
      )
      .slice(0, 12);
  }, [busqueda, productos, producto]);

  useEffect(() => {
    if (!producto) {
      setMovs([]);
      return;
    }
    let cancelled = false;
    setCargando(true);
    setError("");
    const qs = new URLSearchParams({ producto_id: producto.id, completo: "1" });
    if (deposito) qs.set("ubicacion_id", deposito);
    if (desde) qs.set("desde", desde);
    if (hasta) qs.set("hasta", hasta);
    fetch(`/api/inventario/movimientos?${qs}`, { credentials: "include", cache: "no-store" })
      .then((r) => r.json())
      .then((j) => {
        if (cancelled) return;
        if (!j?.success) {
          setError("No se pudo cargar el historial.");
          setMovs([]);
        } else {
          setMovs(((j.data?.movimientos ?? []) as Mov[]).map((m) => ({
            ...m,
            cantidad: Number(m.cantidad),
            costo_unitario: Number(m.costo_unitario),
            precio_unitario: m.precio_unitario == null ? null : Number(m.precio_unitario),
            total_linea: m.total_linea == null ? null : Number(m.total_linea),
          })));
        }
      })
      .catch(() => !cancelled && setError("No se pudo cargar el historial."))
      .finally(() => !cancelled && setCargando(false));
    return () => {
      cancelled = true;
    };
  }, [producto, deposito, desde, hasta]);

  const nombreDeposito = (id: string | null) => ubicaciones.find((u) => u.id === id)?.nombre ?? "—";
  const totalEntradas = movs.filter((m) => signada(m) > 0).reduce((a, m) => a + signada(m), 0);
  const totalSalidas = movs.filter((m) => signada(m) < 0).reduce((a, m) => a + Math.abs(signada(m)), 0);

  return (
    <div className="space-y-4">
      <PageHeader
        eyebrow="Inventario"
        title="Historial de producto"
        description="Todos los movimientos de un artículo, con filtros por depósito y fechas. Solo consulta: no modifica el stock."
        actions={
          <Link
            href="/inventario/movimientos"
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm font-medium text-slate-600 hover:bg-slate-50"
          >
            Volver a movimientos
          </Link>
        }
      />

      <BarraFiltros
        hayFiltro={!!(producto || busqueda || deposito || desde || hasta || clase)}
        onLimpiar={() => {
          setClase("");
          setProducto(null);
          setBusqueda("");
          setDeposito("");
          setDesde("");
          setHasta("");
        }}
      >
        <CampoFiltro etiqueta="Artículo">
          <div className="relative">
            <input
              type="text"
              placeholder="Código o nombre del producto"
              value={busqueda}
              onChange={(e) => {
                setBusqueda(e.target.value);
                setProducto(null);
              }}
              className={`${campoClase} w-72`}
            />
            {sugerencias.length > 0 && (
              <ul className="absolute z-20 mt-1 max-h-64 w-96 overflow-auto rounded-lg border border-slate-200 bg-white shadow-lg">
                {sugerencias.map((p) => (
                  <li key={p.id}>
                    <button
                      type="button"
                      className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm hover:bg-slate-50"
                      onClick={() => {
                        setProducto(p);
                        setBusqueda(`${p.sku} - ${p.nombre}`);
                      }}
                    >
                      <span className="font-mono text-xs text-slate-400">{p.sku}</span>
                      <span className="text-slate-800">{p.nombre}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </CampoFiltro>
        <CampoFiltro etiqueta="Depósito">
          <Selector value={deposito} onChange={(e) => setDeposito(e.target.value)} className={`${campoClase} w-48`}>
            <option value="">Todos</option>
            {ubicaciones.map((u) => (
              <option key={u.id} value={u.id}>{u.nombre}</option>
            ))}
          </Selector>
        </CampoFiltro>
        <CampoFiltro etiqueta="Tipo de movimiento">
          <Selector value={clase} onChange={(e) => setClase(e.target.value as Clase)} className={`${campoClase} w-40`}>
            <option value="">General</option>
            <option value="ventas">Ventas</option>
            <option value="compras">Compras</option>
          </Selector>
        </CampoFiltro>
        <CampoFiltro etiqueta="Desde">
          <input type="date" value={desde} onChange={(e) => setDesde(e.target.value)} max={hasta || undefined} className={campoClase} />
        </CampoFiltro>
        <CampoFiltro etiqueta="Hasta">
          <input type="date" value={hasta} onChange={(e) => setHasta(e.target.value)} min={desde || undefined} className={campoClase} />
        </CampoFiltro>
      </BarraFiltros>

      {producto && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white px-4 py-3 text-sm">
          <div>
            <p className="font-semibold text-slate-800">{producto.nombre}</p>
            <p className="font-mono text-xs text-slate-400">{producto.sku}</p>
          </div>
          <div className="flex gap-6 text-slate-600">
            <span>Movimientos: <b>{movs.length}</b></span>
            <span>Entradas: <b className="text-green-600">{totalEntradas}</b></span>
            <span>Salidas: <b className="text-red-600">{totalSalidas}</b></span>
            <span>Stock actual: <b>{producto.stock_actual ?? 0}</b></span>
          </div>
          <AccionesTabla
            titulo={`Historial ${producto.sku}`}
            archivo={`historial-${producto.sku}`}
            columnas={["Fecha", "Tipo", "Cantidad", "Origen", "Referencia", "Cliente / Proveedor", "Factura / Comprobante", "Precio unitario", "Total", "Depósito", "Stock después", "Usuario"]}
            filas={movs.map((m) => [
              formatFecha(m.fecha),
              m.tipo,
              signada(m),
              origenLabel[m.origen] ?? m.origen,
              m.referencia ?? "",
              m.contraparte ?? "",
              m.comprobante ?? "",
              m.precio_unitario ?? "",
              m.total_linea ?? "",
              nombreDeposito(m.ubicacion_id),
              m.stock_despues ?? "",
              m.usuario_nombre ?? "",
            ])}
          />
        </div>
      )}

      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[1200px] text-left text-sm">
            <thead className="bg-slate-50 text-xs text-slate-500">
              <tr className="border-b border-slate-200">
                <th className="py-2 pl-4 pr-4 font-medium">Fecha</th>
                <th className="py-2 pr-4 font-medium">Tipo</th>
                <th className="py-2 pr-4 text-right font-medium">Cantidad</th>
                <th className="py-2 pr-4 font-medium">Origen</th>
                <th className="py-2 pr-4 font-medium">Referencia</th>
                <th className="py-2 pr-4 font-medium">Cliente / Proveedor</th>
                <th className="py-2 pr-4 font-medium">Factura</th>
                <th className="py-2 pr-4 text-right font-medium">Precio unit.</th>
                <th className="py-2 pr-4 text-right font-medium">Total</th>
                <th className="py-2 pr-4 font-medium">Depósito</th>
                <th className="py-2 pr-4 text-right font-medium">Stock después</th>
                <th className="py-2 pr-4 font-medium">Usuario</th>
              </tr>
            </thead>
            <tbody>
              {!producto ? (
                <tr><td colSpan={12} className="py-12 text-center text-gray-400">Buscá un artículo por código o nombre para ver su historial</td></tr>
              ) : cargando ? (
                <tr><td colSpan={12} className="py-12 text-center text-gray-400">Cargando…</td></tr>
              ) : error ? (
                <tr><td colSpan={12} className="py-12 text-center text-red-500">{error}</td></tr>
              ) : movs.length === 0 ? (
                <tr><td colSpan={12} className="py-12 text-center text-gray-400">Sin movimientos para los filtros elegidos</td></tr>
              ) : (
                movs.map((m) => {
                  const s = signada(m);
                  return (
                    <tr key={m.id} className="border-b border-slate-100 last:border-0 hover:bg-slate-50">
                      <td className="whitespace-nowrap py-2 pl-4 pr-4 text-xs tabular-nums text-slate-500">{formatFecha(m.fecha)}</td>
                      <td className="py-2 pr-4">
                        <span className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${tipoBadge[m.tipo]}`}>{m.tipo}</span>
                      </td>
                      <td className={`py-2 pr-4 text-right font-semibold tabular-nums ${s >= 0 ? "text-green-600" : "text-red-600"}`}>
                        {s > 0 ? "+" : ""}{s}
                      </td>
                      <td className="py-2 pr-4 text-xs text-slate-500">{origenLabel[m.origen] ?? m.origen}</td>
                      <td className="py-2 pr-4 font-mono text-[11px] text-slate-400">{m.referencia || "—"}</td>
                      <td className="py-2 pr-4 text-xs text-slate-700">{m.contraparte ?? "—"}</td>
                      <td className="whitespace-nowrap py-2 pr-4 font-mono text-[11px] text-slate-500">{m.comprobante ?? "—"}</td>
                      <td className="whitespace-nowrap py-2 pr-4 text-right text-xs tabular-nums text-slate-600">{gs(m.precio_unitario)}</td>
                      <td className="whitespace-nowrap py-2 pr-4 text-right text-xs font-semibold tabular-nums text-slate-700">{gs(m.total_linea)}</td>
                      <td className="py-2 pr-4 text-xs text-slate-500">{nombreDeposito(m.ubicacion_id)}</td>
                      <td className="py-2 pr-4 text-right tabular-nums text-slate-600">{m.stock_despues ?? "—"}</td>
                      <td className="py-2 pr-4 text-xs text-slate-500">{m.usuario_nombre ?? "—"}</td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
