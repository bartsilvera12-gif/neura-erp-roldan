"use client";

import { useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import MontoInput from "@/components/ui/MontoInput";
import { getProductos } from "@/lib/inventario/storage";
import { fetchWithSupabaseSession } from "@/lib/api/fetch-with-supabase-session";
import type { Producto, TipoMovimiento, OrigenMovimiento } from "@/lib/inventario/types";
import Selector from "@/components/ui/Selector";
import { usePuedeMovimientoManual, AVISO_SOLO_ADMIN_MOVIMIENTOS } from "@/lib/inventario/use-puede-modificar-inventario";

type UbicacionRow = { id: string; nombre: string; codigo: string | null; tipo: string };

export default function NuevoMovimientoPage() {
  const puedeInv = usePuedeMovimientoManual();
  const router = useRouter();
  const [productos, setProductos] = useState<Producto[]>([]);
  const [ubicaciones, setUbicaciones] = useState<UbicacionRow[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Se puede llegar acá desde Ajustes de stock, que quiere el formulario ya
  // puesto en AJUSTE: elegir el tipo de nuevo sería repetir lo que ya se dijo
  // al apretar el botón.
  const sp = useSearchParams();
  const tipoPedido = sp.get("tipo");
  const tipoInicial: TipoMovimiento =
    tipoPedido === "AJUSTE" || tipoPedido === "SALIDA" ? tipoPedido : "ENTRADA";

  /**
   * Hacia dónde va el ajuste: sumar al stock o restarle.
   *
   * ── POR QUÉ UN SELECTOR Y NO UN NÚMERO CON SIGNO ───────────────────────
   *   Antes el ajuste se hacía escribiendo la cantidad con signo: "-3" para
   *   descontar, "5" para sumar, y el cartelito "(negativo para disminuir)"
   *   al lado. El que viene del depósito con el conteo en la mano escribe
   *   "3" porque FALTAN tres, y el sistema le SUMA tres: el error de stock
   *   no solo no se corrige, se duplica y encima queda registrado como si
   *   alguien hubiera encontrado mercadería.
   *
   *   Arranca vacío a propósito. Un valor por omisión —cualquiera de los
   *   dos— significa que un descuido se guarda con el sentido contrario y
   *   nadie se entera. Acá hay que decirlo.
   */
  const signoPedido = (sp.get("signo") ?? "").toLowerCase();
  const [ajusteSigno, setAjusteSigno] = useState<"" | "sumar" | "restar">(
    signoPedido === "sumar" || signoPedido === "restar" ? signoPedido : ""
  );

  const [form, setForm] = useState({
    producto_id: "",
    tipo: tipoInicial,
    cantidad: "",
    costo_unitario: "",
    origen: (tipoInicial === "AJUSTE" ? "ajuste_manual" : tipoInicial === "SALIDA" ? "venta" : "compra") as OrigenMovimiento,
    numero_lote: "",
    fecha_vencimiento: "",
    ubicacion_id: "",
    motivo: "",
  });

  // El desplegable con todos los productos era inusable apenas pasaban las dos
  // docenas: se escribe acá y la lista se filtra por nombre o SKU.
  const [busqueda, setBusqueda] = useState("");

  useEffect(() => {
    let cancelled = false;
    getProductos().then((data) => {
      if (!cancelled) setProductos(data);
    });
    // Cargar depósitos/ubicaciones para el selector.
    (async () => {
      try {
        const r = await fetchWithSupabaseSession("/api/inventario/ubicaciones", { cache: "no-store" });
        const j = await r.json();
        if (!cancelled && r.ok && j?.success) {
          const ubis = ((j.data?.ubicaciones ?? []) as UbicacionRow[]).filter((u) => u);
          setUbicaciones(ubis);
          // Autoseleccionar el primero si hay uno solo.
          if (ubis.length === 1) setForm((prev) => ({ ...prev, ubicacion_id: ubis[0].id }));
        }
      } catch { /* silencioso */ }
    })();
    return () => { cancelled = true; };
  }, []);

  function seleccionarProducto(id: string) {
    const producto = productos.find((p) => String(p.id) === id);
    setForm((prev) => ({
      ...prev,
      producto_id: id,
      costo_unitario: producto ? String(Math.round(Number(producto.costo_promedio) || 0)) : "",
    }));
    setBusqueda("");
  }

  function handleChange(
    e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>
  ) {
    setForm((prev) => ({ ...prev, [e.target.name]: e.target.value }));
  }

  function handleTipoChange(e: React.ChangeEvent<HTMLSelectElement>) {
    const tipo = e.target.value as TipoMovimiento;
    const origenSugerido: OrigenMovimiento =
      tipo === "ENTRADA" ? "compra" : tipo === "SALIDA" ? "venta" : "ajuste_manual";
    // Al cambiar de tipo se borra el sentido elegido: si alguien eligió
    // "faltó", pasó a ENTRADA y volvió a AJUSTE, esa elección vieja no tiene
    // por qué seguir aplicada sin que la vuelva a mirar.
    setAjusteSigno("");
    setForm((prev) => ({ ...prev, tipo, origen: origenSugerido }));
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (saving) return;
    setError(null);

    const productoSeleccionado = productos.find((p) => p.id === form.producto_id);
    if (!productoSeleccionado) return;

    // En un ajuste el signo lo pone el selector, no lo que se tipeó: la
    // cantidad se toma siempre en positivo para que un "-3" escrito de más no
    // invierta lo que el usuario eligió.
    const cantidadNum =
      form.tipo === "AJUSTE"
        ? (ajusteSigno === "restar" ? -1 : 1) * Math.abs(parseFloat(form.cantidad))
        : Math.abs(parseFloat(form.cantidad));

    // Lote/vencimiento: solo en ENTRADA de un producto que controla lote.
    const requiereLote =
      productoSeleccionado.controla_lote === true && form.tipo === "ENTRADA";
    if (requiereLote) {
      if (!form.numero_lote.trim()) {
        setError("Este producto controla lote: ingresá el número de lote.");
        return;
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(form.fecha_vencimiento)) {
        setError("Ingresá la fecha de vencimiento del lote.");
        return;
      }
      if (!(cantidadNum > 0)) {
        setError("La cantidad del lote debe ser mayor a 0.");
        return;
      }
    }

    if (ubicaciones.length > 0 && !form.ubicacion_id) {
      setError("Elegí un depósito.");
      return;
    }
    if (form.tipo === "AJUSTE" && ajusteSigno === "") {
      setError("Elegí si el ajuste suma o resta stock.");
      return;
    }
    if (
      form.tipo === "AJUSTE" &&
      ajusteSigno === "restar" &&
      productoSeleccionado.stock_actual < Math.abs(cantidadNum)
    ) {
      setError(
        `No se puede restar ${Math.abs(cantidadNum)}: "${productoSeleccionado.nombre}" tiene ${productoSeleccionado.stock_actual} en el sistema. Si en el depósito no hay nada, restá ${productoSeleccionado.stock_actual} para dejarlo en cero.`
      );
      return;
    }
    if (form.tipo === "AJUSTE" && !form.motivo.trim()) {
      setError("Escribí el motivo del ajuste: es lo único que explica por qué cambió el stock.");
      return;
    }
    if (form.tipo === "SALIDA" && productoSeleccionado.stock_actual < Math.abs(cantidadNum)) {
      setError(
        `Stock insuficiente: "${productoSeleccionado.nombre}" tiene ${productoSeleccionado.stock_actual} y querés sacar ${Math.abs(cantidadNum)}.`
      );
      return;
    }
    setSaving(true);

    // Usamos el endpoint server-side que ajusta stock por ubicación + productos.stock_actual
    // + costo promedio. Fallback a saveMovimiento legacy si el endpoint falla por algo raro.
    let guardado: unknown = null;
    try {
      const res = await fetchWithSupabaseSession("/api/inventario/movimientos", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          producto_id: productoSeleccionado.id,
          tipo: form.tipo,
          cantidad: cantidadNum,
          costo_unitario: parseFloat(form.costo_unitario) || 0,
          origen: form.origen,
          ubicacion_id: form.ubicacion_id || null,
          referencia: form.motivo.trim() || null,
        }),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok || !(j as { success?: boolean }).success) {
        setSaving(false);
        setError((j as { error?: string }).error ?? "No se pudo guardar el movimiento.");
        return;
      }
      guardado = j;
    } catch (e) {
      setSaving(false);
      setError(e instanceof Error ? e.message : "Error de red al guardar el movimiento.");
      return;
    }
    void guardado;
    // saveMovimiento legacy queda deprecado — este flujo usa el endpoint
    // POST /api/inventario/movimientos que inserta el mov + ajusta
    // inventario_stock_ubicacion + actualiza productos.stock_actual.

    // Registrar el lote con su vencimiento (feed del reporte "Productos a vencer").
    // Se hace después del movimiento; si falla, el movimiento ya quedó guardado y
    // se avisa para cargar el lote a mano desde el producto.
    if (requiereLote) {
      try {
        const res = await fetchWithSupabaseSession(
          `/api/productos/${productoSeleccionado.id}/lotes`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              numero_lote: form.numero_lote.trim(),
              fecha_vencimiento: form.fecha_vencimiento,
              cantidad: cantidadNum,
              observaciones: "Ingreso por movimiento de stock",
            }),
          }
        );
        const body = await res.json().catch(() => ({}));
        if (!res.ok || body?.success === false) {
          setSaving(false);
          setError(
            `El movimiento se guardó, pero no se pudo registrar el lote: ${
              body?.error ?? "error"
            }. Cargalo desde el producto → Lotes.`
          );
          return;
        }
      } catch {
        setSaving(false);
        setError(
          "El movimiento se guardó, pero falló el registro del lote (red). Cargalo desde el producto → Lotes."
        );
        return;
      }
    }

    router.push("/inventario/movimientos");
  }

  // Sin acentos y palabra por palabra: "cano 20" encuentra "CAÑO 20X20X2.00".
  const sinTildes = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
  const termino = busqueda.trim().toLowerCase();
  const palabras = sinTildes(termino).split(/\s+/).filter(Boolean);
  const productosFiltrados = palabras.length
    ? productos.filter((p) => {
        const t = sinTildes(`${p.nombre} ${p.sku ?? ""}`);
        return palabras.every((w) => t.includes(w));
      })
    : productos;

  const productoSeleccionado = productos.find((p) => p.id === form.producto_id);
  const requiereLoteUI =
    productoSeleccionado?.controla_lote === true && form.tipo === "ENTRADA";

  /** Cómo queda el stock si se guarda así. Null cuando todavía falta algo. */
  const previsualizacionAjuste = (() => {
    if (form.tipo !== "AJUSTE" || !productoSeleccionado || ajusteSigno === "") return null;
    const cant = Math.abs(parseFloat(form.cantidad));
    if (!Number.isFinite(cant) || cant === 0) return null;
    const antes = Number(productoSeleccionado.stock_actual) || 0;
    return { antes, despues: ajusteSigno === "restar" ? antes - cant : antes + cant };
  })();

  const inputClass =
    "w-full border border-gray-300 rounded-lg px-4 py-3 outline-none focus:border-gray-500 transition-colors text-sm";
  const labelClass = "block text-sm font-medium text-gray-700 mb-2";

  if (puedeInv.loaded && !puedeInv.puede) {
    return (
      <div className="mx-auto max-w-xl rounded-xl border border-amber-200 bg-amber-50 p-6 text-sm text-amber-900">
        {AVISO_SOLO_ADMIN_MOVIMIENTOS}
      </div>
    );
  }

  return (
    <div className="space-y-8">

      <div>
        <h1 className="text-xl font-semibold tracking-tight text-slate-900">Nuevo movimiento</h1>
        <p className="text-gray-600">Registra una entrada, salida o ajuste de stock</p>
      </div>

      <div className="bg-white rounded-xl border border-slate-200 p-6 max-w-2xl">
        <form className="space-y-6" onSubmit={handleSubmit}>

          {/* Producto */}
          <div>
            <label className={labelClass}>Producto <span className="text-red-500">*</span></label>

            {/* Un solo control. Antes había un buscador arriba y un <select>
                abajo: eran dos listas, había que elegir dos veces y el clic en
                la lista desplegada no seleccionaba nada. */}
            {productoSeleccionado ? (
              <div className="flex items-center justify-between gap-3 rounded-lg border border-gray-300 px-4 py-3">
                <div className="min-w-0">
                  <p className="truncate text-sm font-semibold text-gray-800">{productoSeleccionado.nombre}</p>
                  <p className="font-mono text-[11px] text-gray-500">
                    {productoSeleccionado.sku} · stock actual: {productoSeleccionado.stock_actual}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => { setForm((prev) => ({ ...prev, producto_id: "", costo_unitario: "" })); setBusqueda(""); }}
                  className="shrink-0 text-xs font-medium text-sky-700 hover:text-sky-900"
                >
                  Cambiar
                </button>
              </div>
            ) : (
              <>
                <input
                  type="text"
                  value={busqueda}
                  onChange={(e) => setBusqueda(e.target.value)}
                  placeholder="Buscar por nombre o código…"
                  className={inputClass}
                  autoComplete="off"
                />
                <div className="mt-1 max-h-64 divide-y divide-gray-100 overflow-y-auto rounded-lg border border-gray-200">
                  {productosFiltrados.length === 0 ? (
                    <p className="px-4 py-3 text-xs text-amber-700">
                      {termino ? `Ningún producto coincide con “${busqueda}”.` : "No hay productos cargados."}
                    </p>
                  ) : (
                    productosFiltrados.slice(0, 50).map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => seleccionarProducto(String(p.id))}
                        className="flex w-full items-center justify-between gap-3 px-4 py-2.5 text-left hover:bg-sky-50"
                      >
                        <span className="min-w-0">
                          <span className="block truncate text-sm font-medium text-gray-800">{p.nombre}</span>
                          <span className="block font-mono text-[11px] text-gray-500">{p.sku}</span>
                        </span>
                        <span className="shrink-0 text-xs tabular-nums text-gray-500">stock {p.stock_actual}</span>
                      </button>
                    ))
                  )}
                </div>
              </>
            )}
          </div>

          {/* Depósito */}
          <div>
            <label className={labelClass}>Depósito <span className="text-red-500">*</span></label>
            <Selector
              name="ubicacion_id"
              value={form.ubicacion_id}
              onChange={handleChange}
              className={inputClass}
              required={ubicaciones.length > 0}
            >
              <option value="">Elegí un depósito…</option>
              {ubicaciones.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.nombre}{u.codigo ? ` — ${u.codigo}` : ""}
                </option>
              ))}
            </Selector>
            {ubicaciones.length === 0 && (
              <p className="mt-1 text-xs text-amber-700">
                Todavía no cargaste depósitos. Creá uno en Inventario → Ubicaciones.
              </p>
            )}
          </div>

          {/* Tipo + Origen */}
          <div className="grid grid-cols-2 gap-6">
            <div>
              <label className={labelClass}>Tipo de movimiento</label>
              <Selector
                name="tipo"
                value={form.tipo}
                onChange={handleTipoChange}
                className={inputClass}
              >
                <option value="ENTRADA">ENTRADA — aumenta stock</option>
                <option value="SALIDA">SALIDA — disminuye stock</option>
                <option value="AJUSTE">AJUSTE — corrección manual</option>
              </Selector>
            </div>

            <div>
              <label className={labelClass}>Origen</label>
              <Selector
                name="origen"
                value={form.origen}
                onChange={handleChange}
                className={`${inputClass} ${form.tipo === "AJUSTE" ? "bg-slate-100 text-slate-500" : ""}`}
                // En un ajuste el origen no es opcional: el historial de
                // Ajustes se arma filtrando `origen = 'ajuste_manual'`, así
                // que un ajuste guardado como "compra" no aparece en ninguna
                // parte. Se deja fijo en vez de confiar en que nadie lo toque.
                disabled={form.tipo === "AJUSTE"}
              >
                <option value="compra">Compra</option>
                <option value="venta">Venta</option>
                <option value="ajuste_manual">Ajuste manual</option>
              </Selector>
              {form.tipo === "AJUSTE" && (
                <p className="mt-1 text-xs text-slate-500">
                  Fijo en “Ajuste manual”: es lo que lo hace aparecer en el historial de ajustes.
                </p>
              )}
            </div>
          </div>

          {/* ── Sentido del ajuste ────────────────────────────────────────
              La pregunta en los términos del depósito: ¿sobró o faltó? El
              signo lo pone el sistema. */}
          {form.tipo === "AJUSTE" && (
            <div className="rounded-lg border border-sky-200 bg-sky-50/60 p-4">
              <label className={labelClass}>
                ¿Qué pasó con el stock? <span className="text-red-500">*</span>
              </label>
              <div className="flex overflow-hidden rounded-lg border border-slate-200">
                <button
                  type="button"
                  onClick={() => setAjusteSigno("sumar")}
                  className={`flex-1 px-3 py-2.5 text-sm font-medium transition-colors ${
                    ajusteSigno === "sumar"
                      ? "bg-emerald-600 text-white"
                      : "bg-white text-slate-600 hover:bg-slate-50"
                  }`}
                >
                  Sobró — sumar al stock
                </button>
                <button
                  type="button"
                  onClick={() => setAjusteSigno("restar")}
                  className={`flex-1 border-l border-slate-200 px-3 py-2.5 text-sm font-medium transition-colors ${
                    ajusteSigno === "restar"
                      ? "bg-rose-600 text-white"
                      : "bg-white text-slate-600 hover:bg-slate-50"
                  }`}
                >
                  Faltó — restar del stock
                </button>
              </div>
              {ajusteSigno === "" ? (
                <p className="mt-2 text-xs text-slate-600">
                  Elegí una de las dos. La cantidad se escribe siempre en positivo: el signo lo
                  pone esta elección.
                </p>
              ) : (
                <p className="mt-2 text-xs text-slate-600">
                  La cantidad va en positivo. {ajusteSigno === "restar" ? "Se va a descontar" : "Se va a sumar"} del
                  stock del depósito elegido.
                </p>
              )}
            </div>
          )}

          {/* Motivo — obligatorio en los ajustes, porque es lo único que deja
              rastro de por qué alguien cambió el stock a mano. */}
          <div>
            <label className={labelClass}>
              Motivo{" "}
              {form.tipo === "AJUSTE"
                ? <span className="text-red-500">*</span>
                : <span className="text-gray-400 font-normal">(opcional)</span>}
            </label>
            <input
              type="text"
              name="motivo"
              value={form.motivo}
              onChange={handleChange}
              placeholder={
                form.tipo === "AJUSTE"
                  ? "Ej: conteo físico del 21/10, faltaban 3 unidades"
                  : "Ej: remito 001-002-0000345"
              }
              className={inputClass}
              maxLength={200}
              required={form.tipo === "AJUSTE"}
            />
          </div>

          {/* Cantidad + Costo unitario */}
          <div className="grid grid-cols-2 gap-6">
            <div>
              <label className={labelClass}>
                Cantidad
                {form.tipo === "AJUSTE" && ajusteSigno !== "" && (
                  <span className={`ml-2 text-xs font-semibold ${ajusteSigno === "restar" ? "text-rose-600" : "text-emerald-700"}`}>
                    {ajusteSigno === "restar" ? "a restar" : "a sumar"}
                  </span>
                )}
              </label>
              <input
                type="number"
                name="cantidad"
                value={form.cantidad}
                onChange={handleChange}
                placeholder="Ej: 10"
                className={inputClass}
                step="1"
                min={form.tipo === "AJUSTE" ? 0 : undefined}
                required
              />
              {/* Antes y después, en números, antes de guardar. Es la única
                  forma de que el que ajusta vea si entendió al revés. */}
              {previsualizacionAjuste && (
                <p className="mt-1.5 text-xs text-slate-700">
                  Stock{" "}
                  <span className="font-semibold tabular-nums">{previsualizacionAjuste.antes}</span>
                  {" → "}
                  <span className={`font-bold tabular-nums ${previsualizacionAjuste.despues < previsualizacionAjuste.antes ? "text-rose-700" : "text-emerald-700"}`}>
                    {previsualizacionAjuste.despues}
                  </span>
                </p>
              )}
            </div>

            <div>
              <label className={labelClass}>Costo unitario (Gs.)</label>
              <MontoInput
                value={form.costo_unitario}
                onChange={(n) => setForm((prev) => ({ ...prev, costo_unitario: String(n) }))}
                placeholder="Ej: 35000"
                className={inputClass}
                decimals={false}
                required
              />
            </div>
          </div>

          {/* Lote + vencimiento (solo ENTRADA de productos que controlan lote) */}
          {requiereLoteUI && (
            <div className="rounded-lg border border-amber-200 bg-amber-50/60 p-4 space-y-4">
              <p className="text-sm font-medium text-amber-800">
                Este producto controla lote — registrá el lote que ingresa y su vencimiento
              </p>
              <div className="grid grid-cols-2 gap-6">
                <div>
                  <label className={labelClass}>N° de lote</label>
                  <input
                    type="text"
                    name="numero_lote"
                    value={form.numero_lote}
                    onChange={handleChange}
                    placeholder="Ej: L-2026-08"
                    className={inputClass}
                  />
                </div>
                <div>
                  <label className={labelClass}>Fecha de vencimiento</label>
                  <input
                    type="date"
                    name="fecha_vencimiento"
                    value={form.fecha_vencimiento}
                    onChange={handleChange}
                    className={inputClass}
                  />
                </div>
              </div>
              <p className="text-xs text-amber-700">
                El lote se crea con la cantidad de esta entrada y alimenta el reporte
                “Productos a vencer”.
              </p>
            </div>
          )}

          {/* Nota de fecha automática */}
          <p className="text-xs text-gray-400">
            La fecha y hora del movimiento se registrarán automáticamente al guardar.
          </p>

          {error && (
            <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
              {error}
            </div>
          )}

          {/* Vista previa del impacto en stock */}
          {productoSeleccionado && form.cantidad !== "" && (
            <div className="rounded-lg border border-gray-200 p-4 bg-gray-50 text-sm space-y-1">
              <p className="font-medium text-gray-700 mb-2">Vista previa del impacto</p>
              <div className="flex justify-between text-gray-600">
                <span>Stock actual</span>
                <span className="font-semibold tabular-nums">
                  {productoSeleccionado.stock_actual} uds.
                </span>
              </div>
              <div className="flex justify-between text-gray-600">
                <span>Movimiento ({form.tipo})</span>
                <span className={`font-semibold tabular-nums ${
                  form.tipo === "ENTRADA"
                    ? "text-green-600"
                    : form.tipo === "SALIDA"
                    ? "text-red-600"
                    : "text-yellow-600"
                }`}>
                  {form.tipo === "ENTRADA" ? "+" : form.tipo === "SALIDA" ? "−" : ""}
                  {form.tipo !== "AJUSTE"
                    ? Math.abs(parseFloat(form.cantidad) || 0)
                    : parseFloat(form.cantidad) || 0}{" "}
                  uds.
                </span>
              </div>
              <div className="border-t pt-2 flex justify-between font-semibold text-gray-800">
                <span>Stock resultante</span>
                <span className="tabular-nums">
                  {Math.max(
                    0,
                    form.tipo === "ENTRADA"
                      ? productoSeleccionado.stock_actual + Math.abs(parseFloat(form.cantidad) || 0)
                      : form.tipo === "SALIDA"
                      ? productoSeleccionado.stock_actual - Math.abs(parseFloat(form.cantidad) || 0)
                      : productoSeleccionado.stock_actual + (parseFloat(form.cantidad) || 0)
                  )}{" "}
                  uds.
                </span>
              </div>
            </div>
          )}

          {/* Acciones */}
          <div className="flex gap-4 pt-2">
            <button
              type="submit"
              disabled={saving}
              className="bg-gray-900 text-white px-5 py-3 rounded-lg text-sm hover:bg-gray-700 transition-colors disabled:opacity-50"
            >
              {saving ? "Guardando…" : "Guardar movimiento"}
            </button>
            <button
              type="button"
              onClick={() => router.push("/inventario/movimientos")}
              className="border border-gray-300 px-5 py-3 rounded-lg text-sm hover:bg-gray-50 transition-colors"
            >
              Cancelar
            </button>
          </div>

        </form>
      </div>

    </div>
  );
}
