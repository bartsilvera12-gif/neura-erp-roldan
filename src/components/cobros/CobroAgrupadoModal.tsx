"use client";

import { useEffect, useMemo, useState } from "react";
import { CheckCircle2, Loader2 } from "lucide-react";
import { fetchWithSupabaseSession } from "@/lib/api/fetch-with-supabase-session";
import { generarYAbrirRecibo } from "@/lib/recibos/client";
import Selector from "@/components/ui/Selector";

export type CuentaAgrupable = {
  id: string;
  numero_venta: string | null;
  fecha_vencimiento: string | null;
  saldo: number;
  moneda: string;
  cliente_nombre: string;
};

type Entidad = { id: string; nombre: string; tipo: string | null };

const METODOS = ["cheque", "efectivo", "transferencia", "tarjeta", "otro"] as const;
const METODO_LABEL: Record<string, string> = {
  cheque: "Cheque", efectivo: "Efectivo", transferencia: "Transferencia", tarjeta: "Tarjeta", otro: "Otro",
};

function fmt(n: number, moneda = "PYG") {
  return (moneda === "USD" ? "USD " : "Gs. ") + Math.round(Number(n) || 0).toLocaleString("es-PY");
}

/**
 * Cobro agrupado: un solo cheque (u otro medio) que cancela varias facturas
 * del mismo cliente, con pagos parciales por factura, vista previa para
 * compartir y un único recibo detallado.
 */
export function CobroAgrupadoModal({
  open, cuentas, onClose, onExito,
}: {
  open: boolean;
  cuentas: CuentaAgrupable[];
  onClose: () => void;
  onExito: () => void | Promise<void>;
}) {
  const [importes, setImportes] = useState<Record<string, string>>({});
  const [metodo, setMetodo] = useState<(typeof METODOS)[number]>("cheque");
  const [numero, setNumero] = useState("");
  const [entidadId, setEntidadId] = useState("");
  const [entidades, setEntidades] = useState<Entidad[]>([]);
  const [titular, setTitular] = useState("");
  const [fechaEmision, setFechaEmision] = useState("");
  const [vencCheque, setVencCheque] = useState("");
  const [vista, setVista] = useState(false);
  const [guardando, setGuardando] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState<{ cobroIds: string[]; total: number } | null>(null);
  const [copiado, setCopiado] = useState(false);

  useEffect(() => {
    if (!open) return;
    const ini: Record<string, string> = {};
    for (const c of cuentas) ini[c.id] = String(c.saldo);
    setImportes(ini);
    setMetodo("cheque"); setNumero(""); setEntidadId(""); setTitular(""); setFechaEmision(""); setVencCheque("");
    setVista(false); setError(null); setOk(null); setCopiado(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (!open) return;
    fetchWithSupabaseSession("/api/entidades-bancarias?todas=1", { cache: "no-store" })
      .then((r) => r.json())
      .then((j) => { if (j?.success && Array.isArray(j.data?.entidades)) setEntidades(j.data.entidades as Entidad[]); })
      .catch(() => {});
  }, [open]);

  const moneda = cuentas[0]?.moneda ?? "PYG";
  const cliente = cuentas[0]?.cliente_nombre ?? "";
  const lineas = useMemo(
    () => cuentas.map((c) => ({ c, importe: Number(importes[c.id]) || 0 })),
    [cuentas, importes]
  );
  const total = lineas.reduce((a, l) => a + l.importe, 0);
  const totalSaldos = cuentas.reduce((a, c) => a + c.saldo, 0);
  const pideBanco = metodo !== "efectivo" && metodo !== "otro";
  const entidadNombre = entidades.find((e) => e.id === entidadId)?.nombre ?? "";

  if (!open || cuentas.length === 0) return null;

  function validar(): string | null {
    for (const l of lineas) {
      if (!(l.importe > 0)) return `Ingresá el importe de la factura ${l.c.numero_venta ?? ""}.`;
      if (l.importe > l.c.saldo + 0.001) return `El importe de ${l.c.numero_venta ?? "la factura"} supera su saldo.`;
    }
    if (metodo === "cheque") {
      if (!entidadId) return "Elegí el banco del cheque.";
      if (!numero.trim()) return "Ingresá el número del cheque.";
      if (!titular.trim()) return "Ingresá el titular del cheque.";
      if (!fechaEmision) return "Ingresá la fecha de emisión del cheque.";
    }
    return null;
  }

  function textoResumen(): string {
    const l = [
      `Cobro a ${cliente}`,
      ...lineas.map((x) => `• ${x.c.numero_venta ?? "Factura"}: ${fmt(x.importe, moneda)} (saldo ${fmt(x.c.saldo, moneda)} → ${fmt(x.c.saldo - x.importe, moneda)})`),
      `Total: ${fmt(total, moneda)}`,
      `${METODO_LABEL[metodo]}${numero.trim() ? ` N° ${numero.trim()}` : ""}${entidadNombre ? ` · ${entidadNombre}` : ""}${titular.trim() ? ` · Titular ${titular.trim()}` : ""}${vencCheque ? ` · Vence ${vencCheque}` : ""}`,
    ];
    return l.join("\n");
  }

  async function registrar() {
    if (guardando) return;
    const e = validar();
    if (e) { setError(e); return; }
    setGuardando(true); setError(null);
    try {
      const res = await fetchWithSupabaseSession("/api/cobros", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          items: lineas.map((x) => ({ cuenta_por_cobrar_id: x.c.id, monto: x.importe })),
          metodo_pago: metodo,
          referencia: numero.trim() || null,
          entidad_bancaria_id: pideBanco ? (entidadId || null) : null,
          entidad_nombre_snapshot: pideBanco ? (entidadNombre || null) : null,
          titular: pideBanco ? (titular.trim() || null) : null,
          observaciones: metodo === "cheque"
            ? ([
                fechaEmision ? `Fecha de emisión del cheque: ${fechaEmision}` : "",
                vencCheque ? `Fecha de cobro del cheque: ${vencCheque}` : "",
              ].filter(Boolean).join(" · ") || null)
            : null,
        }),
      });
      const body = await res.json();
      if (!res.ok || body?.success === false) { setError(body?.error ?? "No se pudo registrar el cobro."); return; }
      await onExito();
      setOk({ cobroIds: (body.data?.cobro_ids ?? []) as string[], total: Number(body.data?.total) || total });
    } catch {
      setError("Error de red al registrar el cobro.");
    } finally {
      setGuardando(false);
    }
  }

  const inp = "w-full rounded-lg border border-gray-300 px-3 py-2 text-sm";
  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/40 p-0 sm:p-4">
      <div className="w-full sm:max-w-2xl max-h-[92vh] overflow-y-auto rounded-t-2xl sm:rounded-xl bg-white shadow-xl">
        <div className="border-b border-slate-200 px-5 py-4">
          <h3 className="text-base font-semibold text-gray-900">{ok ? "Cobro registrado" : "Cobro agrupado de facturas"}</h3>
          <p className="text-xs text-gray-500">{cliente} · {cuentas.length} facturas · Saldo acumulado {fmt(totalSaldos, moneda)}</p>
        </div>

        {ok ? (
          <>
            <div className="px-5 py-5 text-center space-y-2">
              <CheckCircle2 className="h-8 w-8 mx-auto" aria-hidden />
              <p className="text-sm text-slate-700">Se registró {METODO_LABEL[metodo].toLowerCase()} por {fmt(ok.total, moneda)} aplicado a {ok.cobroIds.length} facturas.</p>
              {error && <p className="text-sm text-red-700">{error}</p>}
            </div>
            <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2 border-t border-slate-200 px-5 py-4">
              <button onClick={onClose} className="rounded-lg border border-gray-300 bg-white px-4 py-2 text-sm font-medium text-gray-600 hover:bg-gray-50">Listo</button>
              <button
                onClick={async () => {
                  const r = await generarYAbrirRecibo({ origen: "cobro_agrupado", cobro_cliente_ids: ok.cobroIds });
                  if (!r.ok) setError(r.error ?? "No se pudo generar el recibo."); else onClose();
                }}
                className="rounded-lg bg-[#4FAEB2] px-5 py-2 text-sm font-medium text-white hover:bg-[#3F8E91]"
              >Generar recibo detallado</button>
            </div>
          </>
        ) : (
          <>
            <div className="px-5 py-4 space-y-3">
              {error && <div className="rounded-lg bg-red-50 border border-red-200 p-2.5 text-sm text-red-700">{error}</div>}
              <table className="w-full text-sm">
                <thead className="text-xs text-slate-500 text-left">
                  <tr><th className="py-1">Factura</th><th className="py-1 text-right">Saldo</th><th className="py-1 text-right w-36">Importe a aplicar</th><th className="py-1 text-right">Saldo final</th></tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {lineas.map(({ c, importe }) => (
                    <tr key={c.id}>
                      <td className="py-1.5 font-mono">{c.numero_venta ?? "—"}</td>
                      <td className="py-1.5 text-right tabular-nums">{fmt(c.saldo, moneda)}</td>
                      <td className="py-1.5 text-right">
                        <input
                          type="number" min="0" step="1" aria-label={`Importe ${c.numero_venta ?? ""}`}
                          value={importes[c.id] ?? ""} onChange={(e) => setImportes((p) => ({ ...p, [c.id]: e.target.value }))}
                          className="w-32 rounded border border-gray-300 px-2 py-1 text-right text-sm"
                        />
                      </td>
                      <td className="py-1.5 text-right tabular-nums">{fmt(c.saldo - importe, moneda)}</td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr className="border-t-2 border-slate-200 font-semibold">
                    <td className="py-2">Total acumulado</td>
                    <td className="py-2 text-right tabular-nums">{fmt(totalSaldos, moneda)}</td>
                    <td className="py-2 text-right tabular-nums text-emerald-700">{fmt(total, moneda)}</td>
                    <td className="py-2 text-right tabular-nums">{fmt(totalSaldos - total, moneda)}</td>
                  </tr>
                </tfoot>
              </table>
              <p className="text-[11px] text-slate-500">Podés bajar el importe de una factura para un pago parcial: queda pendiente con la diferencia.</p>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-gray-600 mb-1">Medio de pago</label>
                  <Selector value={metodo} onChange={(e) => setMetodo(e.target.value as (typeof METODOS)[number])} className={`${inp} bg-white`}>
                    {METODOS.map((m) => <option key={m} value={m}>{METODO_LABEL[m]}</option>)}
                  </Selector>
                </div>
                <div>
                  <label className="block text-xs font-medium text-gray-600 mb-1">{metodo === "cheque" ? "N° de cheque" : "Referencia (opcional)"}</label>
                  <input value={numero} onChange={(e) => setNumero(e.target.value)} className={inp} placeholder={metodo === "cheque" ? "Número del cheque" : "Nº comprobante"} />
                </div>
                {pideBanco && (
                  <div>
                    <label className="block text-xs font-medium text-gray-600 mb-1">Banco{metodo !== "cheque" && " (opcional)"}</label>
                    <Selector value={entidadId} onChange={(e) => setEntidadId(e.target.value)} className={`${inp} bg-white`}>
                      <option value="">— Elegí —</option>
                      {entidades.map((e) => <option key={e.id} value={e.id}>{e.nombre}</option>)}
                    </Selector>
                  </div>
                )}
                {pideBanco && (
                  <div>
                    <label className="block text-xs font-medium text-gray-600 mb-1">Titular{metodo !== "cheque" && " (opcional)"}</label>
                    <input value={titular} onChange={(e) => setTitular(e.target.value)} className={inp} placeholder="Titular del cheque" />
                  </div>
                )}
                {metodo === "cheque" && (
                  <>
                    <div>
                      <label className="block text-xs font-medium text-gray-600 mb-1">Fecha de emisión</label>
                      <input type="date" value={fechaEmision} onChange={(e) => setFechaEmision(e.target.value)} className={inp} />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-gray-600 mb-1">Fecha de cobro <span className="text-gray-400 font-normal">(opcional)</span></label>
                      <input type="date" value={vencCheque} onChange={(e) => setVencCheque(e.target.value)} className={inp} />
                    </div>
                  </>
                )}
              </div>

              {vista && (
                <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm">
                  <p className="font-semibold text-slate-800">Vista previa del cobro</p>
                  <pre className="mt-1 whitespace-pre-wrap font-sans text-slate-700">{textoResumen()}</pre>
                  <button
                    type="button"
                    onClick={async () => { try { await navigator.clipboard.writeText(textoResumen()); setCopiado(true); } catch { setError("No se pudo copiar."); } }}
                    className="mt-2 text-xs text-[#4FAEB2] hover:underline"
                  >{copiado ? "Copiado ✓" : "Copiar para compartir"}</button>
                </div>
              )}
            </div>
            <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2 border-t border-slate-200 px-5 py-4">
              <button onClick={onClose} className="rounded-lg border border-gray-300 bg-white px-4 py-2 text-sm font-medium text-gray-600 hover:bg-gray-50">Cancelar</button>
              <button
                onClick={() => { const e = validar(); if (e) { setError(e); return; } setError(null); setVista(true); }}
                className="rounded-lg border border-[#4FAEB2] bg-white px-4 py-2 text-sm font-medium text-[#3F8E91] hover:bg-slate-50"
              >Vista previa</button>
              <button onClick={registrar} disabled={guardando} className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-[#4FAEB2] px-5 py-2 text-sm font-medium text-white hover:bg-[#3F8E91] disabled:opacity-50">
                {guardando ? <><Loader2 className="h-4 w-4 animate-spin" /> Guardando…</> : "Confirmar cobro"}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
