"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { fetchWithSupabaseSession } from "@/lib/api/fetch-with-supabase-session";

/** Titular predeterminado de los cheques que se cargan en Cobranzas. */
export default function ConfigCobrosPage() {
  const [nombre, setNombre] = useState("");
  const [documento, setDocumento] = useState("");
  const [puedeEditar, setPuedeEditar] = useState(false);
  const [cargando, setCargando] = useState(true);
  const [guardando, setGuardando] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [aviso, setAviso] = useState<string | null>(null);

  useEffect(() => {
    fetchWithSupabaseSession("/api/configuracion/cobros", { cache: "no-store" })
      .then((r) => r.json())
      .then((j) => {
        if (!j?.success) throw new Error(j?.error ?? "No se pudo cargar.");
        setNombre(j.data.cheque_titular_nombre ?? "");
        setDocumento(j.data.cheque_titular_documento ?? "");
        setPuedeEditar(j.data.puede_editar === true);
      })
      .catch((e) => setError(e instanceof Error ? e.message : "Error de red."))
      .finally(() => setCargando(false));
  }, []);

  async function guardar() {
    setGuardando(true);
    setError(null);
    setAviso(null);
    try {
      const r = await fetchWithSupabaseSession("/api/configuracion/cobros", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cheque_titular_nombre: nombre, cheque_titular_documento: documento }),
      });
      const j = await r.json();
      if (!r.ok || !j?.success) throw new Error(j?.error ?? "No se pudo guardar.");
      setAviso("Titular de cheques guardado.");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Error de red.");
    } finally {
      setGuardando(false);
    }
  }

  const inp = "w-full rounded-lg border border-gray-300 px-3 py-2 text-sm disabled:bg-gray-50";

  return (
    <div className="mx-auto w-full max-w-xl space-y-4 px-4 pb-10 sm:px-6">
      <Link href="/configuracion" className="text-xs text-[#4FAEB2] hover:underline">← Configuración</Link>
      <h1 className="text-xl font-semibold text-slate-900">Cobranzas</h1>
      <p className="text-sm text-slate-600">
        Titular que se completa solo cuando se registra un cobro con cheque.
      </p>
      {error && <div className="rounded-lg bg-red-50 border border-red-200 p-2.5 text-sm text-red-700">{error}</div>}
      {aviso && <div className="rounded-lg bg-green-50 border border-green-200 p-2.5 text-sm text-green-700">{aviso}</div>}
      {cargando ? (
        <p className="text-sm text-slate-500">Cargando…</p>
      ) : (
        <div className="space-y-3 rounded-xl border border-slate-200 bg-white p-4">
          <div>
            <label className="block text-xs font-medium text-gray-600 mb-1">Titular predeterminado del cheque</label>
            <input value={nombre} onChange={(e) => setNombre(e.target.value)} disabled={!puedeEditar} className={inp} />
          </div>
          <div>
            <label className="block text-xs font-medium text-gray-600 mb-1">C.I. / documento del titular</label>
            <input value={documento} onChange={(e) => setDocumento(e.target.value)} disabled={!puedeEditar} className={inp} />
          </div>
          {puedeEditar && (
            <button onClick={guardar} disabled={guardando} className="rounded-lg bg-[#4FAEB2] px-5 py-2 text-sm font-medium text-white hover:bg-[#3F8E91] disabled:opacity-50">
              {guardando ? "Guardando…" : "Guardar"}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
