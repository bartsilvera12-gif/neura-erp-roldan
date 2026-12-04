"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { fetchWithSupabaseSession } from "@/lib/api/fetch-with-supabase-session";
import type { CajaReporteRow } from "@/lib/caja/types";

/**
 * Historial de cajas: consultar e imprimir cierres anteriores.
 *
 * Solo lectura. Lo ve el administrador y quien tenga la casilla «Ver cajas
 * cerradas» en su perfil (el guard real está en /api/cajas/cerradas). No hay
 * ningún botón que reabra o modifique un cierre.
 */

type Fila = CajaReporteRow & { sucursal_nombre: string | null };

const gs = (n: number | null | undefined) =>
  n == null ? "—" : `Gs. ${Math.round(Number(n) || 0).toLocaleString("es-PY")}`;

/** Paraguay es UTC−3 todo el año. */
function fechaHora(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(new Date(iso).getTime() - 3 * 60 * 60 * 1000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getUTCDate())}/${p(d.getUTCMonth() + 1)}/${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

export default function CajasCerradasPage() {
  const [cajas, setCajas] = useState<Fila[]>([]);
  const [rango, setRango] = useState<{ desde: string; hasta: string } | null>(null);
  const [cargando, setCargando] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancel = false;
    fetchWithSupabaseSession("/api/cajas/cerradas", { cache: "no-store" })
      .then(async (r) => {
        const j = await r.json().catch(() => ({}));
        if (cancel) return;
        if (!r.ok || !j?.success) throw new Error(j?.error ?? "No se pudieron cargar las cajas cerradas.");
        setCajas(j.data.cajas as Fila[]);
        setRango({ desde: j.data.desde, hasta: j.data.hasta });
      })
      .catch((e) => { if (!cancel) setError(e instanceof Error ? e.message : "Error de red."); })
      .finally(() => { if (!cancel) setCargando(false); });
    return () => { cancel = true; };
  }, []);

  return (
    <div className="space-y-6">
      <div>
        <Link href="/ventas" className="text-xs font-medium text-slate-500 hover:text-slate-800">
          ← Volver a caja
        </Link>
        <h1 className="mt-1 text-xl font-semibold tracking-tight text-slate-900">Historial de cajas</h1>
        <p className="text-sm text-slate-500">
          Cierres de los últimos días{rango ? ` (${rango.desde.split("-").reverse().join("/")} al ${rango.hasta.split("-").reverse().join("/")})` : ""}.
          Solo consulta e impresión: no modifica ningún cierre.
        </p>
      </div>

      {error && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{error}</div>
      )}

      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[980px] text-sm">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-left text-xs font-semibold uppercase tracking-wide text-slate-500">
                <th className="px-4 py-3">Fecha de cierre</th>
                <th className="px-4 py-3">Caja</th>
                <th className="px-4 py-3">Sucursal</th>
                <th className="px-4 py-3">Responsable</th>
                <th className="px-4 py-3 text-right">Total vendido</th>
                <th className="px-4 py-3 text-right">Contado</th>
                <th className="px-4 py-3 text-right">Diferencia</th>
                <th className="px-4 py-3"></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {cargando ? (
                <tr><td colSpan={8} className="px-4 py-12 text-center text-slate-400">Cargando…</td></tr>
              ) : cajas.length === 0 ? (
                <tr>
                  <td colSpan={8} className="px-4 py-12 text-center text-slate-400">
                    No hay cajas cerradas en estos días.
                  </td>
                </tr>
              ) : (
                cajas.map((c) => {
                  const dif = Number(c.diferencia ?? 0);
                  return (
                    <tr key={c.id} className="hover:bg-slate-50/60">
                      <td className="px-4 py-2.5 tabular-nums text-slate-700">{fechaHora(c.fecha_cierre)}</td>
                      <td className="px-4 py-2.5 font-medium text-slate-800">Caja {c.numero_caja}</td>
                      <td className="px-4 py-2.5 text-slate-600">{c.sucursal_nombre ?? "—"}</td>
                      <td className="px-4 py-2.5 text-slate-600">{c.cerrada_por_nombre ?? c.abierta_por_nombre ?? "—"}</td>
                      <td className="px-4 py-2.5 text-right tabular-nums text-slate-700">{gs(c.total_vendido)}</td>
                      <td className="px-4 py-2.5 text-right tabular-nums text-slate-700">{gs(c.monto_cierre_contado)}</td>
                      <td className={`px-4 py-2.5 text-right font-semibold tabular-nums ${
                        dif < 0 ? "text-red-600" : dif > 0 ? "text-amber-600" : "text-emerald-700"
                      }`}>
                        {gs(dif)}
                      </td>
                      <td className="whitespace-nowrap px-4 py-2.5 text-right">
                        {/* El arqueo A4 trae fecha, responsable, totales por
                            medio de pago, ingresos/egresos y el conteo por
                            denominación; se abre para ver y se imprime desde ahí. */}
                        <a
                          href={`/api/cajas/${c.id}/arqueo-a4`}
                          target="_blank" rel="noopener"
                          className="rounded-lg border border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-600 hover:border-[#4FAEB2] hover:text-[#4FAEB2]"
                        >
                          Ver e imprimir cierre
                        </a>
                      </td>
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
