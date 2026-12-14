"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { fetchWithSupabaseSession } from "@/lib/api/fetch-with-supabase-session";
import { getClientes } from "@/lib/clientes/storage";
import { useRolErp } from "@/lib/auth/use-rol-erp";

type FacturaRow = {
  id: string;
  numero_factura: string | null;
  cliente_id: string | null;
  fecha: string | null;
  monto: number;
  estado: string | null;
  moneda: string | null;
};

type FacturaItem = {
  id: string;
  descripcion: string;
  cantidad: number;
  precio_unitario: number;
  subtotal: number;
  monto_iva: number;
  total_linea: number;
  tipo_iva: "EXENTA" | "5%" | "10%";
  cantidad_acreditada: number;
};

type NcPrevia = { id: string; numero: number | null; monto: number; estado_erp: string; created_at: string };

const inputClass =
  "w-full border border-slate-200 rounded-lg px-3 py-2 outline-none focus:ring-2 focus:ring-[#4FAEB2] text-sm bg-white";
const labelClass = "block text-xs font-medium text-slate-500 mb-1";

function fmt(n: number): string {
  return Math.round(n).toLocaleString("es-PY");
}

function redondear(n: number): number {
  return Math.round(n * 100) / 100;
}

export default function NuevaNotaCreditoClient() {
  const router = useRouter();
  const { rol, facultades, loaded } = useRolErp();
  const esAdmin = ["administrador", "admin", "super_admin"].includes(String(rol ?? "").trim().toLowerCase());
  const puede = esAdmin || facultades.includes("gestionar_notas_credito");

  const [facturas, setFacturas] = useState<FacturaRow[]>([]);
  const [clientes, setClientes] = useState<Record<string, string>>({});
  const [busqueda, setBusqueda] = useState("");
  const [factura, setFactura] = useState<FacturaRow | null>(null);
  const [items, setItems] = useState<FacturaItem[]>([]);
  const [ncsPrevias, setNcsPrevias] = useState<NcPrevia[]>([]);
  const [puedeCrear, setPuedeCrear] = useState(true);
  const [motivoBloqueo, setMotivoBloqueo] = useState<string | null>(null);
  const [cantidades, setCantidades] = useState<Record<string, string>>({});
  const [motivo, setMotivo] = useState("");
  const [cargando, setCargando] = useState(false);
  const [enviando, setEnviando] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    void (async () => {
      try {
        const res = await fetchWithSupabaseSession("/api/facturas", { cache: "no-store" });
        const j = (await res.json()) as { success?: boolean; data?: Record<string, unknown>[]; error?: string };
        if (!res.ok || !j.success) {
          setErr(j.error ?? "No se pudieron cargar las facturas.");
          return;
        }
        setFacturas(
          (j.data ?? []).map((r) => ({
            id: String(r.id),
            numero_factura: r.numero_factura == null ? null : String(r.numero_factura),
            cliente_id: r.cliente_id == null ? null : String(r.cliente_id),
            fecha: r.fecha == null ? null : String(r.fecha).slice(0, 10),
            monto: Number(r.monto) || 0,
            estado: r.estado == null ? null : String(r.estado),
            moneda: r.moneda == null ? null : String(r.moneda),
          }))
        );
      } catch {
        setErr("Error de red al cargar las facturas.");
      }
    })();
    getClientes()
      .then((cs) => {
        const m: Record<string, string> = {};
        for (const c of cs) m[c.id] = ((c.empresa ?? c.nombre_contacto) || "—").toString();
        setClientes(m);
      })
      .catch(() => setClientes({}));
  }, []);

  const resultados = useMemo(() => {
    const q = busqueda.trim().toLowerCase();
    if (!q) return [];
    return facturas
      .filter((f) => f.estado !== "Anulado")
      .filter((f) => {
        const nombre = (f.cliente_id ? clientes[f.cliente_id] ?? "" : "").toLowerCase();
        return (f.numero_factura ?? "").toLowerCase().includes(q) || nombre.includes(q);
      })
      .slice(0, 15);
  }, [busqueda, facturas, clientes]);

  async function elegirFactura(f: FacturaRow) {
    setFactura(f);
    setErr(null);
    setCargando(true);
    setCantidades({});
    try {
      const res = await fetchWithSupabaseSession(`/api/facturas/${f.id}/notas-credito`, { cache: "no-store" });
      const j = (await res.json()) as {
        success?: boolean;
        error?: string;
        data?: {
          items: NcPrevia[];
          puede_crear: boolean;
          motivo_bloqueo_creacion: string | null;
          factura_items: FacturaItem[];
        };
      };
      if (!res.ok || !j.success || !j.data) {
        setErr(j.error ?? "No se pudo cargar la factura.");
        setItems([]);
        return;
      }
      setItems(j.data.factura_items);
      setNcsPrevias(j.data.items);
      setPuedeCrear(j.data.puede_crear);
      setMotivoBloqueo(j.data.motivo_bloqueo_creacion);
    } catch {
      setErr("Error de red.");
    } finally {
      setCargando(false);
    }
  }

  function disponible(it: FacturaItem): number {
    return Math.max(0, redondear(it.cantidad - it.cantidad_acreditada));
  }

  function setCantidad(it: FacturaItem, raw: string) {
    setCantidades((c) => ({ ...c, [it.id]: raw }));
  }

  function lineaElegida(it: FacturaItem): number {
    const n = Number(String(cantidades[it.id] ?? "").replace(",", "."));
    return Number.isFinite(n) && n > 0 ? n : 0;
  }

  const lineasInvalidas = items.some((it) => lineaElegida(it) > disponible(it) + 0.0001);
  const totalNc = redondear(
    items.reduce((s, it) => {
      const c = lineaElegida(it);
      return s + (it.cantidad > 0 ? (it.total_linea * c) / it.cantidad : 0);
    }, 0)
  );
  const hayElegidas = items.some((it) => lineaElegida(it) > 0);

  function seleccionarTodo() {
    const m: Record<string, string> = {};
    for (const it of items) if (disponible(it) > 0) m[it.id] = String(disponible(it));
    setCantidades(m);
  }

  async function emitir() {
    if (!factura) return;
    setErr(null);
    if (motivo.trim().length < 5) {
      setErr("Escribí el motivo de la nota de crédito (mínimo 5 caracteres).");
      return;
    }
    const lineas = items
      .filter((it) => lineaElegida(it) > 0)
      .map((it) => {
        const c = lineaElegida(it);
        const total = redondear((it.total_linea * c) / it.cantidad);
        return {
          factura_item_id: it.id,
          producto_nombre: it.descripcion,
          cantidad: c,
          precio_unitario: it.precio_unitario,
          tipo_iva: it.tipo_iva,
          total_linea: total,
          modo: "unidades" as const,
        };
      });
    setEnviando(true);
    try {
      const res = await fetchWithSupabaseSession(`/api/facturas/${factura.id}/notas-credito`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ motivo: motivo.trim(), tipo_nc: "parcial", items: lineas }),
      });
      const j = (await res.json()) as { success?: boolean; error?: string; data?: { nota_credito_id?: string } };
      if (!res.ok || !j.success || !j.data?.nota_credito_id) {
        setErr(j.error ?? `Error ${res.status}`);
        return;
      }
      router.push(`/notas-credito/${j.data.nota_credito_id}`);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Error de red");
    } finally {
      setEnviando(false);
    }
  }

  if (loaded && !puede) {
    return (
      <div className="max-w-3xl mx-auto px-4 py-8">
        <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          Tu perfil no tiene la casilla «Gestionar notas de crédito». Pedile al administrador que la habilite en
          Configuración → Perfiles.
        </div>
      </div>
    );
  }

  return (
    <div className="max-w-5xl mx-auto px-4 py-8 space-y-6">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-slate-900">Nueva nota de crédito</h1>
          <p className="text-sm text-slate-500 mt-1">
            Elegí una factura emitida, seleccioná los productos y cantidades a acreditar y emití la nota de crédito
            vinculada. No modifica el stock: la devolución de mercadería se registra aparte.
          </p>
        </div>
        <Link href="/notas-credito" className="text-sm text-[#4FAEB2] font-semibold hover:underline whitespace-nowrap">
          Ver todas las notas de crédito
        </Link>
      </div>

      {err && <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-900">{err}</div>}

      <div className="rounded-xl border border-slate-200 bg-white p-4 space-y-3">
        <div>
          <label className={labelClass}>Factura</label>
          <input
            className={inputClass}
            placeholder="Buscar factura por número o cliente"
            value={busqueda}
            onChange={(e) => setBusqueda(e.target.value)}
          />
        </div>
        {resultados.length > 0 && (
          <ul className="divide-y divide-slate-100 border border-slate-100 rounded-lg">
            {resultados.map((f) => (
              <li key={f.id}>
                <button
                  type="button"
                  className="w-full text-left px-3 py-2 text-sm hover:bg-slate-50 flex justify-between gap-3"
                  onClick={() => {
                    setBusqueda("");
                    void elegirFactura(f);
                  }}
                >
                  <span className="font-mono">{f.numero_factura ?? f.id.slice(0, 8)}</span>
                  <span className="text-slate-600 truncate">{f.cliente_id ? clientes[f.cliente_id] ?? "—" : "—"}</span>
                  <span className="text-slate-500 whitespace-nowrap">
                    {f.fecha ?? ""} · {f.moneda === "USD" ? "USD" : "Gs."} {fmt(f.monto)}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      {factura && (
        <div className="rounded-xl border border-slate-200 bg-white p-4 space-y-4">
          <div className="text-sm text-slate-800">
            Nota de crédito correspondiente a la factura N.º{" "}
            <span className="font-mono font-semibold">{factura.numero_factura ?? factura.id}</span>
            {factura.cliente_id ? <span className="text-slate-500"> — {clientes[factura.cliente_id] ?? ""}</span> : null}
          </div>

          {ncsPrevias.length > 0 && (
            <div className="text-xs text-slate-600">
              Notas de crédito anteriores de esta factura:{" "}
              {ncsPrevias.map((n, i) => (
                <span key={n.id}>
                  {i > 0 ? ", " : ""}
                  <Link href={`/notas-credito/${n.id}`} className="text-[#4FAEB2] hover:underline">
                    {n.numero != null ? `NC ${n.numero}` : "NC"} (Gs. {fmt(n.monto)} · {n.estado_erp})
                  </Link>
                </span>
              ))}
            </div>
          )}

          {!puedeCrear && motivoBloqueo && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
              {motivoBloqueo}
            </div>
          )}

          {cargando ? (
            <div className="text-sm text-slate-400">Cargando artículos…</div>
          ) : items.length === 0 ? (
            <div className="text-sm text-slate-500">Esta factura no tiene artículos desglosados.</div>
          ) : (
            <>
              <div className="overflow-x-auto">
                <table className="w-full text-sm text-left min-w-[760px]">
                  <thead className="bg-slate-50 border-b border-slate-200 text-xs text-slate-500">
                    <tr>
                      <th className="px-3 py-2">Artículo</th>
                      <th className="px-3 py-2 text-right">Facturado</th>
                      <th className="px-3 py-2 text-right">Ya acreditado</th>
                      <th className="px-3 py-2 text-right">Disponible</th>
                      <th className="px-3 py-2 text-right">Precio</th>
                      <th className="px-3 py-2">IVA</th>
                      <th className="px-3 py-2 text-right">Cantidad a acreditar</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {items.map((it) => {
                      const disp = disponible(it);
                      const excede = lineaElegida(it) > disp + 0.0001;
                      return (
                        <tr key={it.id}>
                          <td className="px-3 py-2">{it.descripcion}</td>
                          <td className="px-3 py-2 text-right tabular-nums">{it.cantidad}</td>
                          <td className="px-3 py-2 text-right tabular-nums">{it.cantidad_acreditada}</td>
                          <td className="px-3 py-2 text-right tabular-nums">{disp}</td>
                          <td className="px-3 py-2 text-right tabular-nums">{fmt(it.precio_unitario)}</td>
                          <td className="px-3 py-2">{it.tipo_iva}</td>
                          <td className="px-3 py-2 text-right">
                            <input
                              type="number"
                              min={0}
                              max={disp}
                              step="any"
                              disabled={disp <= 0}
                              aria-label={`Cantidad a acreditar de ${it.descripcion}`}
                              className={`w-28 border rounded-lg px-2 py-1 text-right text-sm ${
                                excede ? "border-red-400" : "border-slate-200"
                              }`}
                              value={cantidades[it.id] ?? ""}
                              onChange={(e) => setCantidad(it, e.target.value)}
                            />
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <div className="flex flex-wrap items-end gap-3 justify-between">
                <button
                  type="button"
                  onClick={seleccionarTodo}
                  className="px-3 py-2 rounded-lg border border-slate-200 text-sm text-slate-700 hover:bg-slate-50"
                >
                  Seleccionar todo lo disponible
                </button>
                <div className="text-sm text-slate-700">
                  Total a acreditar: <span className="font-semibold tabular-nums">Gs. {fmt(totalNc)}</span>
                </div>
              </div>
              {lineasInvalidas && (
                <div className="text-xs text-red-700">
                  Hay cantidades mayores a las disponibles para acreditar (facturado menos lo ya acreditado).
                </div>
              )}
              <div>
                <label className={labelClass}>Motivo</label>
                <input
                  className={inputClass}
                  placeholder="Motivo de la nota de crédito"
                  value={motivo}
                  onChange={(e) => setMotivo(e.target.value)}
                />
              </div>
              <button
                type="button"
                disabled={enviando || !puedeCrear || !hayElegidas || lineasInvalidas}
                onClick={() => void emitir()}
                className="px-4 py-2 rounded-lg bg-[#4FAEB2] text-white text-sm font-semibold hover:bg-sky-600 disabled:opacity-40"
              >
                {enviando ? "Emitiendo…" : "Emitir nota de crédito"}
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
