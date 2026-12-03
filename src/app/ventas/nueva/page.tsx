"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { AlertTriangle, Check, CheckCircle2, ChevronDown, History, ImageIcon, Minus, Pencil, Plus, Search, Trash2, X } from "lucide-react";
import MovimientosProductoModal from "@/components/inventario/MovimientosProductoModal";
import { type ProductoEditable } from "@/components/productos/EditarProductoRapido";
import EditarProductoForm from "@/components/inventario/EditarProductoForm";
import FinalizarVentaModal, { type FormaPago } from "./FinalizarVentaModal";
import MontoInput from "@/components/ui/MontoInput";
import ProductPickerModal, { type ProductoPickerItem, type AgregarVentaPayload } from "@/components/inventario/ProductPickerModal";
import { precioListaGs, precioEnDolares } from "@/lib/precios/ficha";
import { topeDeLista, topeAplicable, textoTope, type TopeDeLista } from "@/lib/precios/tope-descuento";
import { saveVenta, type FaltanteStock } from "@/lib/ventas/storage";
import { getProductos } from "@/lib/inventario/storage";
import NuevoClienteRapidoModal, { type NuevoClienteCreado } from "./NuevoClienteRapidoModal";
import HistorialClienteModal from "@/components/clientes/HistorialClienteModal";
import { generarYAbrirRecibo } from "@/lib/recibos/client";
import type { TipoIvaVenta, TipoVenta, MonedaVenta, LineaVenta, MetodoPago, TipoPrecioVenta } from "@/lib/ventas/types";
import { useIsAdmin } from "@/lib/auth/use-is-admin";
import DatosClienteModal from "@/components/clientes/DatosClienteModal";
import { useFacultades } from "@/lib/perfiles/use-facultades";
import { margenBruto, remarcacionSobreCosto, utilidadBruta, colorMargen, pct } from "@/lib/precios/margen";
import { sinIva } from "@/lib/precios/iva";
import { fetchWithSupabaseSession } from "@/lib/api/fetch-with-supabase-session";
import { productoMatchesQuery } from "@/lib/productos/token-search";
import { formatFecha } from "@/lib/fecha/asuncion";
import type { Producto, MetodoValuacion } from "@/lib/inventario/types";
import Selector from "@/components/ui/Selector";

/** Miniatura de producto con fallback a un placeholder si no hay imagen o falla. */
/**
 * Input numérico que se puede borrar.
 *
 * Un `<input type="number" value={n}>` controlado con un número no se deja
 * vaciar: al borrar el último dígito React vuelve a escribir el valor y el "1"
 * o el "0" quedan pegados adelante. Acá se mantiene el texto mientras el campo
 * está en edición y recién al salir (o al escribir algo válido) se avisa el
 * número. Vacío se interpreta como `fallback` al salir del campo.
 */
function NumeroEditable({
  value, onChange, min = 0, max, fallback = min, className, suffixEmpty = "",
}: {
  value: number;
  onChange: (n: number) => void;
  min?: number;
  max?: number;
  fallback?: number;
  className?: string;
  suffixEmpty?: string;
}) {
  const [texto, setTexto] = useState<string | null>(null);
  const mostrado = texto ?? (value === 0 && suffixEmpty === "" ? String(value) : String(value));

  function commit(raw: string) {
    if (raw.trim() === "") return;
    let n = Number(raw);
    if (!Number.isFinite(n)) return;
    if (min != null) n = Math.max(min, n);
    if (max != null) n = Math.min(max, n);
    onChange(n);
  }

  return (
    <input
      type="text"
      inputMode="decimal"
      value={mostrado}
      onChange={(e) => {
        const v = e.target.value;
        if (!/^[0-9]*[.,]?[0-9]*$/.test(v)) return;
        setTexto(v);
        commit(v.replace(",", "."));
      }}
      onFocus={(e) => { setTexto(e.target.value); e.target.select(); }}
      onBlur={() => {
        if (texto != null && texto.trim() === "") onChange(fallback);
        setTexto(null);
      }}
      className={className}
    />
  );
}

function ProductoThumb({ url, alt, size = "h-10 w-10" }: { url?: string | null; alt: string; size?: string }) {
  const [err, setErr] = useState(false);
  if (!url || err) {
    return (
      <div className={`flex ${size} shrink-0 items-center justify-center rounded-lg border border-slate-100 bg-slate-50 text-slate-300`}>
        <ImageIcon className="h-4 w-4" />
      </div>
    );
  }
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={url} alt={alt} loading="lazy" onError={() => setErr(true)} className={`${size} shrink-0 rounded-lg border border-slate-100 object-cover`} />;
}

// ── Helpers ────────────────────────────────────────────────────────────────────

function formatGs(valor: number) {
  return `Gs. ${Math.round(valor).toLocaleString("es-PY")}`;
}

/**
 * IVA INCLUIDO: el precio de venta ya contiene el IVA. `total` es precio × cantidad
 * (= total de la línea). El IVA se desglosa desde adentro, NO se suma encima.
 *   EXENTA → 0 · 5% → total - total/1.05 · 10% → total - total/1.10
 */
function calcIva(tipo: TipoIvaVenta, total: number) {
  if (tipo === "EXENTA") return 0;
  if (tipo === "5%")     return total - total / 1.05;
  return total - total / 1.10;
}

/**
 * Precio unitario (Gs.) según el tipo elegido, con fallbacks:
 *  minorista → precio_venta;
 *  mayorista → precio_mayorista (>0) o fallback a precio_venta;
 *  costo     → costo_promedio.
 */
// Niveles de precio calculados sobre el precio de lista.
//  A (minorista)    = precio de lista (precio_venta)
//  B (mayorista)    = lista + 5%
//  C (distribuidor) = lista + 10%
function precioPorTipo(p: Producto, tipo: TipoPrecioVenta, tcVenta?: number | null): number {
  // Un producto con precio en dólares vale el dólar por la cotización de hoy:
  // `precio_venta` guarda el equivalente del último guardado y para cuando se
  // vende puede ser de otro dólar. Los niveles B y C se calculan sobre ese
  // precio ya convertido, no sobre el viejo.
  const lista = precioListaGs(p, tcVenta);
  if (tipo === "mayorista") return Math.round(lista * 1.05);    // B
  if (tipo === "distribuidor") return Math.round(lista * 1.10); // C
  if (tipo === "costo") return p.costo_promedio ?? 0; // histórico: ya no se ofrece en la UI
  return lista; // A
}

/** Tipos de precio ofrecidos en la UI (sin 'costo', que queda solo como histórico). */
/**
 * Descuento vigente de una línea, en porcentaje, deducido del precio de lista.
 * Se calcula en vez de guardarse para no agregar una columna: el precio final
 * sigue siendo el dato que manda.
 */
function descuentoPctDe(item: { precio_venta: number; precio_venta_original?: number | null }): number {
  const base = item.precio_venta_original || item.precio_venta || 0;
  if (base <= 0) return 0;
  const pct = (1 - item.precio_venta / base) * 100;
  return Math.max(0, Math.round(pct * 10) / 10);
}

const TIPOS_PRECIO_UI: TipoPrecioVenta[] = ["minorista", "mayorista", "distribuidor"];

const tipoPrecioLabel: Record<TipoPrecioVenta, string> = {
  minorista: "A (Lista)",
  mayorista: "B (+5%)",
  distribuidor: "C (+10%)",
  costo: "Al costo",
};

// ── Estilos ────────────────────────────────────────────────────────────────────

/** El cobro pasó al modal «Finalizar venta» (estilo JM). */
const COBRO_EN_PANTALLA = false as boolean;

const inputClass =
  "w-full border border-slate-200 rounded-lg px-3 py-2 outline-none focus:ring-2 focus:ring-[#4FAEB2] focus:outline-none bg-white text-sm";
const labelClass = "block text-sm font-medium text-slate-700 mb-1.5";

// ── Sub-componentes ───────────────────────────────────────────────────────────

function SegmentedControl<T extends string>({
  value,
  options,
  onChange,
  disabled,
}: {
  value: T;
  options: { value: T; label: string }[];
  onChange: (v: T) => void;
  disabled?: boolean;
}) {
  return (
    <div className={`flex border border-slate-200 rounded-lg overflow-hidden ${disabled ? "opacity-50 cursor-not-allowed" : ""}`}>
      {options.map((opt) => (
        <button
          key={opt.value}
          type="button"
          disabled={disabled}
          onClick={() => onChange(opt.value)}
          className={`flex-1 py-2 text-sm font-medium transition-colors ${
            value === opt.value
              ? "bg-[#4FAEB2] text-white"
              : "bg-white text-slate-600 hover:bg-slate-50"
          }`}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}

function SectionTitle({ children }: { children: React.ReactNode }) {
  return (
    <p className="text-xs font-semibold text-gray-400 uppercase tracking-widest mb-3">
      {children}
    </p>
  );
}

const ivaLabel: Record<TipoIvaVenta, string> = {
  EXENTA: "Exenta",
  "5%":   "5%",
  "10%":  "10%",
};

// ── Componente principal ───────────────────────────────────────────────────────

/** Forma mínima que el flujo de venta necesita de un cliente recién creado. */
interface ClienteCreado {
  id: string;
  label: string;
  ruc: string | null;
  usa_nota_remision: boolean;
}

export default function NuevaVentaPage() {
  const router = useRouter();

  // ── Estado global ──────────────────────────────────────────────────────────
  const [productos, setProductos]   = useState<Producto[]>([]);
  const [items, setItems]           = useState<LineaVenta[]>([]);
  const [errorLinea, setErrorLinea] = useState<string | null>(null);
  const [errorVenta, setErrorVenta] = useState<string | null>(null);
  // Venta sin stock: faltantes devueltos por el backend + modal de confirmación.
  const [faltantes, setFaltantes] = useState<FaltanteStock[]>([]);
  const [confirmSinStockOpen, setConfirmSinStockOpen] = useState(false);
  // Panel post-venta: tras confirmar, ofrece abrir ticket y (si aplica) nota de remisión.
  const [postVenta, setPostVenta] = useState<{ id: string; numero: string; generaNota: boolean; credito: boolean } | null>(null);
  // Guard anti doble-submit: estado para UI (botón/spinner) + ref para bloqueo síncrono
  // inmediato (React puede tardar en aplicar el estado; el ref corta el segundo disparo ya).
  const [guardando, setGuardando] = useState(false);
  const isSubmittingRef = useRef(false);

  // Facturación de un pedido enviado a Caja (?pedido_id=...). Precarga items + cliente.
  const [pedidoId, setPedidoId] = useState<string | null>(null);
  const [pedidoNumero, setPedidoNumero] = useState<string | null>(null);
  // Pedido del modulo Consulta (?pedido_caja_id=...). Flujo paralelo,
  // independiente del legacy proyectos.
  const [pedidoCajaId, setPedidoCajaId] = useState<string | null>(null);
  const [pedidoCajaTitulo, setPedidoCajaTitulo] = useState<string | null>(null);

  // ── Caja activa (múltiples cajas) ─────────────────────────────────────────
  // La venta se asocia a la caja abierta activa del cajero. Si hay varias, elige.
  const [cajasAbiertas, setCajasAbiertas] = useState<{ id: string; numero_caja: number }[]>([]);

  /**
   * Depósito del que sale la mercadería (script 51).
   *
   * De acá salen DOS cosas: el precio (un depósito puede tener su propio
   * precio para un producto) y el stock que se descuenta. Por eso no es un
   * dato decorativo: elegir mal el depósito cobra otro precio y descuenta de
   * otro lado.
   *
   * Si hay uno solo se elige solo y no se pregunta nada. Si hay varios hay
   * que elegir antes de poder confirmar: adivinar uno sería adivinar de dónde
   * sale la mercadería.
   */
  const [depositos, setDepositos] = useState<{ id: string; nombre: string; codigo: string | null }[]>([]);
  const [depositoId, setDepositoId] = useState("");
  const [cajaActivaId, setCajaActivaId] = useState<string>("");

  // ── Condiciones de la venta ───────────────────────────────────────────────
  // Instancia dedicada: siempre Guaraníes.
  const moneda: MonedaVenta = "GS";

  // Contado / Crédito (campos ya existentes en `ventas`: tipo_venta + plazo_dias).
  const [tipoVenta, setTipoVenta] = useState<TipoVenta>("CONTADO");
  const [plazoDias, setPlazoDias] = useState("");

  // Tipo de documento a emitir. Solo relevante si la empresa está en modo 'sifen':
  //  - "factura": activa el puente venta→factura. Al confirmar, redirige a
  //    /facturas/[id]?auto=1 (arranca el pipeline SIFEN).
  //  - "ticket": registra la venta e imprime el comprobante, sin factura ERP.
  // Default "ticket" para NO cambiar el comportamiento actual por accidente.
  const [tipoDocumento, setTipoDocumento] = useState<"factura" | "ticket">("ticket");
  // La empresa emite factura electrónica (modo 'sifen'). Se resuelve al montar;
  // si es false, el selector de documento ni se muestra (flujo actual intacto).
  const [modoSifen, setModoSifen] = useState(false);
  /**
   * AUTOIMPRESOR: factura impresa desde el sistema con timbrado de la SET.
   * Se ofrece "Factura" en Caja cuando el modo de facturación es autoimpresor
   * o el autoimpresor está activo. Al confirmar se toma el próximo número del
   * timbrado y se imprime la factura (original y duplicado).
   */
  const [modoAutoimpresor, setModoAutoimpresor] = useState(false);

  // Cliente (opcional). Si se selecciona, se envía cliente_id al crear la venta.
  type ClienteLite = {
    id: string; label: string; ruc: string | null; telefono: string | null; usa_nota_remision: boolean;
    /** Minorista, mayorista o distribuidor: el único precio que se le ofrece. */
    nivel_precio?: "minorista" | "mayorista" | "distribuidor";
  };
  const [clientes, setClientes] = useState<ClienteLite[]>([]);
  const [clienteId, setClienteId] = useState("");
  // Comentario opcional de la venta.
  const [comentarioVenta, setComentarioVenta] = useState("");
  const [clienteQuery, setClienteQuery] = useState("");
  const [clienteOpen, setClienteOpen] = useState(false);
  const clienteContainerRef = useRef<HTMLDivElement>(null);
  // Nota de remisión: activada si el cliente la usa; toggle manual solo con cliente.
  const [generaNotaRemision, setGeneraNotaRemision] = useState(false);

  // Modal de alta rápida de cliente (crea en el módulo Clientes + lo selecciona).
  const [showCrearCliente, setShowCrearCliente] = useState(false);

  function handleClienteCreado(c: ClienteCreado) {
    const lite: ClienteLite = { ...c, telefono: null };
    setClientes((prev) => [lite, ...prev.filter((x) => x.id !== c.id)]);
    setClienteId(c.id);
    setClienteQuery("");
    setGeneraNotaRemision(c.usa_nota_remision);
    setShowCrearCliente(false);
  }

  // ── Cobro (solo CONTADO, no se persiste — solo ayuda al cajero) ───────────
  const [montoRecibido, setMontoRecibido] = useState("");
  /** Transferencia menor al total: lo que se completa en efectivo. */
  const [efectivoComplemento, setEfectivoComplemento] = useState("");
  /**
   * SOBRANTE / FALTANTE DE LA VENTA. Si el cliente paga en efectivo de más y no
   * se le da el vuelto (o paga de menos y se acepta), esa diferencia queda
   * registrada como un ajuste de caja: suma o resta al efectivo esperado y se
   * ve en Caja → "Sobrantes y faltantes".
   */
  const [registrarDiferencia, setRegistrarDiferencia] = useState(false);
  const [metodoPago, setMetodoPago] = useState<MetodoPago>("efectivo");

  // ── Pago mixto (contado con varios metodos) ───────────────────────────────
  type PagoMixtoLinea = {
    metodo: "efectivo" | "transferencia" | "tarjeta" | "cheque";
    monto: string;
    entidad_id: string;
    referencia: string;
    titular: string;
  };
  const [pagoMixto, setPagoMixto] = useState(false);
  const [pagosMixto, setPagosMixto] = useState<PagoMixtoLinea[]>([
    { metodo: "efectivo", monto: "", entidad_id: "", referencia: "", titular: "" },
    { metodo: "transferencia", monto: "", entidad_id: "", referencia: "", titular: "" },
  ]);

  // ── Detalle de cobro (conciliación bancaria) ──────────────────────────────
  const [entidades, setEntidades] = useState<{ id: string; codigo: string | null; nombre: string; tipo: string | null }[]>([]);
  const [pagoEntidadId, setPagoEntidadId] = useState("");
  const [pagoReferencia, setPagoReferencia] = useState("");
  const [pagoTitular, setPagoTitular] = useState("");
  const [pagoObservacion] = useState("");
  // Modal de cobro (transferencia / tarjeta) + buscador de entidad.
  const [cobroModalOpen, setCobroModalOpen] = useState(false);
  const [entidadQuery, setEntidadQuery] = useState("");

  // ── Combobox de producto (búsqueda server-side por tokens sobre todo el catálogo) ──
  const [comboQuery,     setComboQuery]     = useState("");
  const [comboOpen,      setComboOpen]      = useState(false);
  const [comboHighlight, setComboHighlight] = useState(-1);
  const [comboHits,      setComboHits]      = useState<Producto[]>([]);
  const [comboBuscando,  setComboBuscando]  = useState(false);
  const [comboCategoriaId, setComboCategoriaId] = useState<string>("");
  const [categorias,     setCategorias]     = useState<{ id: string; nombre: string; descuento_pct: number }[]>([]);
  /** Cotización de venta del día, para los productos con precio en dólares. */
  const [tcVenta, setTcVenta] = useState<number | null>(null);
  /** Desde cuándo rige esa cotización: una de hace diez días no es "la de hoy". */
  const [tcDesde, setTcDesde] = useState<string | null>(null);

  /**
   * El crédito del cliente elegido: cuánto puede deber, cuánto debe ya y qué
   * plazo tiene acordado. Se pide al elegirlo, para poder avisar mientras se
   * arma la venta y no al confirmarla, que es enterarse tarde.
   */
  /**
   * Anticipo del cliente (punto 5.6).
   *
   * `saldo` es lo que el cliente tiene a favor en esta sucursal; `usar` es
   * cuánto de eso se aplica a ESTA venta. Se separan porque el cajero puede
   * querer usar una parte y dejar el resto a cuenta.
   */
  const [anticipoSaldo, setAnticipoSaldo] = useState(0);
  const [anticipoAviso, setAnticipoAviso] = useState<string | null>(null);
  const [anticipoUsar, setAnticipoUsar] = useState("");
  /** Para no volver a cargarlo solo si la cajera lo sacó a propósito. */
  const anticipoAutocargado = useRef(false);

  const [credito, setCredito] = useState<{
    limite: number | null; dias: number | null; deuda: number; disponible: number | null;
    /** Condición de la ficha del cliente: si está, la venta la toma fija. */
    condicion?: "CONTADO" | "CREDITO" | null;
  } | null>(null);
  /** Para volver a leer el crédito después de editar el cliente. */
  const [creditoRecarga, setCreditoRecarga] = useState(0);
  const comboInputRef    = useRef<HTMLInputElement>(null);
  const comboContainerRef = useRef<HTMLDivElement>(null);
  const comboTimerRef    = useRef<ReturnType<typeof setTimeout> | null>(null);

  // ── Modal buscador (F3) ────────────────────────────────────────────────────
  const [pickerOpen, setPickerOpen] = useState(false);

  function pickerToProducto(p: ProductoPickerItem): Producto {
    return {
      id: p.id,
      nombre: p.nombre,
      sku: p.sku,
      precio_venta: p.precio_venta,
      precio_mayorista: p.precio_mayorista ?? null,
      precio_distribuidor: p.precio_distribuidor ?? null,
      stock_actual: p.stock_actual,
      unidad_medida: p.unidad_medida,
      costo_promedio: p.costo_promedio ?? 0,
      stock_minimo: 0,
      metodo_valuacion: "CPP",
      codigo_barras: p.codigo_barras,
      codigo_barras_interno: p.codigo_barras_interno,
      imagen_path: null,
      imagen_url: p.imagen_url,
    };
  }

  /**
   * Agregado directo desde el modal: arma la LineaVenta usando la misma
   * logica que handleAgregarLinea pero con datos del modal, sin pasar
   * por el form inline. Mantiene el modal abierto si todo OK.
   */
  function handleAgregarDesdePicker(payload: AgregarVentaPayload): boolean {
    const {
      producto: p,
      cantidad,
      precio_input,
      iva,
      tipo_precio,
    } = payload;
    // El modal buscador prellena el precio de lista y deja cambiarlo. El
    // descuento del artículo o del rubro NO se aplica acá: es un tope, no un
    // precio, y se usa en el campo de descuento de la línea.
    const listaPicker = precioPorTipo(pickerToProducto(p), tipo_precio, tcVenta);
    const usaPrecioDeLista = Math.round(precio_input) === Math.round(listaPicker);
    const precioPyg = usaPrecioDeLista ? listaPicker : precio_input;
    const precioOriginal = usaPrecioDeLista ? listaPicker : precio_input;
    // Verificar stock vs lo ya cargado SOLO si el producto controla stock.
    // Venta sin stock (Fase 5): NO se bloquea por falta de stock al agregar; la
    // confirmación se pide al registrar la venta. El Menú (controla_stock=false) tampoco valida.
    // IVA incluido: el total de la línea es precio × cantidad; el IVA se desglosa
    // desde adentro y el subtotal (base imponible) = total − IVA.
    const totalLinea = cantidad * precioPyg;
    const montoIva = calcIva(iva, totalLinea);
    const subtotal = totalLinea - montoIva;

    // Asegurar que el producto este en el array local (para que stock_actual
    // se conozca en validaciones posteriores del form inline).
    const prodLocal = pickerToProducto(p);
    setProductos((prev) => (prev.find((x) => x.id === prodLocal.id) ? prev : [...prev, prodLocal]));

    setItems((prev) => [
      ...prev,
      {
        producto_id: p.id,
        producto_nombre: p.nombre,
        sku: p.sku,
        cantidad,
        precio_venta_original: precioOriginal,
        precio_venta: precioPyg,
        tipo_iva: iva,
        tipo_precio,
        subtotal,
        monto_iva: montoIva,
        total_linea: totalLinea,
      },
    ]);
    setErrorVenta(null);
    return true;
  }

  useEffect(() => {
    let cancelled = false;
    fetchWithSupabaseSession("/api/inventario/ubicaciones", { cache: "no-store" })
      .then((r) => r.json())
      .then((j) => {
        if (cancelled || !j?.success) return;
        const list = ((j.data?.ubicaciones ?? []) as Array<{ id: string; nombre: string; codigo: string | null }>)
          .map((u) => ({ id: String(u.id), nombre: String(u.nombre ?? ""), codigo: u.codigo ?? null }));
        setDepositos(list);
        if (list.length === 1) setDepositoId(list[0]!.id);
      })
      .catch(() => { /* sin depósitos se trabaja como antes: precio y stock del producto */ });
    return () => { cancelled = true; };
  }, []);

  /**
   * El catálogo se vuelve a pedir cuando cambia el depósito.
   *
   * El precio y el stock que se usan en toda la pantalla vienen resueltos del
   * servidor para ESE depósito, así que los niveles B y C, los márgenes y el
   * control de stock siguen funcionando sin tocar nada más.
   */
  useEffect(() => {
    let cancelled = false;
    getProductos(depositoId || null).then((data) => {
      if (!cancelled) setProductos(data);
    });
    return () => { cancelled = true; };
  }, [depositoId]);

  // Modo de facturación de la empresa. Si es 'sifen', mostramos el selector
  // Factura|Ticket y por defecto proponemos "Factura". En cualquier otro modo,
  // el selector no se muestra y la venta sigue el flujo de ticket actual.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetchWithSupabaseSession("/api/configuracion/facturacion-modo", { cache: "no-store" });
        const json = (await res.json()) as { success?: boolean; data?: { facturacion_modo?: { modo?: string } } };
        const esSifen = res.ok && json.success === true && json.data?.facturacion_modo?.modo === "sifen";
        if (!cancelled && esSifen) {
          setModoSifen(true);
          setTipoDocumento("factura");
          return;
        }
        const modoAuto = res.ok && json.success === true && json.data?.facturacion_modo?.modo === "autoimpresor";
        let activo = modoAuto;
        if (!activo) {
          const ra = await fetchWithSupabaseSession("/api/configuracion/autoimpresor", { cache: "no-store" });
          const ja = (await ra.json().catch(() => null)) as { data?: { autoimpresor?: { activo?: boolean } } } | null;
          activo = ja?.data?.autoimpresor?.activo === true;
        }
        if (!cancelled && activo) {
          setModoAutoimpresor(true);
          setTipoDocumento("factura");
        }
      } catch {
        /* best-effort: si falla, queda en modo ticket (comportamiento actual). */
      }
    })();
    return () => { cancelled = true; };
  }, []);

  // Presupuesto asociado (?presupuesto_id=...) — se marca convertido al confirmar la venta.
  const [presupuestoId, setPresupuestoId] = useState<string | null>(null);
  const [presupuestoNumero, setPresupuestoNumero] = useState<string | null>(null);
  /**
   * El presupuesto que se está cobrando, ¿tiene stock para entregarse?
   *
   * Se vuelve a preguntar acá aunque el envío a caja ya lo haya validado: el
   * presupuesto pudo mandarse ayer y la mercadería haberse vendido hoy por
   * mostrador. Lo que valía al mandarlo no vale necesariamente al cobrarlo.
   *
   * `null` es "todavía no se sabe" y no bloquea nada: un cobro frenado
   * mientras carga una consulta es un cobro frenado por nosotros.
   */
  const [presuSinStock, setPresuSinStock] = useState<string | null>(null);

  // Precarga al cobrar un presupuesto aprobado (?presupuesto_id=...).
  useEffect(() => {
    let cancelled = false;
    let pid: string | null = null;
    try { pid = new URLSearchParams(window.location.search).get("presupuesto_id"); } catch { pid = null; }
    if (!pid) return;
    setPresupuestoId(pid);
    (async () => {
      try {
        const res = await fetch(`/api/presupuestos/${pid}`, { credentials: "include", cache: "no-store" });
        const j = await res.json();
        const presu = j?.data?.presupuesto as Record<string, unknown> | undefined;
        const items = j?.data?.items as Record<string, unknown>[] | undefined;
        if (cancelled || !presu || !items) return;
        setPresupuestoNumero(typeof presu.numero_control === "string" ? presu.numero_control : null);

        // ¿Alcanza el stock para entregarlo? La misma cuenta que bloqueó el
        // envío a caja, repetida al cobrar porque el stock se mueve solo.
        void fetch(`/api/presupuestos/${pid}/stock`, { credentials: "include", cache: "no-store" })
          .then((r) => r.json())
          .then((js) => {
            if (cancelled || !js?.success) return;
            setPresuSinStock(js.data?.facturable === false ? (js.data?.aviso ?? "Falta stock para entregar este presupuesto.") : null);
          })
          .catch(() => { /* sin el dato no se bloquea: ver el comentario del estado */ });
        // Las líneas escritas a mano (sin producto del inventario) también
        // vienen: antes se descartaban y el cobro salía de menos. Viajan como
        // "manual:<n>" y el servidor las vende con el producto genérico
        // "ÍTEM A MANO", conservando su descripción.
        const lineas: LineaVenta[] = items
          .filter((it) => (it.producto_id || String(it.producto_nombre ?? "").trim()) && (Number(it.cantidad) || 0) > 0)
          .map((it, n) => {
            const cantidad = Number(it.cantidad) || 0;
            const precio = Number(it.precio_unitario) || 0;
            const ivaRaw = String(it.iva_tipo ?? "10%");
            const iva: TipoIvaVenta = ivaRaw === "5%" ? "5%" : ivaRaw === "EXENTA" ? "EXENTA" : "10%";
            const totalLinea = cantidad * precio;
            const montoIva = calcIva(iva, totalLinea);
            const subtotal = totalLinea - montoIva;
            return {
              producto_id: it.producto_id ? String(it.producto_id) : `manual:${n}`,
              producto_nombre: typeof it.producto_nombre === "string" ? it.producto_nombre : "",
              sku: it.producto_id ? (typeof it.sku === "string" ? it.sku : "") : "A MANO",
              cantidad,
              precio_venta_original: precio,
              precio_venta: precio,
              tipo_iva: iva,
              tipo_precio: "minorista" as TipoPrecioVenta,
              subtotal,
              monto_iva: montoIva,
              total_linea: totalLinea,
            };
          });
        if (!cancelled && lineas.length) setItems(lineas);
        if (!cancelled && presu.cliente_id) {
          const cid = String(presu.cliente_id);
          setClienteId(cid);
          // El cliente puede no venir en la primera página del listado: se trae
          // su ficha para que quede seleccionado de verdad y no solo escrito.
          try {
            const rc = await fetch(`/api/clientes/${cid}`, { credentials: "include", cache: "no-store" });
            const jc = await rc.json().catch(() => null);
            const c = (jc?.data?.cliente ?? jc?.data ?? null) as Record<string, unknown> | null;
            if (!cancelled && c) {
              const t = (v: unknown) => (typeof v === "string" ? v.trim() : "");
              const lite: ClienteLite = {
                id: cid,
                label: t(c.empresa) || t(c.nombre_contacto) || t(c.nombre) || String(presu.cliente_nombre ?? "Cliente"),
                ruc: t(c.ruc) || null,
                telefono: t(c.telefono) || null,
                usa_nota_remision: c.usa_nota_remision === true,
                nivel_precio: c.nivel_precio === "mayorista" || c.nivel_precio === "distribuidor" ? c.nivel_precio : "minorista",
              };
              setClientes((prev) => [lite, ...prev.filter((x) => x.id !== cid)]);
              setGeneraNotaRemision(lite.usa_nota_remision);
            }
          } catch { /* sin la ficha queda el nombre del presupuesto */ }
        }
        // Nombre del cliente en el input (aunque el id no venga en la primer pagina de /api/clientes,
        // o aunque el presupuesto se haya guardado con nombre libre sin id).
        if (!cancelled && typeof presu.cliente_nombre === "string" && presu.cliente_nombre.trim()) {
          setClienteQuery(presu.cliente_nombre.trim());
        }
      } catch { /* silencioso */ }
    })();
    return () => { cancelled = true; };
  }, []);

  // Precarga al facturar un pedido (Caja): lee ?pedido_id=, trae el pedido y carga sus
  // items + cliente en el carrito. NO crea nada acá; la venta se genera al confirmar.
  useEffect(() => {
    let cancelled = false;
    let pid: string | null = null;
    try {
      pid = new URLSearchParams(window.location.search).get("pedido_id");
    } catch { pid = null; }
    if (!pid) return;
    setPedidoId(pid);
    (async () => {
      try {
        const res = await fetch(`/api/proyectos/${pid}`, { credentials: "include", cache: "no-store" });
        const j = await res.json();
        if (cancelled || !j?.success || !j.data?.proyecto) return;
        const p = j.data.proyecto as { brief_data?: unknown; cliente_id?: string | null; metadata?: unknown };
        const brief = (p.brief_data && typeof p.brief_data === "object" && !Array.isArray(p.brief_data))
          ? (p.brief_data as Record<string, unknown>) : {};
        const meta = (p.metadata && typeof p.metadata === "object" && !Array.isArray(p.metadata))
          ? (p.metadata as Record<string, unknown>) : {};
        setPedidoNumero(
          (typeof brief.numero_control === "string" && brief.numero_control) ||
          (typeof brief.numero_presupuesto === "string" && brief.numero_presupuesto) ||
          (typeof meta.numero_presupuesto === "string" && meta.numero_presupuesto) || null
        );
        const itemsRaw = Array.isArray(brief.items) ? (brief.items as Record<string, unknown>[]) : [];
        const lineas: LineaVenta[] = itemsRaw
          .filter((it) => it.producto_id && (Number(it.cantidad) || 0) > 0)
          .map((it) => {
            const cantidad = Number(it.cantidad) || 0;
            const precio = Number(it.precio_venta) || 0;
            const iva: TipoIvaVenta = "10%";
            // IVA incluido: total de línea = precio × cantidad; IVA desglosado desde adentro.
            const totalLinea = cantidad * precio;
            const montoIva = calcIva(iva, totalLinea);
            const subtotal = totalLinea - montoIva;
            return {
              producto_id: String(it.producto_id),
              producto_nombre: typeof it.producto_nombre === "string" ? it.producto_nombre : "",
              sku: typeof it.sku === "string" ? it.sku : "",
              cantidad,
              precio_venta_original: precio,
              precio_venta: precio,
              tipo_iva: iva,
              tipo_precio: "minorista" as TipoPrecioVenta,
              subtotal,
              monto_iva: montoIva,
              total_linea: totalLinea,
            };
          });
        if (!cancelled && lineas.length) setItems(lineas);
        if (!cancelled && p.cliente_id) setClienteId(String(p.cliente_id));
        const nombreLibre = typeof brief.cliente_nombre === "string" ? brief.cliente_nombre : "";
        if (!cancelled && nombreLibre.trim()) setClienteQuery(nombreLibre.trim());
      } catch { /* el aviso seguirá visible; el cajero puede cargar manualmente */ }
    })();
    return () => { cancelled = true; };
  }, []);

  // Precarga al cobrar un pedido del modulo Consulta (?pedido_caja_id=...):
  // trae el pedido y carga sus items + cliente en el carrito.
  useEffect(() => {
    let cancelled = false;
    let pid: string | null = null;
    try {
      pid = new URLSearchParams(window.location.search).get("pedido_caja_id");
    } catch { pid = null; }
    if (!pid) return;
    setPedidoCajaId(pid);
    (async () => {
      try {
        const res = await fetch(`/api/pedidos-caja/${pid}`, {
          credentials: "include",
          cache: "no-store",
        });
        const j = await res.json();
        if (cancelled || !j?.success || !j.data?.pedido) return;
        const p = j.data.pedido as {
          titulo: string;
          cliente_id?: string | null;
          cliente_nombre?: string | null;
          items: Array<{
            producto_id: string;
            producto_nombre: string;
            sku: string | null;
            cantidad: number;
            precio_venta: number;
            tipo_precio?: "minorista" | "mayorista" | "distribuidor";
            tipo_iva?: "EXENTA" | "5%" | "10%";
          }>;
        };
        setPedidoCajaTitulo(p.titulo);
        const lineas: LineaVenta[] = (p.items ?? [])
          .filter((it) => it.producto_id && (Number(it.cantidad) || 0) > 0)
          .map((it) => {
            const cantidad = Number(it.cantidad) || 0;
            const precio = Number(it.precio_venta) || 0;
            // IVA del pedido si vino; default 10% para items legacy.
            const iva: TipoIvaVenta =
              it.tipo_iva === "EXENTA" || it.tipo_iva === "5%" || it.tipo_iva === "10%"
                ? it.tipo_iva
                : "10%";
            const totalLinea = cantidad * precio;
            const montoIva = calcIva(iva, totalLinea);
            const subtotal = totalLinea - montoIva;
            return {
              producto_id: String(it.producto_id),
              producto_nombre: it.producto_nombre,
              sku: it.sku ?? "",
              cantidad,
              precio_venta_original: precio,
              precio_venta: precio,
              tipo_iva: iva,
              tipo_precio: (it.tipo_precio ?? "minorista") as TipoPrecioVenta,
              subtotal,
              monto_iva: montoIva,
              total_linea: totalLinea,
            };
          });
        if (!cancelled && lineas.length) setItems(lineas);
        if (!cancelled && p.cliente_id) setClienteId(String(p.cliente_id));
        if (!cancelled && p.cliente_nombre && p.cliente_nombre.trim()) {
          setClienteQuery(p.cliente_nombre.trim());
        }
      } catch { /* fallback: el cajero carga manualmente */ }
    })();
    return () => { cancelled = true; };
  }, []);

  // Cargar entidades bancarias (caja/banco/tarjeta/billetera) para el detalle de cobro.
  useEffect(() => {
    let cancelled = false;
    fetch("/api/entidades-bancarias", { credentials: "include", cache: "no-store" })
      .then((r) => r.json())
      .then((j) => { if (!cancelled && j?.success) setEntidades(j.data?.entidades ?? []); })
      .catch(() => { /* no bloquea la venta si falla */ });
    return () => { cancelled = true; };
  }, []);

  // Cargar clientes (buscador opcional de cliente en la venta).
  useEffect(() => {
    let cancelled = false;
    fetch("/api/clientes", { credentials: "include", cache: "no-store" })
      .then((r) => r.json())
      .then((j) => {
        if (cancelled || !j?.success || !Array.isArray(j.data)) return;
        const s = (v: unknown) => (typeof v === "string" ? v.trim() : "");
        const lite: ClienteLite[] = (j.data as Record<string, unknown>[]).map((r) => ({
          id: String(r.id),
          label: s(r.empresa) || s(r.nombre_contacto) || s(r.nombre) || "Cliente",
          ruc: s(r.ruc) || null,
          telefono: s(r.telefono) || null,
          usa_nota_remision: r.usa_nota_remision === true,
          nivel_precio: r.nivel_precio === "mayorista" || r.nivel_precio === "distribuidor" ? r.nivel_precio : "minorista",
        }));
        // Se conservan los que ya se agregaron a mano (el cliente del presupuesto).
        setClientes((prev) => [...prev.filter((x) => !lite.some((l) => l.id === x.id)), ...lite]);
      })
      .catch(() => { /* el buscador de cliente es opcional, no bloquea la venta */ });
    return () => { cancelled = true; };
  }, []);

  // UX rápida: al entrar, enfocar el autocompletar para empezar a cargar de una
  // (sin abrir modales). El "Buscador avanzado" (picker) queda a un clic.
  useEffect(() => {
    const t = setTimeout(() => comboInputRef.current?.focus(), 120);
    return () => clearTimeout(t);
  }, []);

  useEffect(() => {
    if (!clienteId) { setCredito(null); return; }
    let cancel = false;
    fetchWithSupabaseSession(`/api/clientes/${clienteId}/credito`, { cache: "no-store" })
      .then((r) => r.json())
      .then((j) => {
        if (cancel) return;
        setCredito(j?.success ? (j.data?.credito ?? null) : null);
      })
      .catch(() => { if (!cancel) setCredito(null); });
    return () => { cancel = true; };
  }, [clienteId, creditoRecarga]);

  /**
   * Condición y plazo FIJOS según el cliente (pedido del cliente): si su ficha
   * dice Contado o Crédito, la venta va así, y a crédito con los días
   * acordados. Se cambian desde «Editar datos del cliente», no en la venta.
   */
  const condicionFija = clienteId ? (credito?.condicion ?? null) : null;
  const plazoFijo = condicionFija === "CREDITO" && credito?.dias != null;
  useEffect(() => {
    if (!condicionFija) return;
    if (condicionFija === "CREDITO") {
      setTipoVenta("CREDITO");
      setPagoMixto(false);
      if (credito?.dias != null) setPlazoDias(String(credito.dias));
      else setPlazoDias((p) => p || "30");
    } else {
      setTipoVenta("CONTADO");
      setPlazoDias("");
    }
  }, [condicionFija, credito?.dias]);

  /**
   * Al elegir el cliente se pregunta si dejó algo a cuenta.
   *
   * La pregunta "¿este señor tiene anticipo?" se hacía yendo a otra pantalla,
   * con el cliente esperando, así que en la práctica no se hacía: el anticipo
   * quedaba sin usar y el cliente pagaba dos veces la misma mercadería.
   */
  useEffect(() => {
    // Cambió el cliente: el autocargado se vuelve a armar. Sin esto, la cajera
    // que abre un presupuesto y después corrige el cliente se queda sin el
    // anticipo del cliente nuevo, porque el efecto de abajo ya se dio por
    // cumplido con el anterior.
    anticipoAutocargado.current = false;
    if (!clienteId) {
      setAnticipoSaldo(0);
      setAnticipoUsar("");
      setAnticipoAviso(null);
      return;
    }
    let cancel = false;
    fetchWithSupabaseSession(`/api/anticipos/disponibles?cliente=${encodeURIComponent(clienteId)}`, { cache: "no-store" })
      .then((r) => r.json())
      .then((j) => {
        if (cancel) return;
        const saldo = Number(j?.data?.saldo);
        setAnticipoSaldo(j?.success && Number.isFinite(saldo) ? saldo : 0);
        setAnticipoAviso(typeof j?.data?.aviso === "string" ? j.data.aviso : null);
        // Al cambiar de cliente, lo tipeado para el anterior no vale más.
        setAnticipoUsar("");
      })
      .catch(() => {
        if (!cancel) { setAnticipoSaldo(0); setAnticipoUsar(""); setAnticipoAviso(null); }
      });
    return () => { cancel = true; };
  }, [clienteId]);

  // El anticipo baja lo que entra hoy al cajón; en una venta a crédito hoy no
  // entra nada, así que no aplica (el camino es un cobro con el anticipo).
  useEffect(() => {
    if (tipoVenta === "CREDITO" && anticipoUsar !== "") setAnticipoUsar("");
  }, [tipoVenta, anticipoUsar]);

  /**
   * Cobrando un presupuesto, el anticipo se aplica SOLO.
   *
   * ── POR QUÉ ACÁ SÍ Y EN UNA VENTA DE MOSTRADOR NO ─────────────────────
   *   El anticipo de un presupuesto se dejó justamente para esa mercadería:
   *   está escrito en las condiciones que el cliente firmó ("anticipo del X%
   *   y saldo al retirar"). Cuando la cajera estira el presupuesto, hacerle
   *   buscar el anticipo y tipear el monto es pedirle que se acuerde de algo
   *   que el sistema ya sabe — y si se olvida, le cobra al cliente dos veces
   *   la misma seña.
   *
   *   En una venta de mostrador no se toca: ahí el cliente puede querer dejar
   *   su saldo a favor para otra compra, y esa decisión es suya.
   *
   * ── HASTA DÓNDE ───────────────────────────────────────────────────────
   *   Se aplica lo que alcance: si el anticipo es menor que la venta, se usa
   *   entero y el resto se cobra; si es mayor, se usa solo hasta el total y
   *   LO QUE SOBRA LE QUEDA AL CLIENTE a favor, no se pierde.
   */
  useEffect(() => {
    if (anticipoAutocargado.current) return;
    if (!presupuestoId && !pedidoId) return;
    if (tipoVenta !== "CONTADO") return;
    // Espera a tener las dos puntas: el saldo del cliente y el total cargado.
    // El total se calcula acá y no se toma de `totalGeneral`: esa constante se
    // declara más abajo en el archivo y este efecto corre antes.
    const total = items.reduce((acc, i) => acc + i.total_linea, 0);
    if (anticipoSaldo <= 0 || total <= 0) return;
    if (anticipoUsar.trim() !== "") return;
    anticipoAutocargado.current = true;
    setAnticipoUsar(String(Math.min(Math.round(anticipoSaldo), Math.round(total))));
  }, [presupuestoId, pedidoId, tipoVenta, anticipoSaldo, items, anticipoUsar]);

  // El plazo acordado se propone solo. Que el que atiende tenga que acordarse
  // de que a este cliente son 15 días y al otro 30 es pedirle que haga de
  // memoria lo que el sistema ya sabe.
  useEffect(() => {
    if (tipoVenta !== "CREDITO") return;
    if (credito?.dias == null) return;
    if (plazoDias.trim() !== "") return;
    setPlazoDias(String(credito.dias));
    // Solo al elegir cliente o al pasar a crédito; si después lo cambian a
    // mano, se respeta.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [credito, tipoVenta]);

  /**
   * Cuando llega la cotización, se recalculan las líneas que ya estaban.
   *
   * La cotización se pide al abrir la pantalla y tarda su momento. En ese rato
   * se puede agregar un producto con precio en dólares, y sin cotización cae a
   * su último precio en guaraníes conocido. Después llegaba el dato, el cartel
   * de la línea decía "US$ 5,00 × 6.400 = Gs. 32.000" y el precio cobrado
   * seguía siendo el viejo: dos números distintos en la misma fila.
   *
   * Se respeta el descuento que tuviera la línea, y no se toca ninguna cuyo
   * precio haya sido escrito a mano: esa decisión es del vendedor.
   */
  const tcAplicadoRef = useRef(false);
  useEffect(() => {
    if (!tcVenta || tcAplicadoRef.current) return;
    tcAplicadoRef.current = true;
    setItems((prev) => prev.map((it) => {
      const prod = productos.find((x) => x.id === it.producto_id);
      if (!prod || !precioEnDolares(prod)) return it;
      const listaNueva = precioPorTipo(prod, it.tipo_precio ?? "minorista", tcVenta);
      if (listaNueva <= 0 || listaNueva === it.precio_venta_original) return it;
      const pct = descuentoPctDe(it);
      return recomputeLinea({
        ...it,
        precio_venta_original: listaNueva,
        precio_venta: Math.round(listaNueva * (1 - pct / 100)),
      });
    }));
  }, [tcVenta, productos]);

  /**
   * Presupuestos que el vendedor mandó a cobrar y todavía nadie cobró.
   *
   * Antes el vendedor aprobaba y tenía que avisarle al cajero de palabra; si
   * no se cruzaban, el presupuesto quedaba esperando sin que nadie supiera.
   * Acá aparecen solos, con un clic para cargarlos.
   */
  const [colaCaja, setColaCaja] = useState<
    { id: string; numero_control: string; cliente_nombre: string; total: number; enviado_a_caja_por: string | null }[]
  >([]);

  useEffect(() => {
    // Si ya se está facturando algo, el aviso estorba más de lo que ayuda.
    if (items.length > 0) return;
    let cancel = false;
    // Se vuelve a pedir cada 15 segundos: antes se pedía una sola vez al abrir
    // la caja y lo que el vendedor mandaba después no aparecía hasta recargar.
    const pedir = () => fetchWithSupabaseSession("/api/presupuestos?cola_caja=1", { cache: "no-store" })
      .then((r) => r.json())
      .then((j) => {
        if (cancel || !j?.success) return;
        const filas = (j.data?.presupuestos ?? []) as Record<string, unknown>[];
        setColaCaja(
          filas.map((p) => ({
            id: String(p.id),
            numero_control: String(p.numero_control ?? ""),
            cliente_nombre: String(p.cliente_nombre ?? "Cliente"),
            total: Number(p.total) || 0,
            enviado_a_caja_por: typeof p.enviado_a_caja_por === "string" ? p.enviado_a_caja_por : null,
          }))
        );
      })
      .catch(() => { /* el aviso es de cortesía: si falla, no molesta */ });
    void pedir();
    const intervalo = window.setInterval(() => { void pedir(); }, 15_000);
    return () => { cancel = true; window.clearInterval(intervalo); };
  }, [items.length]);

  /**
   * El precio que le corresponde al cliente por su rubro.
   *
   * La política de cada rubro es un porcentaje sobre el precio de lista
   * (MAYORISTA -8%), cargado una sola vez en Configuración → Rubros de
   * cliente. Si además hay un precio negociado para ese producto puntual, ese
   * precio gana: es la excepción.
   *
   * Se pide al servidor y no se calcula acá porque el precio de lista y las
   * excepciones son datos de la base: si el navegador los decidiera,
   * cualquiera podría cobrarse un descuento disfrazado de precio de rubro.
   */
  type PrecioRubro = {
    precio: number;
    precio_lista: number;
    fuente: "excepcion_producto" | "ajuste_rubro" | "lista";
    categoria_nombre: string | null;
    ajuste_pct: number | null;
  };
  const [preciosRubro, setPreciosRubro] = useState<Record<string, PrecioRubro>>({});

  // Los productos de la venta, estables como texto: sin esto el efecto se
  // volvería a disparar en cada render porque el array es nuevo cada vez.
  const idsEnVenta = useMemo(
    () => [...new Set(items.map((i) => i.producto_id).filter((id) => id && !id.startsWith("manual:")))].sort().join(","),
    [items]
  );

  // El cliente anterior, para distinguir "nunca hubo cliente" (una venta recién
  // abierta, o traída de un presupuesto) de "le sacaron el cliente", que son
  // dos cosas distintas: en el segundo caso hay que volver al precio de lista.
  const clienteAnteriorRef = useRef<string>("");

  useEffect(() => {
    const previo = clienteAnteriorRef.current;
    clienteAnteriorRef.current = clienteId;
    const ids = idsEnVenta ? idsEnVenta.split(",") : [];

    if (!clienteId) {
      setPreciosRubro({});
      // Se le sacó el cliente a una venta que tenía precio de rubro: las
      // líneas vuelven a lista, con el descuento que tuvieran encima.
      if (previo && ids.length > 0) {
        setItems((prev) => prev.map((it) => {
          const prod = productos.find((x) => x.id === it.producto_id);
          if (!prod) return it;
          const lista = precioPorTipo(prod, it.tipo_precio ?? "minorista", tcVenta);
          if (lista <= 0 || lista === it.precio_venta_original) return it;
          const pct = descuentoPctDe(it);
          return recomputeLinea({
            ...it,
            precio_venta_original: lista,
            precio_venta: Math.round(lista * (1 - pct / 100)),
          });
        }));
      }
      return;
    }
    if (ids.length === 0) { setPreciosRubro({}); return; }
    let cancel = false;
    fetchWithSupabaseSession("/api/productos/precios-para-cliente", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cliente_id: clienteId, producto_ids: ids }),
    })
      .then((r) => r.json())
      .then((j) => {
        if (cancel || !j?.success) return;
        const mapa: Record<string, PrecioRubro> = {};
        for (const row of (j.data?.precios ?? []) as (PrecioRubro & { producto_id: string })[]) {
          mapa[row.producto_id] = row;
        }
        setPreciosRubro(mapa);
      })
      .catch(() => { /* silencioso: queda el precio de lista */ });
    return () => { cancel = true; };
  }, [clienteId, idsEnVenta]);

  /**
   * Lleva el precio del rubro a las líneas ya cargadas.
   *
   * Se respeta el descuento que tuviera la línea: el porcentaje del rubro
   * cambia el precio de lista, no borra lo que el vendedor negoció encima.
   */
  useEffect(() => {
    if (Object.keys(preciosRubro).length === 0) return;
    setItems((prev) => {
      let cambio = false;
      const next = prev.map((it) => {
        const r = preciosRubro[it.producto_id];
        if (!r) return it;
        if (r.precio <= 0 || r.precio === it.precio_venta_original) return it;
        cambio = true;
        const pct = descuentoPctDe(it);
        return recomputeLinea({
          ...it,
          precio_venta_original: r.precio,
          precio_venta: Math.round(r.precio * (1 - pct / 100)),
        });
      });
      return cambio ? next : prev;
    });
  }, [preciosRubro]);

  /**
   * ¿Alguna línea de esta venta tiene su precio atado al dólar? Si la hay, el
   * vendedor necesita ver con qué cotización se armó el guaraní que está
   * cobrando: la venta se cobra en Gs., pero el número vino de otra parte.
   */
  const hayLineaEnDolares = useMemo(
    () => items.some((it) => {
      const prod = productos.find((x) => x.id === it.producto_id);
      return !!prod && precioEnDolares(prod);
    }),
    [items, productos]
  );

  // La cotización del día. Sin ella, un producto en dólares cae a su último
  // precio en guaraníes conocido: está cerca y deja seguir vendiendo.
  useEffect(() => {
    let cancel = false;
    fetchWithSupabaseSession("/api/tipos-cambio?moneda=USD&limit=1", { cache: "no-store" })
      .then((r) => r.json())
      .then((j) => {
        if (cancel) return;
        const v = Number(j?.data?.vigente?.venta);
        if (Number.isFinite(v) && v > 0) {
          setTcVenta(v);
          const d = j?.data?.vigente?.vigente_desde;
          setTcDesde(typeof d === "string" ? d : null);
        }
      })
      .catch(() => undefined);
    return () => { cancel = true; };
  }, []);

  // Cargar catálogo de rubros una vez (para el dropdown del buscador).
  useEffect(() => {
    let cancel = false;
    fetchWithSupabaseSession("/api/inventario/categorias", { cache: "no-store" })
      .then((r) => r.json())
      .then((j) => {
        if (cancel) return;
        const rows = ((j?.data?.categorias ?? []) as Record<string, unknown>[]).map((c) => ({
          id: String(c.id),
          nombre: String(c.nombre ?? ""),
          // Se trae también para aplicarlo al precio: el descuento del rubro
          // es una decisión de lista, no una concesión del vendedor.
          descuento_pct: Number(c.descuento_pct ?? 0) || 0,
        }));
        setCategorias(rows);
      })
      .catch(() => undefined);
    return () => { cancel = true; };
  }, []);

  // Autocomplete: búsqueda server-side por tokens (todo el catálogo), con debounce.
  // Si hay rubro seleccionado, permite listado sin necesitar 2 chars.
  useEffect(() => {
    const q = comboQuery.trim();
    if (comboTimerRef.current) clearTimeout(comboTimerRef.current);
    const hayCategoria = !!comboCategoriaId;
    if (q.length < 2 && !hayCategoria) { setComboHits([]); setComboBuscando(false); return; }
    setComboBuscando(true);
    comboTimerRef.current = setTimeout(async () => {
      try {
        const params = new URLSearchParams();
        if (q) params.set("q", q);
        if (hayCategoria) params.set("categoria_id", comboCategoriaId);
        params.set("limit", hayCategoria ? "200" : "20");
        const res = await fetchWithSupabaseSession(
          `/api/productos/search?${params.toString()}`,
          { cache: "no-store" }
        );
        const j = await res.json();
        const items = ((j?.data?.items ?? []) as Record<string, unknown>[]).map((p): Producto => ({
          id: String(p.id),
          nombre: String(p.nombre ?? ""),
          sku: String(p.sku ?? ""),
          costo_promedio: Number(p.costo_promedio) || 0,
          precio_venta: Number(p.precio_venta) || 0,
          precio_mayorista: p.precio_mayorista != null ? Number(p.precio_mayorista) : null,
          precio_distribuidor: p.precio_distribuidor != null ? Number(p.precio_distribuidor) : null,
          stock_actual: Number(p.stock_actual) || 0,
          stock_minimo: Number(p.stock_minimo) || 0,
          unidad_medida: String(p.unidad_medida ?? "UNIDAD"),
          metodo_valuacion: (typeof p.metodo_valuacion === "string" ? p.metodo_valuacion : "CPP") as MetodoValuacion,
          es_vendible: p.es_vendible !== false,
          controla_stock: p.controla_stock !== false,
          imagen_url: (p.imagen_url as string | null) ?? null,
          imagen_path: (p.imagen_path as string | null) ?? null,
        }));
        setComboHits(items);
        // Merge a `productos` para que los lookups (tipo de precio, stock) resuelvan.
        if (items.length > 0) {
          setProductos((prev) => {
            const byId = new Map(prev.map((x) => [x.id, x]));
            for (const it of items) byId.set(it.id, { ...byId.get(it.id), ...it });
            return [...byId.values()];
          });
        }
      } catch {
        setComboHits([]);
      } finally {
        setComboBuscando(false);
      }
    }, 220);
    return () => { if (comboTimerRef.current) clearTimeout(comboTimerRef.current); };
  }, [comboQuery, comboCategoriaId]);

  // Cargar cajas abiertas y resolver la caja activa del cajero.
  useEffect(() => {
    let cancel = false;
    (async () => {
      try {
        const res = await fetchWithSupabaseSession("/api/caja/estado", { cache: "no-store" });
        const j = await res.json();
        const list = ((j?.data?.cajas ?? []) as Array<{ caja: { id: string; numero_caja: number; estado: string }; puede_operar?: boolean }>)
          // Solo las cajas que este usuario puede operar (script 105).
          .filter((r) => r.puede_operar !== false)
          .map((r) => r.caja)
          .filter((c) => c.estado === "abierta")
          .map((c) => ({ id: String(c.id), numero_caja: Number(c.numero_caja) || 1 }));
        if (cancel) return;
        setCajasAbiertas(list);
        // Preferir la guardada; si no está entre las abiertas, tomar la única (si hay una).
        let activa = "";
        try { activa = localStorage.getItem("caja_activa_id") ?? ""; } catch { activa = ""; }
        if (!list.some((c) => c.id === activa)) activa = list.length === 1 ? list[0].id : "";
        setCajaActivaId(activa);
      } catch { /* la caja se valida igual en el server */ }
    })();
    return () => { cancel = true; };
  }, []);

  // Persistir la caja activa elegida (por navegador del cajero).
  useEffect(() => {
    try { if (cajaActivaId) localStorage.setItem("caja_activa_id", cajaActivaId); } catch { /* noop */ }
  }, [cajaActivaId]);

  // Cerrar dropdown al hacer clic fuera
  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      if (comboContainerRef.current && !comboContainerRef.current.contains(e.target as Node)) {
        setComboOpen(false);
      }
      if (clienteContainerRef.current && !clienteContainerRef.current.contains(e.target as Node)) {
        setClienteOpen(false);
      }
    }
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  // Scroll a la opción destacada en el dropdown
  useEffect(() => {
    if (comboHighlight >= 0) {
      document.getElementById(`combo-opt-${comboHighlight}`)?.scrollIntoView({ block: "nearest" });
    }
  }, [comboHighlight]);

  // ── Cálculos ───────────────────────────────────────────────────────────────
  const tipoCambioNum = 1;

  /**
   * Margen y remarcación en Caja (punto 1.7).
   *
   * Solo admin: son números de costo. Un cajero que ve el costo de cada
   * artículo se lo lleva el día que se va, y el pedido dice "según permisos".
   *
   * Sirve para decidir un descuento sabiendo cuánto hay para ceder, en vez de
   * bajar el precio a ojo y enterarse al cierre del mes.
   */
  /**
   * Cuando alguien escribe un descuento mayor a su tope, el campo lo recorta.
   * Sin decir nada, eso se lee como "me dejó": el vendedor escribe 30, ve la
   * venta confirmada y cree que pasó con 30 —y quedó con 10. Se avisa en la
   * línea, con el número que escribió y el que se aplicó.
   */
  const [avisoTope, setAvisoTope] = useState<{ idx: number; pidio: number; aplicado: number } | null>(null);

  /**
   * Pedidos de autorización en curso, por línea.
   *
   * Se guarda el porcentaje pedido además del id: cuando el administrador
   * aprueba, hay que aplicar ESE descuento, y para entonces el campo ya
   * muestra el recortado.
   */
  const [pedidos, setPedidos] = useState<Record<number, {
    id: string;
    pct: number;
    estado: "pendiente" | "aprobada" | "rechazada" | "usada";
    porQuien?: string | null;
    motivo?: string | null;
  }>>({});

  const { descuentoMaximo, isAdmin: esAdminCaja } = useIsAdmin();
  /**
   * Costos, utilidad, margen y dólares: facultad `ver_costos`.
   *
   * Antes era "es administrador". Ahora lo decide el perfil, así que se le
   * puede dar a un encargado sin convertirlo en administrador del sistema.
   */
  const { tiene: tieneFacultad } = useFacultades();
  // Costos, remarcación y margen: solo administración (pedido del cliente: un
  // usuario normal no los ve en Caja, aunque su perfil tenga "ver costos").
  void tieneFacultad;
  const verMargenes = esAdminCaja;
  /** El producto que se está editando desde la caja (solo administradores). */
  const [editandoProd, setEditandoProd] = useState<ProductoEditable | null>(null);
  /** Lo que entró y salió de un producto, sin salir de la caja (pedido del cliente). */
  const [verMovs, setVerMovs] = useState<{ id: string; nombre: string } | null>(null);
  function abrirEdicionProducto(productoId: string) {
    if (!esAdminCaja || productoId.startsWith("manual:")) return;
    const p = productos.find((x) => x.id === productoId);
    if (!p) return;
    setEditandoProd({
      id: p.id,
      nombre: p.nombre,
      precio_venta: Number(p.precio_venta) || 0,
      precio_mayorista: (p as { precio_mayorista?: number | null }).precio_mayorista ?? null,
      precio_distribuidor: (p as { precio_distribuidor?: number | null }).precio_distribuidor ?? null,
      tipo_iva: (p.tipo_iva as ProductoEditable["tipo_iva"]) ?? "10%",
    });
  }
  /** Guardado el producto: la ficha local y las líneas de esta venta toman lo nuevo. */
  function productoEditado(np: ProductoEditable) {
    const actualizado = (p: Producto): Producto => ({
      ...p,
      nombre: np.nombre,
      precio_venta: np.precio_venta,
      tipo_iva: (np.tipo_iva ?? p.tipo_iva) as Producto["tipo_iva"],
      ...({ precio_mayorista: np.precio_mayorista, precio_distribuidor: np.precio_distribuidor } as Partial<Producto>),
    });
    setProductos((prev) => prev.map((p) => (p.id === np.id ? actualizado(p) : p)));
    setItems((prev) => prev.map((it) => {
      if (it.producto_id !== np.id) return it;
      const prod = productos.find((p) => p.id === np.id);
      const lista = prod ? precioPorTipo(actualizado(prod), it.tipo_precio ?? "minorista", tcVenta) : np.precio_venta;
      return recomputeLinea({
        ...it,
        producto_nombre: np.nombre,
        tipo_iva: (np.tipo_iva ?? it.tipo_iva) as TipoIvaVenta,
        precio_venta_original: lista,
        precio_venta: lista,
      });
    }));
    setEditandoProd(null);
  }

  /**
   * Rentabilidad de la venta, SIN IVA.
   *
   * Los precios y los costos están guardados con IVA incluido, pero el IVA no
   * es ganancia: la diferencia entre el que se le cobra al cliente y el que se
   * le pagó al proveedor es del fisco. Se le saca a cada línea con su propia
   * tasa —la de venta puede no ser la del artículo— y recién después se suma,
   * porque una venta puede tener líneas al 10%, al 5% y exentas a la vez y un
   * divisor único sobre el total daría un número que no es de nadie.
   */
  const resumenMargen = useMemo(() => {
    let costo = 0;
    let venta = 0;
    let ivaVenta = 0;
    let ivaCosto = 0;
    let sinCosto = 0;
    for (const it of items) {
      const prod = productos.find((p) => p.id === it.producto_id);
      const c = Number(prod?.costo_promedio) || 0;
      if (c <= 0) sinCosto++;
      const ivaDelCosto = prod?.tipo_iva ?? it.tipo_iva;
      const costoLinea = c * it.cantidad;
      costo += sinIva(costoLinea, ivaDelCosto);
      venta += sinIva(it.total_linea, it.tipo_iva);
      ivaVenta += it.total_linea - sinIva(it.total_linea, it.tipo_iva);
      ivaCosto += costoLinea - sinIva(costoLinea, ivaDelCosto);
    }
    return {
      costo,
      venta,
      ganancia: venta - costo,
      iva_diferencia: ivaVenta - ivaCosto,
      margen: margenBruto(costo, venta),
      remarcacion: remarcacionSobreCosto(costo, venta),
      sinCosto,
    };
  }, [items, productos]);

  const totalSubtotal = items.reduce((s, i) => s + i.subtotal, 0);
  const totalIva      = items.reduce((s, i) => s + i.monto_iva, 0);
  const totalGeneral  = items.reduce((s, i) => s + i.total_linea, 0);

  /**
   * Anticipo realmente aplicable a esta venta.
   *
   * Se recorta contra dos topes a la vez: lo que el cliente tiene a favor y el
   * total de la venta. Sin el segundo tope, un anticipo de 1.000.000 en una
   * venta de 300.000 dejaría un "a pagar" negativo y un vuelto fantasma.
   * El servidor vuelve a validar los dos: esto es para que se vea bien, no
   * para que sea cierto.
   */
  const anticipoAplicado = (() => {
    if (tipoVenta !== "CONTADO") return 0;
    const pedido = Math.max(0, Math.round(Number(anticipoUsar) || 0));
    return Math.min(pedido, Math.round(anticipoSaldo), Math.round(totalGeneral));
  })();
  /** Lo que el cliente pone hoy, de su bolsillo. */
  const aPagar = Math.max(0, totalGeneral - anticipoAplicado);

  // Condición de venta: si es Crédito, exigir plazo de al menos 1 día y un cliente.
  const plazoDiasNum = parseInt(plazoDias) || 0;
  const creditoValido = tipoVenta === "CONTADO" || (plazoDiasNum >= 1 && !!clienteId);
  // Pago mixto: la suma de los pagos DEBE ser exactamente el total (tolerancia 1 Gs.).
  const pagoMixtoValido =
    !pagoMixto ||
    tipoVenta !== "CONTADO" ||
    // Contra `aPagar`, no contra el total: la parte del anticipo no se
    // reparte entre medios de pago, ya se cobró en su día.
    Math.abs(pagosMixto.reduce((s, p) => s + (Number(p.monto) || 0), 0) - aPagar) < 1;
  /**
   * Líneas con un pedido de descuento esperando respuesta del administrador.
   *
   * Mientras hay uno pendiente la venta no se confirma. Antes sí se dejaba:
   * la línea se cobraba con el descuento recortado al tope y el pedido quedaba
   * colgado, así que el vendedor pedía 30%, la pantalla decía "esperando al
   * administrador" y la venta salía igual al 10%. Para el que está en el
   * mostrador eso se lee como que el sistema lo dejó vender sin autorización.
   *
   * Si el cliente no quiere esperar, se cobra con el tope apretando
   * "Cobrar con el tope", que es una decisión explícita y no un silencio.
   */
  const lineasEsperando = useMemo(
    () => Object.entries(pedidos)
      .filter(([, p]) => p.estado === "pendiente")
      .map(([idx, p]) => ({ idx: Number(idx), pct: p.pct })),
    [pedidos]
  );

  // La venta lleva cliente siempre (pedido del cliente): sin él no se confirma.
  const ventaValida   = items.length > 0 && !!clienteId && creditoValido && pagoMixtoValido
                        && lineasEsperando.length === 0
                        // Un presupuesto sin stock no se factura: facturar es
                        // entregar, y no se entrega lo que no está.
                        && presuSinStock === null;

  // Cliente (opcional) — selección + filtrado del buscador.
  const clienteSel = clientes.find((c) => c.id === clienteId) ?? null;
  // Cobrando un presupuesto, el cliente lo eligió la vendedora: la cajera
  // ajusta materiales y cantidades pero no lo cambia (el servidor también lo exige).
  const clienteBloqueado = !!presupuestoId && !esAdminCaja;
  // Punto 3.3: historial comercial, a mano en el mostrador.
  const [verHistorial, setVerHistorial] = useState(false);
  /**
   * En las líneas de la venta, Enter pasa al campo siguiente (cantidad →
   * precio → descuento → la línea de abajo) en vez de tener que usar Tab
   * (pedido del cliente). Después del último campo vuelve al buscador de
   * productos, para seguir cargando.
   */
  function enterEnLineas(e: React.KeyboardEvent<HTMLTableSectionElement>) {
    if (e.key !== "Enter" || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return;
    const t = e.target as HTMLElement;
    if (!(t instanceof HTMLInputElement)) return;
    e.preventDefault();
    const campos = Array.from(e.currentTarget.querySelectorAll<HTMLInputElement>("input:not([disabled])"))
      .filter((el) => !el.readOnly && el.type !== "checkbox" && el.tabIndex !== -1 && el.offsetParent !== null);
    const i = campos.indexOf(t);
    const sig = i >= 0 ? campos[i + 1] : undefined;
    if (sig) {
      sig.focus();
      sig.select();
    } else {
      t.blur();
      setTimeout(() => comboInputRef.current?.focus(), 0);
    }
  }
  /** Ficha del cliente en un modal, para corregir sus datos sin salir de la venta (como en Presupuesto). */
  const [verDatosCliente, setVerDatosCliente] = useState(false);
  /** Después de editar el cliente: se vuelve a leer para que RUC, teléfono y nivel de precio queden al día. */
  async function refrescarCliente(id: string) {
    try {
      const r = await fetch(`/api/clientes/${id}`, { credentials: "include", cache: "no-store" });
      const j = await r.json().catch(() => null);
      const c = (j?.data?.cliente ?? j?.data ?? null) as Record<string, unknown> | null;
      if (!c) return;
      const t = (v: unknown) => (typeof v === "string" ? v.trim() : "");
      setCreditoRecarga((n) => n + 1);
      setClientes((prev) => prev.map((x) => x.id !== id ? x : {
        ...x,
        label: t(c.empresa) || t(c.nombre_contacto) || t(c.nombre) || x.label,
        ruc: t(c.ruc) || null,
        telefono: t(c.telefono) || null,
        usa_nota_remision: c.usa_nota_remision === true,
        nivel_precio: c.nivel_precio === "mayorista" || c.nivel_precio === "distribuidor" ? c.nivel_precio : "minorista",
      }));
    } catch { /* se ve al recargar la pantalla */ }
  }
  const clientesFiltrados = (clienteQuery.trim() === ""
    ? clientes
    : clientes.filter((c) => productoMatchesQuery(clienteQuery, c.label, c.ruc))
  ).slice(0, 50);

  // Cobro: entidad seleccionada + filtrado por código/nombre (tokens).
  const entidadSel = entidades.find((e) => e.id === pagoEntidadId) ?? null;
  const entidadesFiltradas = (entidadQuery.trim() === ""
    ? entidades
    : entidades.filter((e) => productoMatchesQuery(entidadQuery, e.nombre, e.codigo))
  ).slice(0, 50);

  // Vuelto (solo informativo, no se persiste)
  const montoRecibidoNum = parseFloat(montoRecibido) || 0;
  const vuelto           = montoRecibidoNum - aPagar;
  // Transferencia: igual/mayor → factura (el excedente queda como saldo en banco, sin vuelto);
  // menor → el faltante se completa en efectivo.
  const esTransferenciaSimple = !pagoMixto && tipoVenta !== "CREDITO" && metodoPago === "transferencia";
  const faltaTransfer = esTransferenciaSimple ? Math.max(0, Math.round(aPagar) - Math.round(montoRecibidoNum)) : 0;
  const efectivoComplementoNum = parseFloat(efectivoComplemento) || 0;
  const transferenciaOk = !esTransferenciaSimple || (
    Math.round(montoRecibidoNum) > 0 &&
    (faltaTransfer === 0 || Math.round(efectivoComplementoNum) >= faltaTransfer)
  );

  // ── Productos filtrados para el combobox ──────────────────────────────────
  // Solo vendibles (Reventa + Menú). Excluye materia prima / insumos.
  // Resultados del autocomplete: vienen del endpoint de búsqueda server-side
  // (token search sobre TODO el catálogo, no un subconjunto en memoria).
  const comboResultados = comboHits;

  /** Selecciona método de cobro. Efectivo no pide datos; transferencia/tarjeta abren modal. */
  function handleSelectMetodo(m: MetodoPago) {
    setMetodoPago(m);
    setMontoRecibido("");
    setEfectivoComplemento("");
    if (m === "transferencia") {
      // Transferencia: solo se pide «Monto recibido»; sin entidad, titular ni comprobante.
      setCobroModalOpen(false);
      setPagoEntidadId("");
      setPagoTitular("");
      setPagoReferencia("");
    } else if (m === "efectivo") {
      setCobroModalOpen(false);
      // "Caja efectivo" por defecto si existe una entidad tipo caja.
      const caja = entidades.find((e) => e.tipo === "caja");
      setPagoEntidadId(caja ? caja.id : "");
      setPagoTitular("");
    } else {
      setEntidadQuery("");
      setCobroModalOpen(true);
    }
  }

  function handleEliminarLinea(index: number) {
    setItems((prev) => prev.filter((_, i) => i !== index));
  }

  // ── Autocomplete rápido + edición inline ──────────────────────────────────
  // Recalcula subtotal/IVA/total de una línea (IVA incluido, igual que calcIva).
  function recomputeLinea(l: LineaVenta): LineaVenta {
    const total_linea = l.cantidad > 0 && l.precio_venta > 0 ? l.cantidad * l.precio_venta : 0;
    const monto_iva = calcIva(l.tipo_iva, total_linea);
    return { ...l, total_linea, monto_iva, subtotal: total_linea - monto_iva };
  }

  /**
   * Descuento que le corresponde a un producto por lista: el del artículo si
   * tiene, y si no el de su rubro (misma regla que la ficha del producto; el
   * del artículo reemplaza al del rubro, no se suman).
   *
   * Se resuelve contra `productos` y no contra lo que trae cada pantalla,
   * porque el modal buscador no consulta estas columnas y quedaría aplicando
   * un descuento distinto al del autocomplete para el mismo artículo.
   */
  const topeDeArticulo = useCallback(
    (productoId: string): TopeDeLista => {
      const prod = productos.find((x) => x.id === productoId);
      if (!prod) return { pct: null, origen: "ninguno" };
      const rubro = prod.categoria_principal_id
        ? categorias.find((c) => c.id === prod.categoria_principal_id)
        : undefined;
      return topeDeLista(prod.descuento_pct, rubro?.descuento_pct);
    },
    [productos, categorias]
  );

  /**
   * El precio con el que entra una línea: el de lista, sin descuento.
   *
   * Antes el descuento cargado en el artículo o en el rubro se aplicaba solo,
   * y un rubro al 4% salía con el 4% regalado en cada venta sin que nadie lo
   * decidiera. Ese porcentaje es el TOPE —hasta cuánto se puede bajar— y
   * ahora se usa como tal en el campo de descuento de la línea.
   */
  const preciosDe = useCallback(
    (p: Producto, tipo: TipoPrecioVenta) => {
      const lista = precioPorTipo(p, tipo, tcVenta);
      return { lista, final: lista };
    },
    [tcVenta]
  );

  /**
   * Pide al administrador que autorice un descuento mayor al tope.
   *
   * No se bloquea la venta mientras tanto: el vendedor puede seguir cargando
   * productos o cobrar con el descuento recortado si el cliente no quiere
   * esperar. Si llega la aprobación, el precio se corrige solo.
   */
  async function pedirAutorizacion(idx: number, pct: number) {
    const item = items[idx];
    if (!item) return;
    try {
      const r = await fetchWithSupabaseSession("/api/descuentos/solicitudes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          producto_id: item.producto_id,
          producto_nombre: item.producto_nombre,
          sku: item.sku,
          cantidad: item.cantidad,
          precio_lista: item.precio_venta_original || item.precio_venta,
          precio_pedido: Math.round((item.precio_venta_original || item.precio_venta) * (1 - pct / 100)),
          descuento_pct: pct,
        }),
      });
      const j = await r.json();
      if (!r.ok || !j?.success) throw new Error(j?.error ?? "No se pudo enviar el pedido.");
      setPedidos((prev) => ({ ...prev, [idx]: { id: String(j.data.solicitud.id), pct, estado: "pendiente" } }));
      setAvisoTope(null);
    } catch (e) {
      setErrorVenta(e instanceof Error ? e.message : "No se pudo enviar el pedido.");
    }
  }

  /**
   * Mientras haya un pedido sin contestar, se pregunta cada cinco segundos.
   * Es la espera del mostrador: más lento se nota, y no hay tantos pedidos
   * como para que esto pese.
   */
  useEffect(() => {
    const pendientes = Object.entries(pedidos).filter(([, p]) => p.estado === "pendiente");
    if (pendientes.length === 0) return;
    let vivo = true;

    const consultar = async () => {
      for (const [idxStr, p] of pendientes) {
        try {
          const r = await fetchWithSupabaseSession(`/api/descuentos/solicitudes/${p.id}`, { cache: "no-store" });
          const j = await r.json();
          if (!vivo || !r.ok || !j?.success) continue;
          const s = j.data.solicitud as {
            estado: "pendiente" | "aprobada" | "rechazada" | "usada";
            resuelta_por_nombre: string | null;
            respuesta_motivo: string | null;
            descuento_pct: number;
          };
          if (s.estado === "pendiente") continue;

          const idx = Number(idxStr);
          setPedidos((prev) => ({
            ...prev,
            [idx]: { ...prev[idx]!, estado: s.estado, porQuien: s.resuelta_por_nombre, motivo: s.respuesta_motivo },
          }));

          // Aprobado: se aplica el descuento autorizado, que es el que el
          // vendedor había escrito antes de que el campo se lo recortara.
          if (s.estado === "aprobada") {
            setItems((prev) => prev.map((it, i) => {
              if (i !== idx) return it;
              const base = it.precio_venta_original || it.precio_venta || 0;
              return recomputeLinea({ ...it, precio_venta: Math.round(base * (1 - Number(s.descuento_pct) / 100)) });
            }));
          }
        } catch {
          /* se reintenta en la próxima vuelta */
        }
      }
    };

    void consultar();
    const id = window.setInterval(consultar, 5_000);
    return () => { vivo = false; window.clearInterval(id); };
  }, [pedidos]);

  /** Agrega un producto directo desde el autocomplete: si ya está (sin presentación)
   *  suma +1; si no, crea la línea. Luego limpia el input y devuelve el foco. */
  function agregarProductoRapido(p: Producto) {
    // El precio del tipo del cliente (minorista si no hay cliente).
    const nivel: TipoPrecioVenta = clienteSel?.nivel_precio ?? "minorista";
    const { lista, final: precio } = preciosDe(p, nivel);
    setItems((prev) => {
      const idx = prev.findIndex((it) => it.producto_id === p.id);
      if (idx >= 0) {
        return prev.map((it, i) => (i === idx ? recomputeLinea({ ...it, cantidad: it.cantidad + 1 }) : it));
      }
      return [
        ...prev,
        recomputeLinea({
          producto_id: p.id,
          producto_nombre: p.nombre,
          sku: p.sku,
          cantidad: 1,
          precio_venta_original: lista,
          precio_venta: precio,
          // El IVA del producto: ya no se cambia a mano en la caja, así que
          // tiene que venir bien de entrada (antes salía siempre 10%).
          tipo_iva: (p.tipo_iva === "EXENTA" || p.tipo_iva === "5%" || p.tipo_iva === "10%" ? p.tipo_iva : "10%") as TipoIvaVenta,
          tipo_precio: nivel,
          subtotal: 0,
          monto_iva: 0,
          total_linea: 0,
        }),
      ];
    });
    setComboQuery("");
    setComboOpen(false);
    setComboHighlight(-1);
    setErrorLinea(null);
    setTimeout(() => comboInputRef.current?.focus(), 0);
  }

  function updateItemCampo(idx: number, patch: Partial<LineaVenta>) {
    setItems((prev) => prev.map((it, i) => (i === idx ? recomputeLinea({ ...it, ...patch }) : it)));
  }
  function changeCantidadItem(idx: number, delta: number) {
    setItems((prev) => prev.map((it, i) => (i === idx ? recomputeLinea({ ...it, cantidad: Math.max(1, it.cantidad + delta) }) : it)));
  }
  function changeTipoPrecioItem(idx: number, tipo: TipoPrecioVenta) {
    setItems((prev) =>
      prev.map((it, i) => {
        if (i !== idx) return it;
        const prod = productos.find((p) => p.id === it.producto_id);
        if (!prod) return recomputeLinea({ ...it, tipo_precio: tipo });
        const { lista, final } = preciosDe(prod, tipo);
        return recomputeLinea({ ...it, tipo_precio: tipo, precio_venta: final, precio_venta_original: lista });
      })
    );
  }

  /** Teclado del autocomplete: ↑/↓ navega, Enter agrega el resaltado, Esc cierra. */
  function onComboKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setComboOpen(true);
      setComboHighlight((h) => Math.min(h + 1, comboResultados.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setComboHighlight((h) => Math.max(h - 1, 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const sel = comboResultados[comboHighlight] ?? comboResultados[0];
      if (sel) agregarProductoRapido(sel);
    } else if (e.key === "Escape") {
      setComboOpen(false);
      setComboHighlight(-1);
    }
  }

  const cajaActivaFinal = cajaActivaId || (cajasAbiertas.length === 1 ? cajasAbiertas[0].id : "");

  /** Envía la venta. Si falta stock, el servidor la rechaza: no hay forma de forzarla. */
  async function enviarVenta() {
    // Multi-caja: exigir una caja abierta activa antes de registrar la venta.
    if (cajasAbiertas.length === 0) {
      setErrorVenta("Debe abrir una caja para registrar la venta. Abrí una caja en la pantalla de Caja.");
      return;
    }
    if (!cajaActivaFinal) {
      setErrorVenta("Hay varias cajas abiertas: seleccioná la caja activa antes de confirmar.");
      return;
    }
    // Ya no se pide el depósito: el selector se sacó de la pantalla y la
    // venta descuenta del stock general del producto (ubicacion_id null, que
    // el servidor acepta). Exigirlo dejaba la venta trabada sin forma de elegirlo.
    // Guard duro contra doble submit: si ya hay una confirmación en vuelo, cortar
    // inmediatamente. El ref se evalúa de forma síncrona (no espera al re-render de React),
    // así que un segundo click/Enter casi simultáneo no puede disparar otra venta.
    if (!clienteId) {
      setErrorVenta("Elegí el cliente antes de confirmar la venta.");
      return;
    }
    if (isSubmittingRef.current) return;
    isSubmittingRef.current = true;
    setGuardando(true);
    try {
      // El cliente se elige (o se crea con el modal "Crear cliente") antes de
      // confirmar. Si no hay ninguno, la venta se registra sin cliente.
      const clienteIdFinal = clienteId;

      // Pago mixto: si esta activo y hay >= 2 lineas con monto, mandamos
      // el array `pagos` al backend (que ademas marca la venta como 'mixto').
      const excedenteBanco = esTransferenciaSimple ? Math.max(0, Math.round(montoRecibidoNum) - Math.round(aPagar)) : 0;
      const pagosTransferencia = esTransferenciaSimple
        ? [
            {
              metodo_pago: "transferencia" as const,
              monto: Math.round(montoRecibidoNum),
              entidad_bancaria_id: null,
              entidad_nombre_snapshot: null,
              referencia: null,
              titular: null,
              observacion: excedenteBanco > 0
                ? `Excedente de ${excedenteBanco} como saldo en banco (sin vuelto)`
                : null,
            },
            ...(faltaTransfer > 0
              ? [{
                  metodo_pago: "efectivo" as const,
                  monto: faltaTransfer,
                  entidad_bancaria_id: null,
                  entidad_nombre_snapshot: null,
                  referencia: null,
                  titular: null,
                  observacion: "Complemento en efectivo de transferencia menor al total",
                }]
              : []),
          ]
        : null;
      const pagosArrayFinal = pagosTransferencia ?? (pagoMixto
        ? pagosMixto
            .filter((p) => Number(p.monto) > 0)
            .map((p) => ({
              metodo_pago: p.metodo,
              monto: Number(p.monto),
              entidad_bancaria_id: p.entidad_id || null,
              entidad_nombre_snapshot:
                entidades.find((e) => e.id === p.entidad_id)?.nombre ?? null,
              referencia: p.referencia.trim() || null,
              // El titular vale para transferencia Y para cheque: en el cheque
              // es quien lo firma, que es a quien se le reclama si rebota.
              titular: p.metodo === "transferencia" || p.metodo === "cheque" ? p.titular.trim() || null : null,
            }))
        : null);

      const resultado = await saveVenta(
        {
          items,
          moneda,
          // Si hay productos en dólares cobrados en Gs., queda registrada la
          // cotización de venta con la que se convirtieron. Si no, 1.
          tipo_cambio:  moneda === "GS" && hayLineaEnDolares && tcVenta && tcVenta > 0 ? tcVenta : tipoCambioNum,
          subtotal:    totalSubtotal,
          monto_iva:    totalIva,
          total:        totalGeneral,
          tipo_venta:   tipoVenta,
          plazo_dias:   tipoVenta === "CREDITO" ? plazoDiasNum : undefined,
          metodo_pago:  pagoMixto ? "efectivo" : metodoPago, // el backend lo marca 'mixto' si aplica
          cliente_id:   clienteIdFinal || null,
          genera_nota_remision: !!clienteIdFinal && generaNotaRemision,
          // Puente venta→factura: solo cuando la empresa está en modo 'sifen' y el
          // cajero eligió "Factura". El backend valida el modo de nuevo.
          emitir_factura: modoSifen && tipoDocumento === "factura",
        },
        undefined,
        {
          entidad_bancaria_id: pagoEntidadId || null,
          entidad_nombre_snapshot: entidades.find((e) => e.id === pagoEntidadId)?.nombre ?? null,
          referencia: pagoReferencia.trim() || null,
          titular: metodoPago === "transferencia" || metodoPago === "cheque" ? pagoTitular.trim() || null : null,
          observacion: pagoObservacion.trim() || null,
        },
        {
          pedidoId,
          presupuestoId,
          observaciones: comentarioVenta,
          cajaId: cajaActivaFinal,
          pagos: pagosArrayFinal,
          anticipoAplicado: anticipoAplicado > 0 ? anticipoAplicado : null,
          ubicacionId: depositoId || null,
        }
      );

      if (!resultado.success) {
        // Falta stock sin autorizar → abrir modal de confirmación con el detalle.
        // (El guard se libera en el finally para permitir confirmar sin stock.)
        if (resultado.faltantes && resultado.faltantes.length > 0) {
          setFaltantes(resultado.faltantes);
          setConfirmSinStockOpen(true);
          return;
        }
        setErrorVenta(resultado.error);
        return;
      }
      // El sobrante o faltante de esta venta, como ajuste de la caja.
      if (registrarDiferencia && !pagoMixto && metodoPago === "efectivo" && montoRecibidoNum > 0 && Math.round(vuelto) !== 0 && cajaActivaFinal) {
        const dif = Math.round(vuelto); // + sobra (no se dio vuelto) / − falta (se aceptó de menos)
        const nro = resultado.venta?.numero_control ?? resultado.venta?.id ?? "";
        try {
          await fetchWithSupabaseSession("/api/caja/movimiento", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              tipo: "ajuste",
              concepto: `${dif > 0 ? "Sobrante" : "Faltante"} venta ${nro}`.slice(0, 200),
              monto: dif,
              caja_id: cajaActivaFinal,
              observacion: `Cobrado ${Math.round(aPagar)}, recibido ${Math.round(montoRecibidoNum)}`,
            }),
          });
        } catch { /* la venta ya quedó; el ajuste se puede cargar a mano */ }
      }
      // Puente venta→factura (SIFEN): si el cajero eligió "Factura" y el backend
      // creó la factura ERP, saltamos directo al panel /facturas/[id]?auto=1 que
      // arranca el pipeline SIFEN (borrador → firma → envío → KUDE). Si el puente
      // no aplicó o falló (resultado.factura null), seguimos el flujo de ticket.
      // El presupuesto de origen queda cobrado (convertido) ANTES de cualquier
      // salida: con factura, el flujo terminaba antes de llegar acá y el
      // presupuesto seguía en la cola de cobro aunque ya se hubiera cobrado.
      if (presupuestoId && resultado.venta?.id) {
        try {
          await fetchWithSupabaseSession(`/api/presupuestos/${presupuestoId}/marcar-convertido`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ venta_id: resultado.venta.id }),
          });
        } catch { /* best-effort: si falla, se puede marcar a mano */ }
      }

      if (modoSifen && tipoDocumento === "factura" && resultado.factura?.id) {
        router.push(`/facturas/${resultado.factura.id}?auto=1`);
        return;
      }

      // Documentos de la venta. La nota de remisión se abre además del ticket
      // SOLO si la venta la genera (cliente con usa_nota_remision o toggle activo).
      const v = resultado.venta;
      // Factura autoimpresor: se numera con el timbrado y se abre para imprimir.
      if (modoAutoimpresor && tipoDocumento === "factura") {
        try {
          const rf = await fetchWithSupabaseSession(`/api/ventas/${v.id}/factura-autoimpresor`, { method: "POST" });
          const jf = await rf.json().catch(() => null);
          if (rf.ok && jf?.success) {
            try { window.open(`/api/ventas/${v.id}/factura-autoimpresor?auto=1`, "_blank", "noopener"); } catch {}
            router.push("/ventas");
            return;
          }
          window.alert(`La venta quedó registrada, pero la factura no se emitió: ${jf?.error ?? `error ${rf.status}`}. Se imprime el ticket.`);
        } catch {
          window.alert("La venta quedó registrada, pero la factura no se emitió (sin conexión). Se imprime el ticket.");
        }
      }
      const generaNota = v.genera_nota_remision === true || !!v.nota_remision_numero;
      const ticketUrl = `/api/ventas/${v.id}/comprobante-a4`;
      const remisionUrl = `/api/ventas/${v.id}/ticket?tipo=remision&auto=1`;

      // Intento de apertura automática del ticket (popup; el navegador puede
      // bloquearlo). Si pasa, el cajero puede reimprimirlo desde el listado.
      try { window.open(ticketUrl, "_blank", "noopener"); } catch {}
      if (generaNota) { try { window.open(remisionUrl, "_blank", "noopener"); } catch {} }
      // Redirige directo al listado de ventas en lugar de mostrar el modal
      // post-venta. El cajero queda libre para registrar otra venta de
      // inmediato. El ticket sigue accesible desde el listado.
      router.push("/ventas");
    } finally {
      // Liberar el guard SIEMPRE: éxito, error o flujo de "confirmar sin stock".
      isSubmittingRef.current = false;
      setGuardando(false);
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setErrorVenta(null);
    if (!ventaValida) return;
    // El cobro se termina en «Finalizar venta» (estilo JM).
    setFinalizarOpen(true);
  }

  // ── Finalizar venta (estilo JM, pedido del cliente) ───────────────────────
  const [finalizarOpen, setFinalizarOpen] = useState(false);
  const formaPago: FormaPago =
    tipoVenta === "CREDITO" ? "credito"
    : pagoMixto ? "mixto"
    // Cheque incluido: sin él, elegir cheque dejaba el botón marcado en
    // «Efectivo» y la venta se registraba como efectivo.
    : metodoPago === "transferencia" || metodoPago === "tarjeta" || metodoPago === "cheque" ? metodoPago
    : "efectivo";
  function elegirForma(f: FormaPago) {
    // Condición fija por el cliente: no se pasa de contado a crédito ni al revés.
    if (condicionFija === "CONTADO" && f === "credito") return;
    if (condicionFija === "CREDITO" && f !== "credito") return;
    if (f === "credito") {
      setTipoVenta("CREDITO");
      setPagoMixto(false);
      if (!plazoDias) setPlazoDias(String(credito?.dias ?? 30));
      return;
    }
    setTipoVenta("CONTADO");
    setPlazoDias("");
    if (f === "mixto") { setPagoMixto(true); return; }
    setPagoMixto(false);
    handleSelectMetodo(f);
  }
  // Si la venta vuelve pidiendo confirmar la falta de stock, ese aviso tiene
  // que quedar a la vista: se cierra el cobro.
  useEffect(() => { if (faltantes.length > 0) setFinalizarOpen(false); }, [faltantes]);
  // F9 abre el cobro desde cualquier lugar de la pantalla.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "F9") {
        e.preventDefault();
        if (items.length === 0) return;
        if (!clienteId) { setErrorVenta("Elegí el cliente antes de finalizar la venta."); return; }
        setFinalizarOpen(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [items.length, clienteId]);


  // ── Render ────────────────────────────────────────────────────────────────

  return (
    <div className="space-y-8">

      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-slate-900">Nueva venta</h1>
          <p className="text-gray-600">
            Buscá un producto y se agrega al instante. Revisá cantidades y precios en la tabla.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
        {/* Depósito del que sale la mercadería: de acá salen el precio y el
            stock, así que va al lado de la caja y no escondido abajo. */}
        {/* Se sacó de la pantalla a pedido del cliente: se usan los precios y
            el stock generales del producto. */}
        {false && depositos.length > 0 && (
          <div className="flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-3 py-2">
            <span className="text-xs font-semibold text-slate-500">Depósito</span>
            {depositos.length === 1 ? (
              <span className="text-sm font-bold text-slate-800">{depositos[0]!.nombre}</span>
            ) : (
              <Selector
                value={depositoId}
                onChange={(e) => setDepositoId(e.target.value)}
                className={`rounded-lg border px-2 py-1 text-sm font-semibold outline-none focus:ring-2 focus:ring-[#4FAEB2]/30 ${
                  depositoId ? "border-slate-200 bg-white text-slate-800" : "border-amber-300 bg-amber-50 text-amber-900"
                }`}
              >
                <option value="">— Elegí depósito —</option>
                {depositos.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.nombre}{d.codigo ? ` — ${d.codigo}` : ""}
                  </option>
                ))}
              </Selector>
            )}
          </div>
        )}
        {/* Caja activa (múltiples cajas) */}
        {cajasAbiertas.length === 0 ? (
          <a href="/ventas" className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs font-semibold text-amber-800 hover:bg-amber-100">
            <AlertTriangle className="h-4 w-4" /> No hay caja abierta — abrí una caja
          </a>
        ) : (
          <div className="flex items-center gap-2 rounded-lg border border-[#4FAEB2]/30 bg-[#4FAEB2]/[0.06] px-3 py-2">
            <span className="text-xs font-semibold text-[#3F8E91]">Caja activa</span>
            {cajasAbiertas.length === 1 ? (
              <span className="text-sm font-bold text-slate-800">Caja {cajasAbiertas[0].numero_caja}</span>
            ) : (
              <Selector
                value={cajaActivaId}
                onChange={(e) => setCajaActivaId(e.target.value)}
                className="rounded-lg border border-slate-200 bg-white px-2 py-1 text-sm font-semibold text-slate-800 outline-none focus:ring-2 focus:ring-[#4FAEB2]/30"
              >
                <option value="">— Elegí caja —</option>
                {cajasAbiertas.map((c) => (
                  <option key={c.id} value={c.id}>Caja {c.numero_caja}</option>
                ))}
              </Selector>
            )}
          </div>
        )}
        </div>
      </div>

      {/* Con varios depósitos y ninguno elegido, se dice qué falta y por qué
          importa: los precios que se están viendo pueden no ser los que
          corresponden. */}
      {false && depositos.length > 1 && !depositoId && (
        <div className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          <span className="font-semibold">Elegí el depósito del que sale la mercadería.</span>{" "}
          De ahí salen el precio y el stock que se descuenta. Hasta que lo elijas se muestran los
          precios y el stock generales del producto.
        </div>
      )}

      {pedidoId && (
        <div className="rounded-lg border border-[#4FAEB2]/40 bg-[#4FAEB2]/[0.08] px-4 py-3 text-sm text-slate-700">
          <span className="font-semibold text-[#3F8E91]">Estás facturando un pedido{pedidoNumero ? ` (${pedidoNumero})` : ""}.</span>{" "}
          La venta se generará al confirmar y el pedido quedará marcado como facturado. Podés ajustar items, precios y método de pago.
        </div>
      )}

      {presupuestoId && (
        <div className="rounded-lg border border-[#4FAEB2]/40 bg-[#4FAEB2]/[0.08] px-4 py-3 text-sm text-slate-700">
          <span className="font-semibold text-[#3F8E91]">Cobrando presupuesto{presupuestoNumero ? ` ${presupuestoNumero}` : ""}.</span>{" "}
          Los productos y el cliente se cargaron automáticamente. Al confirmar la venta, el presupuesto queda marcado como convertido.
        </div>
      )}

      {pedidoCajaId && (
        <div className="rounded-lg border border-[#4FAEB2]/40 bg-[#4FAEB2]/[0.08] px-4 py-3 text-sm text-slate-700">
          <span className="font-semibold text-[#3F8E91]">
            Cobrando pedido de Consulta{pedidoCajaTitulo ? ` (${pedidoCajaTitulo})` : ""}.
          </span>{" "}
          Al confirmar, el pedido quedará marcado como facturado. Podés ajustar items, precios y método de pago.
        </div>
      )}

      <form onSubmit={handleSubmit} className="space-y-6 max-w-7xl">

        {/* Lo que los vendedores mandaron a cobrar y nadie cobró todavía. */}
        {colaCaja.length > 0 && (
          <div className="rounded-xl border-2 border-emerald-300 bg-emerald-50 p-4">
            <p className="text-base font-bold text-emerald-900">
              {colaCaja.length === 1
                ? "Hay un presupuesto aprobado esperando cobro"
                : `Hay ${colaCaja.length} presupuestos aprobados esperando cobro`}
            </p>
            <ul className="mt-2 space-y-1.5">
              {colaCaja.map((p) => (
                <li key={p.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-white px-3 py-2">
                  <span className="text-sm text-slate-800">
                    <span className="font-mono font-semibold">{p.numero_control}</span>{" "}
                    — {p.cliente_nombre}
                    {p.enviado_a_caja_por && (
                      <span className="ml-2 text-xs text-slate-500">lo mandó {p.enviado_a_caja_por}</span>
                    )}
                  </span>
                  <span className="flex items-center gap-3">
                    <span className="text-sm font-bold tabular-nums text-slate-800">{formatGs(p.total)}</span>
                    <a
                      href={`/ventas/nueva?presupuesto_id=${p.id}`}
                      className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700"
                    >
                      Cobrar
                    </a>
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* ── SECCIÓN 0: Datos de la venta (cliente opcional + condición) ────── */}
        <div className="bg-white border border-slate-200 rounded-xl p-4 sm:p-6">
          <SectionTitle>Datos de la venta</SectionTitle>

          {/* La venta se cobra siempre en guaraníes. Un producto con precio en
              dólares se vende al guaraní que quedó fijado cuando se cargó su
              precio (ver precioListaGs): cambiar el dólar no lo mueve. La
              cotización del día solo entra si la ficha no tiene guaraní. */}
          {/* Solo admin: para el vendedor el precio es el guaraní que está en
              la pantalla, y de dónde salió ese guaraní no es su decisión ni
              puede hacer nada al respecto. */}
          {verMargenes && hayLineaEnDolares && (
            <div className="mb-4 rounded-lg border border-sky-200 bg-sky-50 px-3 py-2 text-xs text-sky-900">
              Hay productos con precio en <strong>dólares</strong>. Se cobran en
              guaraníes a la última cotización de venta
              {tcVenta ? <> ({formatGs(tcVenta)}{tcDesde ? <>, vigente desde el {formatFecha(tcDesde)}</> : null})</> : null}.
            </div>
          )}

          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">

            {/* Cliente (opcional) */}
            <div ref={clienteContainerRef} className="relative">
              <label className={labelClass}>
                Cliente <span className="text-red-500">*</span>
              </label>
              <div className="flex gap-2">
                <input
                  type="text"
                  value={clienteSel ? clienteSel.label : clienteQuery}
                  onChange={(e) => { if (clienteBloqueado) return; setClienteId(""); setClienteQuery(e.target.value); setClienteOpen(true); }}
                  onFocus={() => { if (!clienteBloqueado) setClienteOpen(true); }}
                  readOnly={clienteBloqueado}
                  placeholder="Buscar por nombre o RUC…"
                  className={`${inputClass} ${clienteSel ? "font-medium" : ""} ${clienteBloqueado ? "cursor-not-allowed bg-slate-50" : ""}`}
                />
                {clienteSel && !clienteBloqueado && (
                  <button
                    type="button"
                    onClick={() => { setClienteId(""); setClienteQuery(""); setGeneraNotaRemision(false); }}
                    className="shrink-0 rounded-lg border border-slate-200 px-3 text-xs text-slate-500 hover:bg-slate-50"
                  >
                    Quitar
                  </button>
                )}
              </div>
              {clienteSel && (
                <p className="mt-1 flex flex-wrap items-center gap-x-1.5 text-xs text-gray-500">
                  {clienteSel.ruc && <span className="font-medium">RUC {clienteSel.ruc}</span>}
                  {clienteSel.ruc && clienteSel.telefono && <span className="text-gray-300">·</span>}
                  {clienteSel.telefono && <span>Tel {clienteSel.telefono}</span>}
                  {(clienteSel.ruc || clienteSel.telefono) && <span className="text-gray-300">·</span>}
                  {/* Punto 3.3: lo que el cliente pregunta en el mostrador —
                      cuánto salió la última vez, de qué medida se llevó. */}
                  <button
                    type="button"
                    onClick={() => setVerHistorial(true)}
                    className="font-medium text-[#4FAEB2] underline-offset-2 hover:underline"
                  >
                    Ver historial de compras
                  </button>
                  {esAdminCaja && (
                    <>
                      <span className="text-gray-300">·</span>
                      <button
                        type="button"
                        onClick={() => setVerDatosCliente(true)}
                        className="font-medium text-[#4FAEB2] underline-offset-2 hover:underline"
                      >
                        Editar datos del cliente
                      </button>
                    </>
                  )}
                </p>
              )}
              {clienteOpen && !clienteSel && (
                <div className="absolute z-20 mt-1 w-full max-h-64 overflow-auto rounded-lg border border-slate-200 bg-white shadow-lg">
                  {clientesFiltrados.length === 0 ? (
                    <p className="px-3 py-2 text-xs text-gray-400">Sin clientes que coincidan.</p>
                  ) : (
                    clientesFiltrados.map((c) => (
                      <button
                        key={c.id}
                        type="button"
                        onClick={() => { setClienteId(c.id); setClienteQuery(""); setClienteOpen(false); setGeneraNotaRemision(c.usa_nota_remision); }}
                        className="block w-full text-left px-3 py-2 text-sm hover:bg-slate-50"
                      >
                        <span className="font-medium text-gray-800">{c.label}</span>
                        {c.ruc && <span className="ml-2 text-xs text-gray-400">RUC {c.ruc}</span>}
                        {c.usa_nota_remision && <span className="ml-2 text-[10px] rounded-full bg-sky-100 text-sky-700 px-1.5 py-0.5 font-semibold">Nota remisión</span>}
                      </button>
                    ))
                  )}
                </div>
              )}
              <p className="mt-1 text-[11px] text-gray-400">
                El cliente es obligatorio: sin cliente la venta no se confirma.
              </p>
              {clienteBloqueado && (
                <p className={`mt-1 text-[11px] ${clienteId ? "text-slate-500" : "font-semibold text-red-600"}`}>
                  {clienteId
                    ? "El cliente lo eligió la vendedora que armó el presupuesto y no se cambia desde la caja. La venta queda a nombre de esa vendedora."
                    : "Este presupuesto no tiene un cliente seleccionado. La vendedora que lo creó tiene que elegir un cliente existente o crear uno antes de cobrarlo."}
                </p>
              )}

              {/* Nota de remisión: solo con cliente. Si el cliente la usa, viene activada. */}
              {clienteSel && (
                <div className="mt-2 rounded-lg border border-sky-100 bg-sky-50/60 px-3 py-2">
                  {clienteSel.usa_nota_remision && (
                    <p className="mb-1.5 text-[11px] text-sky-700">
                      Este cliente usa nota de remisión. Se generará junto al ticket.
                    </p>
                  )}
                  <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={generaNotaRemision}
                      onChange={(e) => setGeneraNotaRemision(e.target.checked)}
                      className="h-4 w-4 rounded border-slate-300 text-[#4FAEB2] focus:ring-[#4FAEB2]"
                    />
                    Generar nota de remisión
                  </label>
                </div>
              )}
            </div>

            {/* Condición: Contado / Crédito */}
            <div>
              <label className={labelClass}>
                Condición
                {condicionFija && <span className="ml-1 text-xs font-normal text-gray-400">(la del cliente)</span>}
              </label>
              <SegmentedControl<TipoVenta>
                value={tipoVenta}
                options={[
                  { value: "CONTADO", label: "Contado" },
                  { value: "CREDITO", label: "Crédito" },
                ]}
                disabled={!!condicionFija}
                onChange={(v) => { if (condicionFija) return; setTipoVenta(v); if (v === "CONTADO") setPlazoDias(""); }}
              />
              {condicionFija && (
                <p className="mt-1 text-[11px] text-slate-500">
                  Fijada en la ficha del cliente. Para cambiarla: «Editar datos del cliente».
                </p>
              )}

              {/* Límite y disponible, grandes y a la vista (pedido del cliente:
                  «ponelo grande, porque parece que no se ve»). */}
              {clienteId && credito && credito.limite != null && (
                <div className="mt-3 grid grid-cols-3 gap-2">
                  <div className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2">
                    <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">Límite de crédito</p>
                    <p className="mt-0.5 text-lg font-bold tabular-nums text-slate-900">{formatGs(credito.limite)}</p>
                  </div>
                  <div className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2">
                    <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">Debe</p>
                    <p className={`mt-0.5 text-lg font-bold tabular-nums ${credito.deuda > 0 ? "text-amber-700" : "text-slate-900"}`}>{formatGs(credito.deuda)}</p>
                  </div>
                  <div className={`rounded-xl border px-3 py-2 ${
                    (credito.disponible ?? 0) <= 0 || (tipoVenta === "CREDITO" && totalGeneral > (credito.disponible ?? 0))
                      ? "border-red-200 bg-red-50" : "border-emerald-200 bg-emerald-50"
                  }`}>
                    <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">Disponible</p>
                    <p className={`mt-0.5 text-lg font-bold tabular-nums ${
                      (credito.disponible ?? 0) <= 0 || (tipoVenta === "CREDITO" && totalGeneral > (credito.disponible ?? 0))
                        ? "text-red-700" : "text-emerald-700"
                    }`}>{formatGs(credito.disponible ?? 0)}</p>
                  </div>
                </div>
              )}
              {tipoVenta === "CREDITO" && (
                <div className="mt-3">
                  <label className={labelClass}>Plazo de crédito (días)</label>
                  <input
                    type="number"
                    min={1}
                    value={plazoDias}
                    onChange={(e) => { if (!plazoFijo) setPlazoDias(e.target.value); }}
                    readOnly={plazoFijo}
                    title={plazoFijo ? "Plazo acordado en la ficha del cliente" : undefined}
                    placeholder="Ej: 30"
                    className={`${inputClass} ${plazoFijo ? "cursor-not-allowed bg-slate-50 text-slate-700" : ""} ${plazoDiasNum < 1 ? "border-red-300 bg-red-50" : ""}`}
                  />
                  {plazoDiasNum < 1 && (
                    <p className="mt-1 text-[11px] text-red-600">Ingresá un plazo de al menos 1 día.</p>
                  )}
                  {!clienteId && (
                    <p className="mt-1 text-[11px] text-red-600">La venta a crédito requiere un cliente: seleccioná uno o creá uno nuevo.</p>
                  )}
                  {/* Lo que el cliente tiene acordado, a la vista mientras se
                      arma la venta. El control de verdad sigue estando en el
                      servidor al confirmar —el saldo se mueve mientras tanto—
                      pero enterarse recién ahí es enterarse con el cliente
                      adelante y la venta ya cargada. */}
                  {credito && (credito.dias != null || credito.limite != null) && (
                    <div className="mt-2 space-y-1">
                      {credito.dias != null && (
                        <p className={`text-[11px] ${plazoDiasNum > credito.dias ? "font-semibold text-red-600" : "text-slate-500"}`}>
                          {plazoDiasNum > credito.dias
                            ? `Este cliente tiene ${credito.dias} días acordados y estás poniendo ${plazoDiasNum}: la venta se va a rechazar.`
                            : `Plazo acordado con este cliente: ${credito.dias} días.`}
                        </p>
                      )}
                      {credito.limite != null && (
                        <p className={`text-[11px] ${
                          credito.limite === 0 || (credito.disponible != null && totalGeneral > credito.disponible)
                            ? "font-semibold text-red-600" : "text-slate-500"
                        }`}>
                          {credito.limite === 0
                            ? "Este cliente no tiene crédito habilitado: cobrale al contado o subile el límite en su ficha."
                            : credito.disponible != null && totalGeneral > credito.disponible
                              ? `Le quedan ${formatGs(credito.disponible)} de crédito y esta venta es de ${formatGs(totalGeneral)}: se va a rechazar.`
                              : `Crédito disponible: ${formatGs(credito.disponible ?? 0)} de ${formatGs(credito.limite)}${credito.deuda > 0 ? ` · ya debe ${formatGs(credito.deuda)}` : ""}.`}
                        </p>
                      )}
                    </div>
                  )}
                  <p className="mt-1 text-[11px] text-slate-500">Al confirmar se genera una cuenta por cobrar por el total.</p>
                </div>
              )}
            </div>

            {/* Documento a emitir (solo cuando la empresa está en modo SIFEN):
                Factura electrónica (puente a SIFEN) vs Solo ticket. */}
            {/* Con talonario solo se factura: el ticket no se usa (pedido del cliente). */}
            {false && modoAutoimpresor && !modoSifen && (
              <div>
                <label className={labelClass}>Documento</label>
                <SegmentedControl<"factura" | "ticket">
                  value={tipoDocumento}
                  options={[
                    { value: "factura", label: "Factura" },
                    { value: "ticket", label: "Solo ticket" },
                  ]}
                  onChange={(v) => setTipoDocumento(v)}
                />
                <p className="mt-1 text-[11px] text-slate-500">
                  {tipoDocumento === "factura"
                    ? "Al confirmar se registra la factura con el próximo número del talonario y se imprimen los datos sobre la hoja preimpresa."
                    : "Solo se registra la venta y se imprime el ticket."}
                </p>
              </div>
            )}
            {modoSifen && (
              <div>
                <label className={labelClass}>Documento</label>
                <SegmentedControl<"factura" | "ticket">
                  value={tipoDocumento}
                  options={[
                    { value: "factura", label: "Factura electrónica" },
                    { value: "ticket", label: "Solo ticket" },
                  ]}
                  onChange={(v) => setTipoDocumento(v)}
                />
                {tipoDocumento === "factura" ? (
                  <p className="mt-1 text-[11px] text-slate-500">
                    Al confirmar se emite la factura FAC-XXXXXX y arranca el pipeline SIFEN (firma + envío + KUDE).
                    Requiere un cliente con RUC/razón social.
                  </p>
                ) : (
                  <p className="mt-1 text-[11px] text-slate-500">
                    Solo se registra la venta y se imprime el comprobante. No genera factura electrónica.
                  </p>
                )}
              </div>
            )}

          </div>

          <div className="mt-4">
            <label className={labelClass}>
              Comentarios <span className="text-xs font-normal text-gray-400">(opcional)</span>
            </label>
            <textarea
              value={comentarioVenta}
              onChange={(e) => setComentarioVenta(e.target.value)}
              maxLength={4000}
              rows={2}
              placeholder="Comentarios de la venta"
              className={inputClass}
            />
          </div>

          {/* Sin cliente seleccionado: crear uno nuevo (queda en el módulo
              Clientes y seleccionado en esta venta). */}
          {!clienteSel && !clienteBloqueado && (
            <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-4">
              <div>
                <p className="text-xs font-semibold uppercase tracking-wider text-gray-500">Cliente</p>
                <p className="mt-0.5 text-[11px] text-gray-400">
                  Sin cliente seleccionado. Si es nuevo, creá su ficha (queda en el listado de Clientes).
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowCrearCliente(true)}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[#4FAEB2] px-4 py-2 text-sm font-bold text-white shadow-sm shadow-[#4FAEB2]/30 transition-colors hover:bg-[#3F8E91]"
              >
                <Plus className="h-4 w-4" />
                Crear cliente
              </button>
            </div>
          )}
        </div>

        {/* ── SECCIÓN 3: Carrito + totales + confirmar ─────────────────────── */}
        <div className="bg-white border border-slate-200 rounded-xl p-4 sm:p-6">
          <div className="mb-3 flex items-center justify-between gap-2">
            <SectionTitle>Productos en esta venta</SectionTitle>
            <button
              type="button"
              onClick={() => setPickerOpen(true)}
              className="shrink-0 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-600 hover:border-[#4FAEB2] hover:text-[#3F8E91]"
              title="Buscador avanzado (crear producto)"
            >
              Buscador avanzado
            </button>
          </div>

          {/* Autocomplete compacto: al elegir un producto se agrega solo y se limpia. */}
          <div ref={comboContainerRef} className="relative">
            <div className="flex flex-col gap-2 sm:flex-row">
              <div className="relative flex-1">
                <Search className="pointer-events-none absolute left-4 top-1/2 h-5 w-5 -translate-y-1/2 text-[#4FAEB2]" />
                <input
                  ref={comboInputRef}
                  type="text"
                  value={comboQuery}
                  onChange={(e) => { setComboQuery(e.target.value); setComboOpen(true); setComboHighlight(-1); }}
                  onFocus={() => setComboOpen(true)}
                  onKeyDown={onComboKeyDown}
                  placeholder="Buscar producto por nombre, SKU o palabras clave…"
                  className="h-12 w-full rounded-xl border-2 border-[#4FAEB2]/30 bg-white pl-12 pr-4 text-base text-slate-800 outline-none transition-all focus:border-[#4FAEB2] focus:ring-4 focus:ring-[#4FAEB2]/15"
                  autoComplete="off"
                />
              </div>
              <CategoriaCombo
                value={comboCategoriaId}
                options={categorias}
                onChange={(id) => { setComboCategoriaId(id); setComboOpen(true); setComboHighlight(-1); }}
              />
            </div>
            {comboOpen && (comboQuery.trim().length >= 2 || !!comboCategoriaId) && (
              <div className="absolute left-0 right-0 top-full z-30 mt-2 max-h-[56vh] overflow-y-auto rounded-xl border-2 border-[#4FAEB2]/20 bg-white shadow-[0_16px_40px_-12px_rgba(15,23,42,0.28)]">
                {comboBuscando && comboResultados.length === 0 ? (
                  <div className="px-4 py-5 text-center text-sm text-slate-400">Buscando…</div>
                ) : comboResultados.length === 0 ? (
                  <div className="px-4 py-5 text-center text-sm text-slate-400">
                    {comboQuery
                      ? `Sin resultados para "${comboQuery}"${comboCategoriaId ? " en ese rubro" : ""}.`
                      : "No hay productos en este rubro."}
                  </div>
                ) : (
                  <ul className="divide-y divide-slate-100">
                    {comboResultados.map((p, i) => {
                      const controla = p.controla_stock !== false;
                      // Un producto que controla stock y está en cero no se puede
                      // vender: antes se dejaba agregar igual y la venta recién
                      // fallaba al confirmar, con el carrito ya armado.
                      const sinStock = controla && (p.stock_actual ?? 0) <= 0;
                      return (
                        <li key={p.id}>
                          <button
                            type="button"
                            id={`combo-opt-${i}`}
                            onMouseEnter={() => setComboHighlight(i)}
                            onClick={() => agregarProductoRapido(p)}
                            disabled={sinStock}
                            aria-disabled={sinStock}
                            title={sinStock ? `"${p.nombre}" no tiene stock disponible.` : undefined}
                            className={`flex w-full items-center gap-3 px-4 py-2.5 text-left transition-colors ${
                              sinStock
                                ? "cursor-not-allowed opacity-50"
                                : i === comboHighlight ? "bg-[#4FAEB2]/8" : "hover:bg-slate-50"
                            }`}
                          >
                            <ProductoThumb url={p.imagen_url} alt={p.nombre} />
                            <div className="min-w-0 flex-1">
                              <p className="truncate text-sm font-semibold text-slate-800">{p.nombre}</p>
                              <div className="mt-0.5 flex items-center gap-1.5 text-xs text-slate-500 min-w-0">
                                <span className="font-mono truncate">{p.sku}</span>
                                <span className="text-slate-300 shrink-0">·</span>
                                <span className={`shrink-0 font-semibold ${!controla ? "text-slate-400" : sinStock ? "text-red-600" : (p.stock_actual ?? 0) < 5 ? "text-amber-600" : "text-emerald-700"}`}>
                                  {!controla ? "Sin control" : sinStock ? "Sin stock" : `${p.stock_actual} ${p.unidad_medida ?? ""}`}
                                </span>
                              </div>
                            </div>
                            {/* Precio + acción apilados a la derecha: en celular evita que
                                el precio se encime con el stock del nombre. */}
                            <div className="flex shrink-0 flex-col items-end gap-1">
                              <span className="text-sm font-bold tabular-nums text-slate-800 whitespace-nowrap">{formatGs(precioPorTipo(p, "minorista", tcVenta))}</span>
                              {sinStock ? (
                                <span className="rounded-lg bg-slate-100 px-2.5 py-1 text-xs font-bold text-slate-400">
                                  Sin stock
                                </span>
                              ) : (
                                <span className="inline-flex items-center gap-1 rounded-lg bg-[#4FAEB2]/10 px-2.5 py-1 text-xs font-bold text-[#3F8E91] whitespace-nowrap">
                                  <Plus className="h-3.5 w-3.5" strokeWidth={2.5} /> Agregar
                                </span>
                              )}
                            </div>
                          </button>
                        </li>
                      );
                    })}
                    {!comboCategoriaId && comboResultados.length >= 20 && (
                      <li className="px-4 py-2 text-center text-[11px] text-slate-400">
                        Mostrando los primeros 20. Refiná la búsqueda o elegí un rubro para ver más.
                      </li>
                    )}
                    {comboCategoriaId && comboResultados.length >= 200 && (
                      <li className="px-4 py-2 text-center text-[11px] text-slate-400">
                        Mostrando los primeros 200 del rubro. Escribí para filtrar más.
                      </li>
                    )}
                  </ul>
                )}
              </div>
            )}
          </div>

          {items.length === 0 ? (
            <div className="mt-4 py-10 text-center text-gray-400 text-sm border-2 border-dashed border-gray-200 rounded-lg">
              Buscá un producto arriba y se agrega automáticamente a la venta.
            </div>
          ) : (
            <>
              {/* min-w fuerza scroll horizontal en mobile (9 columnas).
                  Columnas secundarias (SKU, Subtotal, IVA Gs) se ocultan
                  progresivamente: en mobile solo Producto/Cant/Precio/Total/eliminar. */}
              <div className="mt-4 overflow-x-auto rounded-xl border border-slate-200">
                <table className="w-full min-w-[900px] text-sm text-left">
                  <thead>
                    <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-bold uppercase tracking-wide text-slate-500">
                      <th className="px-3 py-3">Producto</th>
                      <th className="hidden px-3 py-3 text-center md:table-cell">IVA</th>
                      <th className="px-3 py-3 text-center">Cant.</th>
                      <th className="px-3 py-3 text-right">Precio unit.</th>
                      <th className="px-3 py-3 text-right">Stock</th>
                      <th className="px-3 py-3 text-right">Subtotal</th>
                      <th className="w-10 px-2 py-3"></th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100" onKeyDown={enterEnLineas}>
                    {items.map((item, idx) => {
                      const prod = productos.find((p) => p.id === item.producto_id);
                      const esManual = item.producto_id.startsWith("manual:");
                      const controla = esManual ? false : prod ? prod.controla_stock !== false : true;
                      const stock = prod?.stock_actual ?? 0;
                      const stockBajo = controla && item.cantidad > stock;
                      // Piso del precio de venta = costo de compra del producto. El cajero
                      // puede bajar el precio, pero nunca por debajo del costo (regla del cliente).
                      const costoMin = prod?.costo_promedio ?? 0;
                      // Hasta cuánto se puede descontar ESTA línea: el tope
                      // del artículo (o de su rubro) y el de la persona, el
                      // más chico de los dos.
                      const topeLinea = topeDeArticulo(item.producto_id);
                      const topeEfectivo = topeAplicable(descuentoMaximo, topeLinea.pct);
                      return (
                        <tr
                          key={idx}
                          className="align-middle transition-colors hover:bg-[#4FAEB2]/5"
                          onDoubleClick={(e) => {
                            // Doble clic en la línea: editar el producto (admin).
                            // No sobre los campos, que usan el doble clic para seleccionar.
                            if ((e.target as HTMLElement).closest("input,button")) return;
                            abrirEdicionProducto(item.producto_id);
                          }}
                          title={esAdminCaja && !esManual ? "Doble clic para editar el producto" : undefined}
                        >
                          {/* Producto + SKU */}
                          <td className="px-3 py-2.5">
                            <div className="flex items-center gap-3">
                              <ProductoThumb url={prod?.imagen_url} alt={item.producto_nombre} />
                              <div className="min-w-0">
                                <p className="font-semibold text-slate-900 leading-snug">{item.producto_nombre}</p>
                                <p className="font-mono text-[11px] text-slate-500">{item.sku}</p>
                                {/* Para un producto con precio en dólares, el
                                    guaraní es una consecuencia del cambio de
                                    hoy. Se dice de dónde sale el número: sin
                                    eso, el vendedor no puede explicarle al
                                    cliente por qué hoy cuesta distinto. */}
                                {/* De dónde salió el precio de esta línea: el
                                    vendedor tiene que poder explicárselo al
                                    cliente sin abrir otra pantalla. */}
                                {(() => {
                                  const r = preciosRubro[item.producto_id];
                                  if (!r || r.fuente === "lista") return null;
                                  if (r.fuente === "excepcion_producto") {
                                    return (
                                      <p className="text-[11px] leading-snug text-violet-700">
                                        Precio especial de {r.categoria_nombre ?? "su rubro"} para este producto
                                      </p>
                                    );
                                  }
                                  const pct = r.ajuste_pct ?? 0;
                                  return (
                                    <p className="text-[11px] leading-snug text-emerald-700">
                                      {r.categoria_nombre ?? "Rubro del cliente"}:{" "}
                                      {pct < 0 ? `${Math.abs(pct)}% menos` : `${pct}% más`} que lista
                                      {r.precio_lista > 0 && <> ({formatGs(r.precio_lista)} → {formatGs(r.precio)})</>}
                                    </p>
                                  );
                                })()}
                                {/* Lo mismo acá: el dólar y la cotización son
                                    datos de costo, no del cobro. */}
                                {verMargenes && prod && precioEnDolares(prod) && (() => {
                                  // El cambio con que se fijó el guaraní de la ficha.
                                  const usd = Number(prod.precio_usd);
                                  const gs = precioListaGs(prod, tcVenta);
                                  return (
                                    <p className="text-[11px] leading-snug text-sky-700">
                                      US$ {usd.toLocaleString("es-PY", { minimumFractionDigits: 2, maximumFractionDigits: 4 })}
                                      {" = "}{formatGs(gs)}
                                      {usd > 0 && gs > 0 && <> (cargado a {formatGs(gs / usd).replace("Gs. ", "")} por US$)</>}
                                    </p>
                                  );
                                })()}
                                {verMargenes && costoMin > 0 && (() => {
                                  // Con las dos tasas: la del artículo para el
                                  // costo, la de la línea para la venta.
                                  const ivaCosto = prod?.tipo_iva ?? item.tipo_iva;
                                  const m = margenBruto(costoMin, item.precio_venta, item.tipo_iva, ivaCosto);
                                  const r = remarcacionSobreCosto(costoMin, item.precio_venta, item.tipo_iva, ivaCosto);
                                  const g = utilidadBruta(costoMin, item.precio_venta, item.tipo_iva, ivaCosto);
                                  return (
                                    <p
                                      className="text-[11px] leading-snug text-slate-400"
                                      title={`Costo ${formatGs(costoMin)} por unidad (IVA ${ivaCosto}). Utilidad bruta: ${formatGs(g)}`}
                                    >
                                      Rem. {pct(r)} ·{" "}
                                      <span className={`font-semibold ${colorMargen(m)}`}>
                                        Marg. bruto {pct(m)}
                                      </span>
                                    </p>
                                  );
                                })()}
                              </div>
                            </div>
                          </td>
                          {/* IVA */}
                          <td className="hidden px-3 py-2.5 md:table-cell">
                            {/* El IVA sale del producto y no se cambia desde la
                                caja, sea quien sea (pedido del cliente). Para
                                corregirlo: editar el producto (doble clic). */}
                            <span className="inline-flex rounded-md bg-slate-100 px-2 py-1 text-[11px] font-semibold text-slate-600">
                              {item.tipo_iva === "EXENTA" ? "Exenta" : item.tipo_iva}
                            </span>
                          </td>
                          {/* Cantidad */}
                          <td className="px-3 py-2.5">
                            <div className="mx-auto flex w-fit items-center rounded-lg border border-slate-200 bg-white">
                              <button type="button" onClick={() => changeCantidadItem(idx, -1)} className="h-8 w-8 rounded-l-md text-slate-500 hover:bg-slate-100"><Minus className="mx-auto h-3.5 w-3.5" /></button>
                              <NumeroEditable
                                value={item.cantidad}
                                onChange={(n) => updateItemCampo(idx, { cantidad: Math.max(1, Math.round(n)) })}
                                min={1}
                                fallback={1}
                                className="h-8 w-12 text-center text-sm tabular-nums outline-none"
                              />
                              <button type="button" onClick={() => changeCantidadItem(idx, 1)} className="h-8 w-8 rounded-r-md text-slate-500 hover:bg-slate-100"><Plus className="mx-auto h-3.5 w-3.5" /></button>
                            </div>
                          </td>
                          {/* Precio unitario: editable libremente; el piso es el costo de compra. */}
                          <td className="px-3 py-2.5 text-right">
                            <input
                              type="text"
                              inputMode="numeric"
                              // El usuario normal solo cambia la cantidad (y el
                              // descuento con su tope); el precio no.
                              readOnly={!esAdminCaja}
                              tabIndex={esAdminCaja ? undefined : -1}
                              value={item.precio_venta === 0 ? "" : String(item.precio_venta)}
                              onChange={(e) => {
                                if (!esAdminCaja) return;
                                // Solo dígitos: se puede editar libremente (subir, bajar, retipear)
                                // SIN forzar el mínimo en cada tecla.
                                const soloDigitos = e.target.value.replace(/[^\d]/g, "");
                                updateItemCampo(idx, { precio_venta: soloDigitos === "" ? 0 : Number(soloDigitos) });
                              }}
                              onBlur={() => {
                                // Al salir del campo se respeta el piso (costo de compra):
                                // no se puede vender por debajo del costo.
                                if (costoMin > 0 && item.precio_venta < costoMin) {
                                  updateItemCampo(idx, { precio_venta: costoMin });
                                }
                              }}
                              className={`h-8 w-28 rounded-lg border bg-white px-2 text-right text-sm tabular-nums ${
                                costoMin > 0 && item.precio_venta < costoMin ? "border-red-300 bg-red-50" : "border-slate-200"
                              }`}
                              title={costoMin > 0
                                ? `Precio mínimo (costo de compra): ${formatGs(costoMin)}. No se puede cobrar por debajo del costo.`
                                : "Precio unitario"}
                            />
                            {costoMin > 0 && item.precio_venta < costoMin && (
                              <div className="mt-0.5 text-[10px] text-red-600">
                                Bajo el costo ({formatGs(costoMin)})
                              </div>
                            )}
                            {/* Descuento de la línea. Antes eran tres botones
                                fijos (0 / -3 / -5 %) que no se correspondían con
                                ningún acuerdo comercial de esta empresa: ahora
                                se escribe el porcentaje que haga falta. */}
                            {/* Dos topes a la vez: el de la persona (punto
                                2.3) y el del artículo o su rubro, que es lo
                                que el cliente carga como "descuento". Tienen
                                que cumplirse los dos, así que manda el más
                                chico de los que existan. */}
                            <div className="mt-1 flex items-center justify-end gap-1">
                              <span
                                className="text-[10px] text-slate-400"
                                title={textoTope(descuentoMaximo, topeLinea)}
                              >
                                Desc.{topeEfectivo != null && (
                                  <span className="ml-0.5 text-slate-300">máx {topeEfectivo}%</span>
                                )}
                              </span>
                              <NumeroEditable
                                value={descuentoPctDe(item)}
                                onChange={(d) => {
                                  // Se corta acá para avisar en el momento; el
                                  // límite de verdad lo aplica el servidor al
                                  // confirmar la venta.
                                  const tope = topeEfectivo ?? 100;
                                  const dOk = Math.min(Math.max(0, d), tope);
                                  // Recortar sin decirlo se lee como "me dejó".
                                  setAvisoTope(d > tope ? { idx, pidio: d, aplicado: dOk } : null);
                                  const base = item.precio_venta_original || item.precio_venta || 0;
                                  updateItemCampo(idx, { precio_venta: Math.round(base * (1 - dOk / 100)) });
                                }}
                                min={0}
                                // Sin `max`: el campo recortaba el número ANTES
                                // de avisar. Si alguien escribía 30 con tope 10,
                                // el handler recibía 10 y nunca se enteraba de
                                // que había pedido más, así que no salía el
                                // aviso ni el botón de autorización. El recorte
                                // lo hace el handler, que sí ve lo que se
                                // escribió.
                                fallback={0}
                                className="w-14 rounded border border-slate-200 px-1 py-0.5 text-right text-[11px] tabular-nums"
                              />
                              <span className="text-[10px] text-slate-400">%</span>
                            </div>
                            {avisoTope?.idx === idx && !pedidos[idx] && (
                              <div className="mt-1 space-y-1">
                                <p className="text-[10px] font-medium leading-tight text-amber-700">
                                  Escribiste {avisoTope.pidio}%, pero el tope de esta línea es{" "}
                                  {topeEfectivo}%: se aplicó {avisoTope.aplicado}%.
                                </p>
                                <button
                                  type="button"
                                  onClick={() => void pedirAutorizacion(idx, avisoTope.pidio)}
                                  className="rounded border border-amber-300 bg-amber-50 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800 hover:bg-amber-100"
                                >
                                  Pedir autorización al administrador
                                </button>
                              </div>
                            )}
                            {pedidos[idx] && (
                              <p className={`mt-1 text-[10px] font-medium leading-tight ${
                                pedidos[idx].estado === "pendiente" ? "text-slate-500"
                                : pedidos[idx].estado === "rechazada" ? "text-red-700"
                                : "text-emerald-700"
                              }`}>
                                {pedidos[idx].estado === "pendiente" && `Esperando al administrador por ${pedidos[idx].pct}%…`}
                                {pedidos[idx].estado === "rechazada" && (
                                  <>Rechazado{pedidos[idx].porQuien ? ` por ${pedidos[idx].porQuien}` : ""}
                                  {pedidos[idx].motivo ? `: ${pedidos[idx].motivo}` : "."}</>
                                )}
                                {(pedidos[idx].estado === "aprobada" || pedidos[idx].estado === "usada") && (
                                  <>Autorizado {pedidos[idx].pct}%{pedidos[idx].porQuien ? ` por ${pedidos[idx].porQuien}` : ""}.</>
                                )}
                              </p>
                            )}
                          </td>
                          {/* Stock */}
                          <td className="px-3 py-2.5 text-right">
                            <span className={`text-xs font-semibold tabular-nums ${!controla ? "text-slate-400" : stockBajo ? "text-red-600" : "text-slate-600"}`}>
                              {!controla ? "—" : stock}
                            </span>
                          </td>
                          {/* Subtotal (total de línea) */}
                          <td className="px-3 py-2.5 text-right">
                            <span className="text-sm font-bold tabular-nums text-slate-900">{formatGs(item.total_linea)}</span>
                          </td>
                          {/* Quitar */}
                          <td className="px-2 py-2.5 text-center whitespace-nowrap">
                            {!esManual && (
                              <button
                                type="button"
                                onClick={() => setVerMovs({ id: item.producto_id, nombre: item.producto_nombre })}
                                className="rounded p-1.5 text-slate-400 hover:bg-sky-50 hover:text-sky-700"
                                title="Lo que entró y salió de este producto"
                              >
                                <History className="h-4 w-4" />
                              </button>
                            )}
                            {esAdminCaja && !esManual && (
                              <button
                                type="button"
                                onClick={() => abrirEdicionProducto(item.producto_id)}
                                className="rounded p-1.5 text-slate-400 hover:bg-sky-50 hover:text-sky-700"
                                title="Editar el producto"
                              >
                                <Pencil className="h-4 w-4" />
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => handleEliminarLinea(idx)}
                              className="rounded p-1.5 text-slate-400 hover:bg-red-50 hover:text-red-600"
                              title="Quitar producto"
                            >
                              <Trash2 className="h-4 w-4" />
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {/* Totales + Cobro (vuelto). Cuando hay pago mixto, ensancha
                  para dar aire al editor de multiples pagos. */}
              <div className="mt-5 flex justify-end">
                <div className={`w-full space-y-3 ${pagoMixto ? "lg:w-full" : "lg:w-80"}`}>
                  <div className="space-y-1.5">
                    <div className="flex justify-between text-sm text-gray-600">
                      <span>Subtotal</span>
                      <span className="tabular-nums font-medium">{formatGs(totalSubtotal)}</span>
                    </div>
                    <div className="flex justify-between text-sm text-gray-600">
                      <span>IVA</span>
                      <span className="tabular-nums font-medium">
                        {totalIva > 0 ? formatGs(totalIva) : "—"}
                      </span>
                    </div>
                    <div className="flex justify-between text-base font-bold text-gray-900 pt-2 border-t border-gray-200">
                      <span>TOTAL</span>
                      <span className="tabular-nums">{formatGs(totalGeneral)}</span>
                    </div>

                    {/* ── Anticipo del cliente (punto 5.6) ──────────────────
                        Aparece solo si este cliente dejó plata a cuenta. La
                        plata ya entró al cajón en su día: lo que baja es lo
                        que el cliente paga HOY, no el valor de la venta. */}
                    {tipoVenta === "CONTADO" && anticipoSaldo > 0 && (
                      <div className="mt-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2">
                        <div className="flex items-baseline justify-between gap-2">
                          <p className="text-[11px] font-medium text-emerald-800">
                            Anticipo a favor
                          </p>
                          <span className="text-[11px] font-bold tabular-nums text-emerald-800">
                            {formatGs(anticipoSaldo)}
                          </span>
                        </div>
                        <div className="mt-1.5 flex items-center gap-1.5">
                          <input
                            type="number"
                            min={0}
                            step={1}
                            value={anticipoUsar}
                            onChange={(e) => setAnticipoUsar(e.target.value)}
                            placeholder="Usar 0"
                            className="w-28 rounded-lg border border-emerald-300 bg-white px-2 py-1 text-sm tabular-nums focus:outline-none focus:ring-2 focus:ring-emerald-400"
                          />
                          <button
                            type="button"
                            onClick={() =>
                              setAnticipoUsar(
                                String(Math.min(Math.round(anticipoSaldo), Math.round(totalGeneral)))
                              )
                            }
                            className="rounded-lg bg-emerald-600 px-2 py-1 text-[11px] font-semibold text-white hover:bg-emerald-700"
                          >
                            Usar todo
                          </button>
                          {anticipoUsar !== "" && (
                            <button
                              type="button"
                              onClick={() => setAnticipoUsar("")}
                              className="rounded-lg px-2 py-1 text-[11px] font-medium text-emerald-800 underline hover:text-emerald-900"
                            >
                              Quitar
                            </button>
                          )}
                        </div>
                        {anticipoAplicado > 0 ? (
                          <p className="mt-1 text-[11px] leading-snug text-emerald-800">
                            {(presupuestoId || pedidoId) && anticipoAutocargado.current
                              ? "Se aplicó solo el anticipo que el cliente dejó. "
                              : ""}
                            Se descuentan {formatGs(anticipoAplicado)} de esta venta.
                            {anticipoSaldo - anticipoAplicado > 0
                              ? ` Le sobran ${formatGs(anticipoSaldo - anticipoAplicado)} de anticipo, que le quedan a favor para otra compra.`
                              : " Con esto se usa todo su anticipo."}
                          </p>
                        ) : (
                          <p className="mt-1 text-[11px] leading-snug text-emerald-700">
                            Dejó esta plata a cuenta. Poné cuánto usar en esta venta.
                          </p>
                        )}
                      </div>
                    )}

                    {anticipoAplicado > 0 && (
                      <div className="flex justify-between border-t border-emerald-200 pt-2 text-base font-bold text-emerald-800">
                        <span>A PAGAR HOY</span>
                        <span className="tabular-nums">{formatGs(aPagar)}</span>
                      </div>
                    )}

                    {/* Si falta la migración, el anticipo no se puede usar
                        todavía. Se dice una vez, donde se iba a usar. */}
                    {anticipoAviso && clienteId && (
                      <p className="mt-1 text-[11px] leading-snug text-amber-600">{anticipoAviso}</p>
                    )}

                    {/* Rentabilidad de la venta (punto 1.7). Solo admin. */}
                    {verMargenes && items.length > 0 && resumenMargen.costo > 0 && (
                      <div className="mt-2 rounded-lg bg-slate-50 px-3 py-2 ring-1 ring-slate-200">
                        <div className="flex justify-between text-[12px] text-slate-500">
                          <span>Costo sin IVA</span>
                          <span className="tabular-nums">{formatGs(resumenMargen.costo)}</span>
                        </div>
                        <div className="flex justify-between text-[12px] text-slate-500">
                          <span>Venta sin IVA</span>
                          <span className="tabular-nums">{formatGs(resumenMargen.venta)}</span>
                        </div>
                        <div className="flex justify-between text-[12px] text-slate-500">
                          <span>Utilidad bruta</span>
                          <span className="tabular-nums font-medium text-slate-700">
                            {formatGs(resumenMargen.ganancia)}
                          </span>
                        </div>
                        {/* Por qué la ganancia no es precio − costo: esta es la
                            plata del fisco que estaba adentro de esa resta. */}
                        {Math.round(resumenMargen.iva_diferencia) !== 0 && (
                          <p className="text-[11px] leading-snug text-slate-400">
                            Ya se le descontó {formatGs(resumenMargen.iva_diferencia)} de diferencia de
                            IVA entre la venta y el costo.
                          </p>
                        )}
                        <div className="mt-1 flex justify-between border-t border-slate-200 pt-1 text-[12px]">
                          <span className="text-slate-500">
                            Remarcación {pct(resumenMargen.remarcacion)}
                          </span>
                          <span className={`font-bold tabular-nums ${colorMargen(resumenMargen.margen)}`}>
                            Margen bruto {pct(resumenMargen.margen)}
                          </span>
                        </div>
                        {resumenMargen.sinCosto > 0 && (
                          <p className="mt-1 text-[11px] leading-snug text-amber-600">
                            {resumenMargen.sinCosto}{" "}
                            {resumenMargen.sinCosto === 1 ? "artículo no tiene" : "artículos no tienen"}{" "}
                            costo cargado: la utilidad real es menor que la que figura acá.
                          </p>
                        )}
                      </div>
                    )}
                  </div>

                  {/* El cobro se hace en «Finalizar venta» (F9), estilo JM. */}
                  {COBRO_EN_PANTALLA && tipoVenta === "CONTADO" && (
                    <div className="bg-slate-50 border border-slate-200 rounded-lg p-3 space-y-2.5">
                      <div className="flex items-center justify-between">
                        <p className="text-[11px] font-semibold text-gray-500 uppercase tracking-wider">Cobro</p>
                        <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-600 cursor-pointer select-none">
                          <input
                            type="checkbox"
                            checked={pagoMixto}
                            onChange={(e) => setPagoMixto(e.target.checked)}
                            className="h-3.5 w-3.5 rounded border-slate-300 text-[#4FAEB2] focus:ring-[#4FAEB2]"
                          />
                          Pago mixto
                        </label>
                      </div>

                      {pagoMixto && (
                        <PagosMixtoEditor
                          pagos={pagosMixto}
                          onChange={setPagosMixto}
                          // Lo que se reparte entre medios es lo que se cobra
                          // hoy: la parte del anticipo ya se cobró en su día.
                          total={aPagar}
                          entidades={entidades}
                          formatGs={formatGs}
                        />
                      )}

                      {!pagoMixto && (
                      <div className="grid grid-cols-2 gap-1.5">
                        {([
                          { v: "efectivo", label: "Efectivo" },
                          { v: "transferencia", label: "Transferencia" },
                          { v: "tarjeta", label: "Tarjeta/Débito" },
                          { v: "cheque", label: "Cheque" },
                        ] as { v: MetodoPago; label: string }[]).map((m) => (
                          <button
                            key={m.v}
                            type="button"
                            onClick={() => handleSelectMetodo(m.v)}
                            className={`text-xs py-2 rounded-lg border transition-colors ${
                              metodoPago === m.v
                                ? "border-[#4FAEB2] bg-[#4FAEB2]/10 text-[#4FAEB2] font-medium"
                                : "border-slate-200 bg-white text-slate-600 hover:bg-slate-50"
                            }`}
                          >
                            {m.label}
                          </button>
                        ))}
                      </div>
                      )}

                      {/* Efectivo: monto recibido + vuelto, sin datos extra */}
                      {!pagoMixto && metodoPago === "efectivo" && (
                        <div className="space-y-1.5">
                          <MontoInput
                            value={montoRecibido}
                            onChange={(n) => setMontoRecibido(String(n))}
                            placeholder="Monto recibido (Gs.)"
                            className={inputClass}
                            decimals={false}
                          />
                          {montoRecibidoNum > 0 && (
                            <div className="flex justify-between text-sm">
                              <span className="text-gray-600">{vuelto >= 0 ? "Vuelto" : "Falta"}</span>
                              <span className={`font-bold tabular-nums ${vuelto >= 0 ? "text-emerald-600" : "text-red-600"}`}>
                                {formatGs(Math.abs(vuelto))}
                              </span>
                            </div>
                          )}
                        </div>
                      )}

                      {/* Transferencia / Tarjeta: resumen compacto + editar */}
                      {!pagoMixto && (metodoPago === "transferencia" || metodoPago === "tarjeta") && (
                        <div className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs space-y-1">
                          <div className="flex items-center justify-between">
                            <span className="font-medium text-slate-700">
                              {metodoPago === "transferencia" ? "Transferencia" : "Tarjeta / Débito"}
                            </span>
                            <button type="button" onClick={() => { setEntidadQuery(""); setCobroModalOpen(true); }} className="text-sky-600 font-medium hover:underline">
                              Editar
                            </button>
                          </div>
                          <p className="text-slate-500">
                            Entidad: <span className="text-slate-700">{entidadSel ? `${entidadSel.codigo ? entidadSel.codigo + " · " : ""}${entidadSel.nombre}` : "— sin especificar —"}</span>
                          </p>
                          {pagoReferencia.trim() && <p className="text-slate-500">Comprobante: <span className="text-slate-700">{pagoReferencia}</span></p>}
                          {metodoPago === "transferencia" && pagoTitular.trim() && (
                            <p className="text-slate-500">Titular: <span className="text-slate-700">{pagoTitular}</span></p>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </>
          )}

          {/* Error confirmar */}
          {errorVenta && (
            <div className="mt-4 flex items-start gap-2 bg-red-50 border border-red-200 rounded-lg px-4 py-3 text-xs text-red-700">
              <AlertTriangle className="h-4 w-4 leading-none mt-0.5" aria-hidden />
              <span className="font-medium">{errorVenta}</span>
            </div>
          )}

          {/* Un pedido sin contestar frena la venta. Se dice por qué y se da la
              salida, porque el cliente está parado en el mostrador. */}
          {/* Un presupuesto sin stock no se puede cobrar. Se dice con el
              detalle de qué falta y cuánto: "no se puede" a secas deja al
              cajero sin nada que contestarle al cliente. */}
          {presuSinStock && (
            <div className="mt-6 rounded-lg border border-rose-300 bg-rose-50 px-4 py-3">
              <p className="text-sm font-semibold text-rose-900">
                Este presupuesto no se puede cobrar todavía
              </p>
              <p className="mt-0.5 text-xs leading-snug text-rose-800">{presuSinStock}</p>
              <p className="mt-1.5 text-xs leading-snug text-rose-800">
                Cotizar sin stock está bien —para eso está el presupuesto— pero facturar es
                entregar. Hay que comprar la mercadería, o sacarle al presupuesto lo que no hay.
              </p>
            </div>
          )}

          {lineasEsperando.length > 0 && (
            <div className="mt-6 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3">
              <p className="text-sm font-semibold text-amber-900">
                Esperando la autorización del administrador
              </p>
              <p className="mt-0.5 text-xs text-amber-800">
                {lineasEsperando.length === 1
                  ? `Pediste ${lineasEsperando[0]!.pct}% de descuento en ${items[lineasEsperando[0]!.idx]?.producto_nombre ?? "una línea"} y todavía no te contestaron.`
                  : `Hay ${lineasEsperando.length} descuentos pedidos y todavía sin contestar.`}
                {" "}La venta no se puede confirmar hasta que respondan. Si el
                cliente no quiere esperar, cobrala con el descuento que ya está
                cargado, que es el tope de esa línea.
              </p>
              <button
                type="button"
                onClick={() => {
                  // Se descarta el pedido en esta pantalla y la línea queda con
                  // el descuento recortado, que es el que ya está cargado. El
                  // pedido vence solo a los 15 minutos, así que no queda nada
                  // vivo si el administrador lo contesta tarde.
                  setPedidos((prev) => {
                    const next = { ...prev };
                    for (const l of lineasEsperando) delete next[l.idx];
                    return next;
                  });
                }}
                className="mt-2 rounded-lg border border-amber-400 bg-white px-3 py-1.5 text-xs font-semibold text-amber-900 hover:bg-amber-100"
              >
                Cobrar con el tope y no esperar
              </button>
            </div>
          )}

          {/* Acciones — stack vertical full-width en mobile (mas facil de tappear),
              fila en sm+. Confirmar en orden visual primero (primary). */}
          <div className="mt-6 flex flex-col-reverse sm:flex-row gap-3">
            <button
              type="button"
              onClick={() => router.push("/ventas")}
              className="border border-slate-200 px-6 py-3 rounded-lg text-sm hover:bg-slate-50 transition-colors min-h-[48px] w-full sm:w-auto"
            >
              Cancelar
            </button>
            <button
              type="button"
              onClick={() => { setErrorVenta(null); setFinalizarOpen(true); }}
              disabled={!ventaValida || guardando}
              aria-busy={guardando}
              title={
                !clienteId
                  ? "Elegí el cliente para poder finalizar la venta."
                  : presuSinStock
                  ? "Falta stock para entregar este presupuesto: no se puede facturar."
                  : lineasEsperando.length > 0
                    ? "Hay un descuento esperando la autorización del administrador."
                    : undefined
              }
              className="bg-[#4FAEB2] hover:bg-[#3F8E91] text-white px-6 py-3 rounded-lg text-sm font-medium transition-colors shadow-sm disabled:opacity-40 disabled:cursor-not-allowed min-h-[48px] w-full sm:w-auto"
            >
              {guardando ? "Guardando…" : <>Finalizar venta <span className="ml-1 rounded bg-white/20 px-1.5 py-0.5 text-[10px]">F9</span></>}
            </button>
          </div>

        </div>

      </form>

      <ProductPickerModal
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
        onAgregar={handleAgregarDesdePicker}
        excludeIds={items.map((i) => i.producto_id)}
        moneda={moneda}
        tipoCambio={tipoCambioNum}
        ivaDefault="10%"
        tipoPrecioDefault={clienteSel?.nivel_precio ?? "minorista"}
        clienteId={clienteSel?.id ?? null}
        precioEditable={esAdminCaja}
      />

      {verMovs && <MovimientosProductoModal productoId={verMovs.id} nombre={verMovs.nombre} onClose={() => setVerMovs(null)} />}

      {editandoProd && (
        // La ficha COMPLETA del producto, la misma de Inventario (pedido del
        // cliente). Al guardar, las líneas de esta venta toman lo nuevo.
        <div className="fixed inset-0 z-[70] flex items-start justify-center overflow-y-auto bg-slate-900/40 p-4 backdrop-blur-sm"
          onClick={(e) => { if (e.target === e.currentTarget) setEditandoProd(null); }}>
          <div className="relative my-6 w-full max-w-4xl rounded-xl bg-slate-50 p-4 shadow-2xl">
            <button type="button" onClick={() => setEditandoProd(null)} aria-label="Cerrar"
              className="absolute right-3 top-3 z-10 rounded p-1 text-slate-400 hover:bg-slate-200"><X className="h-5 w-5" /></button>
            <EditarProductoForm
              productoId={editandoProd.id}
              onCancelar={() => setEditandoProd(null)}
              onGuardado={(p) => productoEditado({
                id: p.id,
                nombre: p.nombre,
                precio_venta: Number(p.precio_venta) || 0,
                precio_mayorista: (p as { precio_mayorista?: number | null }).precio_mayorista ?? null,
                precio_distribuidor: (p as { precio_distribuidor?: number | null }).precio_distribuidor ?? null,
                tipo_iva: (p.tipo_iva as ProductoEditable["tipo_iva"]) ?? "10%",
              })}
            />
          </div>
        </div>
      )}

      {verDatosCliente && clienteSel && esAdminCaja && (
        <DatosClienteModal
          clienteId={clienteSel.id}
          onClose={() => { setVerDatosCliente(false); void refrescarCliente(clienteSel.id); }}
          onGuardado={() => void refrescarCliente(clienteSel.id)}
        />
      )}
      {verHistorial && clienteSel && (
        <HistorialClienteModal
          clienteId={clienteSel.id}
          clienteNombre={clienteSel.label}
          onClose={() => setVerHistorial(false)}
        />
      )}

      {showCrearCliente && (
        <NuevoClienteRapidoModal
          nombreInicial={clienteQuery.trim() || undefined}
          onClose={() => setShowCrearCliente(false)}
          onCreado={(c: NuevoClienteCreado) =>
            handleClienteCreado({ id: c.id, label: c.nombre, ruc: c.ruc, usa_nota_remision: false })
          }
        />
      )}

      {/* Modal de cobro (transferencia / tarjeta-débito) */}
      {finalizarOpen && (
        <FinalizarVentaModal
          total={tipoVenta === "CREDITO" ? totalGeneral : aPagar}
          cantidadItems={items.length}
          forma={formaPago}
          onForma={elegirForma}
          puedeFacturar={modoSifen || modoAutoimpresor}
          tipoDocumento={tipoDocumento}
          onTipoDocumento={setTipoDocumento}
          clienteNombre={clienteSel?.label ?? null}
          montoRecibido={montoRecibido}
          onMontoRecibido={setMontoRecibido}
          registrarDiferencia={registrarDiferencia}
          onRegistrarDiferencia={setRegistrarDiferencia}
          resumenPago={entidadSel || pagoReferencia.trim()
            ? [entidadSel?.nombre, pagoReferencia.trim() ? `Comp. ${pagoReferencia.trim()}` : null].filter(Boolean).join(" · ")
            : null}
          onEditarPago={() => { setEntidadQuery(""); setCobroModalOpen(true); }}
          plazoDias={plazoDias}
          onPlazoDias={setPlazoDias}
          creditoAviso={credito
            ? credito.limite === 0
              ? "Este cliente no tiene crédito habilitado."
              : credito.disponible != null
                ? `Crédito disponible: ${formatGs(credito.disponible)}${credito.dias != null ? ` · plazo acordado ${credito.dias} días` : ""}.`
                : null
            : null}
          editorMixto={
            <PagosMixtoEditor
              pagos={pagosMixto}
              onChange={setPagosMixto}
              total={aPagar}
              entidades={entidades}
              formatGs={formatGs}
            />
          }
          montoEfectivo={efectivoComplemento}
          onMontoEfectivo={setEfectivoComplemento}
          puedeConfirmar={ventaValida && transferenciaOk && (pagoMixto || metodoPago !== "efectivo" || Math.round(montoRecibidoNum) >= Math.round(aPagar))}
          guardando={guardando}
          error={errorVenta}
          onConfirmar={() => { setErrorVenta(null); void enviarVenta(); }}
          onClose={() => setFinalizarOpen(false)}
        />
      )}

      {cobroModalOpen && (metodoPago === "transferencia" || metodoPago === "tarjeta") && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={() => setCobroModalOpen(false)}>
          <div className="w-full max-w-sm rounded-xl border border-slate-200 bg-white p-5 shadow-xl space-y-3" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-slate-800">
                {metodoPago === "transferencia" ? "Datos de transferencia" : "Datos de tarjeta / débito"}
              </h3>
              <button type="button" onClick={() => setCobroModalOpen(false)} className="text-slate-400 hover:text-slate-700 text-lg leading-none"><X className="h-4 w-4" /></button>
            </div>

            <div>
              <label className="block text-xs text-gray-600 mb-1">
                {metodoPago === "tarjeta" ? "Entidad / banco / POS" : "Entidad / banco"}
              </label>
              <input
                type="text"
                value={entidadQuery}
                onChange={(e) => setEntidadQuery(e.target.value)}
                placeholder="Buscar por código o nombre…"
                className={inputClass}
                autoFocus
              />
              <div className="mt-1 max-h-40 overflow-auto rounded-lg border border-slate-100">
                {entidadesFiltradas.length === 0 ? (
                  <p className="px-3 py-2 text-xs text-gray-400">Sin entidades. Cargalas en Configuración → Entidades bancarias.</p>
                ) : (
                  entidadesFiltradas.map((en) => (
                    <button
                      key={en.id}
                      type="button"
                      onClick={() => { setPagoEntidadId(en.id); setEntidadQuery(""); }}
                      className={`block w-full text-left px-3 py-1.5 text-sm hover:bg-slate-50 ${pagoEntidadId === en.id ? "bg-sky-50" : ""}`}
                    >
                      {en.codigo && <span className="font-mono text-xs text-slate-400 mr-2">{en.codigo}</span>}
                      {en.nombre}
                    </button>
                  ))
                )}
              </div>
              {entidadSel && <p className="mt-1 text-[11px] text-emerald-600">Seleccionada: {entidadSel.nombre}</p>}
            </div>

            {metodoPago === "transferencia" && (
              <div>
                <label className="block text-xs text-gray-600 mb-1">Titular que transfirió</label>
                <input type="text" value={pagoTitular} onChange={(e) => setPagoTitular(e.target.value)} placeholder="Nombre del titular" className={inputClass} />
              </div>
            )}

            <div>
              <label className="block text-xs text-gray-600 mb-1">N° de comprobante / referencia</label>
              <input type="text" value={pagoReferencia} onChange={(e) => setPagoReferencia(e.target.value)} placeholder="Comprobante / transacción" className={inputClass} />
            </div>

            <button type="button" onClick={() => setCobroModalOpen(false)} className="w-full rounded-lg bg-[#4FAEB2] py-2 text-sm font-medium text-white hover:bg-[#3F8E91]">
              Listo
            </button>
          </div>
        </div>
      )}

      {/* Modal de confirmación: venta sin stock suficiente */}
      {confirmSinStockOpen && faltantes.length > 0 && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={() => setConfirmSinStockOpen(false)}>
          <div className="w-full max-w-lg rounded-xl border border-slate-200 bg-white p-5 shadow-xl space-y-4" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-start gap-2">
              <AlertTriangle className="h-5 w-5 text-amber-500 leading-none" aria-hidden />
              <div>
                <h3 className="text-sm font-semibold text-slate-800">No hay stock para facturar</h3>
                <p className="text-xs text-slate-500 mt-0.5">Ajustá la cantidad, sacá la línea, o cargá el stock y volvé a intentar.</p>
              </div>
            </div>

            <div className="overflow-x-auto rounded-lg border border-slate-200">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="bg-slate-50 text-slate-600 text-xs">
                    <th className="py-2 px-3 font-medium">Producto / Insumo</th>
                    <th className="py-2 px-3 font-medium text-right">Stock actual</th>
                    <th className="py-2 px-3 font-medium text-right">Solicitado</th>
                    <th className="py-2 px-3 font-medium text-right">Faltante</th>
                  </tr>
                </thead>
                <tbody>
                  {faltantes.map((f) => (
                    <tr key={f.producto_id} className="border-t border-slate-100">
                      <td className="py-2 px-3">
                        <span className="font-medium text-slate-800">{f.nombre}</span>
                        <span className={`ml-2 rounded-full px-1.5 py-0.5 text-[10px] font-semibold ${f.tipo === "insumo" ? "bg-amber-100 text-amber-700" : "bg-slate-100 text-slate-600"}`}>
                          {f.tipo === "insumo" ? "Insumo" : "Producto"}
                        </span>
                      </td>
                      <td className="py-2 px-3 text-right tabular-nums">{f.stock_actual}</td>
                      <td className="py-2 px-3 text-right tabular-nums">{f.solicitado}</td>
                      <td className="py-2 px-3 text-right tabular-nums font-semibold text-red-600">{f.faltante}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="flex justify-end">
              <button type="button" onClick={() => setConfirmSinStockOpen(false)} className="rounded-lg bg-[#4FAEB2] px-4 py-2 text-sm font-medium text-white hover:bg-[#3F8E91]">
                Entendido
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Panel post-venta: abrir ticket y (si aplica) nota de remisión */}
      {postVenta && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-6 shadow-xl space-y-4 text-center">
            <CheckCircle2 className="h-8 w-8" aria-hidden />
            <div>
              <h3 className="text-base font-semibold text-slate-800">Venta {postVenta.numero} registrada</h3>
              {postVenta.credito && (
                <p className="mt-1 text-sm font-medium text-amber-700">Venta a crédito registrada. Cuenta por cobrar generada.</p>
              )}
              {postVenta.generaNota && (
                <p className="mt-1 text-sm text-sky-700">Esta venta genera nota de remisión.</p>
              )}
              <p className="mt-1 text-xs text-gray-400">
                Si tu navegador bloqueó las pestañas, abrí los documentos con estos botones.
              </p>
            </div>

            <div className="grid grid-cols-1 gap-2">
              <a
                href={`/api/ventas/${postVenta.id}/comprobante-a4`}
                target="_blank"
                rel="noopener"
                className="rounded-lg bg-[#4FAEB2] px-4 py-2.5 text-sm font-medium text-white hover:bg-[#3F8E91]"
              >
                Abrir ticket
              </a>
              {postVenta.generaNota && (
                <a
                  href={`/api/ventas/${postVenta.id}/ticket?tipo=remision&auto=1`}
                  target="_blank"
                  rel="noopener"
                  className="rounded-lg border border-sky-300 bg-sky-50 px-4 py-2.5 text-sm font-medium text-sky-700 hover:bg-sky-100"
                >
                  Abrir nota de remisión
                </a>
              )}
              {/* Recibo de dinero solo para venta contado (en crédito el recibo sale al cobrar). */}
              {!postVenta.credito && (
                <button
                  type="button"
                  onClick={async () => {
                    const r = await generarYAbrirRecibo({ origen: "venta_contado", venta_id: postVenta.id });
                    if (!r.ok) setErrorVenta(r.error ?? "No se pudo generar el recibo.");
                  }}
                  className="rounded-lg border border-[#4FAEB2]/40 bg-[#4FAEB2]/[0.08] px-4 py-2.5 text-sm font-medium text-[#3F8E91] hover:bg-[#4FAEB2]/[0.16]"
                >
                  Generar recibo de dinero
                </button>
              )}
            </div>

            <div className="flex flex-col-reverse sm:flex-row gap-2 sm:justify-center pt-1">
              <button
                type="button"
                onClick={() => { setPostVenta(null); router.push("/ventas"); }}
                className="rounded-lg border border-slate-200 px-4 py-2 text-sm text-slate-600 hover:bg-slate-50"
              >
                Ir a ventas
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// ── Combobox rubro con búsqueda (paleta Zentra) ───────────────────────────
// ── Editor de pago mixto (2+ metodos por venta) ───────────────────────────────
type PagoMixtoLinea = {
  metodo: "efectivo" | "transferencia" | "tarjeta" | "cheque";
  monto: string;
  entidad_id: string;
  referencia: string;
  titular: string;
};

function PagosMixtoEditor({
  pagos,
  onChange,
  total,
  entidades,
  formatGs,
}: {
  pagos: PagoMixtoLinea[];
  onChange: (next: PagoMixtoLinea[]) => void;
  total: number;
  entidades: { id: string; codigo: string | null; nombre: string; tipo: string | null }[];
  formatGs: (n: number) => string;
}) {
  const suma = pagos.reduce((s, p) => s + (Number(p.monto) || 0), 0);
  const restante = total - suma;

  function update(i: number, patch: Partial<PagoMixtoLinea>) {
    const next = pagos.map((p, idx) => (idx === i ? { ...p, ...patch } : p));
    onChange(next);
  }
  function add() {
    onChange([
      ...pagos,
      { metodo: "efectivo", monto: "", entidad_id: "", referencia: "", titular: "" },
    ]);
  }
  function remove(i: number) {
    if (pagos.length <= 1) return;
    onChange(pagos.filter((_, idx) => idx !== i));
  }
  function autoCompletar(i: number) {
    if (restante <= 0) return;
    const actual = Number(pagos[i].monto) || 0;
    update(i, { monto: String(Math.round(actual + restante)) });
  }

  return (
    <div className="space-y-3">
      {pagos.map((p, i) => {
        const needEntidad = p.metodo === "transferencia" || p.metodo === "tarjeta" || p.metodo === "cheque";
        return (
        <div key={i} className="rounded-xl border border-slate-200 bg-white p-3">
          {/* Grid fijo: metodo | monto | entidad | ref | titular | +resto | ×
              Los slots de entidad/ref/titular quedan vacios en Efectivo para
              que +resto y × queden alineados verticalmente entre lineas.
              Se apila con flex en pantallas chicas. */}
          <div className="hidden md:grid grid-cols-[10rem_11rem_1fr_1fr_1fr_auto_auto] items-center gap-2">
            <Selector
              value={p.metodo}
              onChange={(e) => update(i, { metodo: e.target.value as PagoMixtoLinea["metodo"] })}
              className="h-11 rounded-lg border border-slate-200 bg-white px-2.5 text-sm font-medium"
            >
              <option value="efectivo">Efectivo</option>
              <option value="transferencia">Transferencia</option>
              <option value="tarjeta">Tarjeta/Débito</option>
              <option value="cheque">Cheque</option>
            </Selector>
            <input
              type="number"
              inputMode="numeric"
              value={p.monto}
              onChange={(e) => update(i, { monto: e.target.value })}
              placeholder="Monto (Gs.)"
              className="h-11 rounded-lg border border-slate-200 px-3 text-sm text-right tabular-nums font-semibold"
            />
            {needEntidad ? (
              <Selector
                value={p.entidad_id}
                onChange={(e) => update(i, { entidad_id: e.target.value })}
                className="h-11 min-w-0 rounded-lg border border-slate-200 bg-white px-2.5 text-sm"
              >
                <option value="">— Entidad —</option>
                {entidades.map((e) => (
                  <option key={e.id} value={e.id}>
                    {e.codigo ? `${e.codigo} · ` : ""}
                    {e.nombre}
                  </option>
                ))}
              </Selector>
            ) : <div />}
            {needEntidad ? (
              <input
                type="text"
                value={p.referencia}
                onChange={(e) => update(i, { referencia: e.target.value })}
                placeholder="Comprobante / ref."
                className="h-11 min-w-0 rounded-lg border border-slate-200 px-3 text-sm"
              />
            ) : <div />}
            {needEntidad && p.metodo === "transferencia" ? (
              <input
                type="text"
                value={p.titular}
                onChange={(e) => update(i, { titular: e.target.value })}
                placeholder="Titular"
                className="h-11 min-w-0 rounded-lg border border-slate-200 px-3 text-sm"
              />
            ) : <div />}
            <button
              type="button"
              onClick={() => autoCompletar(i)}
              disabled={restante <= 0}
              className="h-11 shrink-0 rounded-lg border border-[#4FAEB2]/40 bg-[#4FAEB2]/[0.08] px-3 text-xs font-bold text-[#3F8E91] hover:bg-[#4FAEB2]/[0.15] disabled:opacity-40"
              title="Poner el restante en este pago"
            >
              + resto
            </button>
            {pagos.length > 1 ? (
              <button
                type="button"
                onClick={() => remove(i)}
                className="h-11 w-11 shrink-0 rounded-lg border border-slate-200 text-slate-400 text-lg hover:bg-red-50 hover:text-red-600 hover:border-red-200"
                title="Quitar este pago"
              >
                ×
              </button>
            ) : <div className="w-11" />}
          </div>
          {/* Mobile: apilado */}
          <div className="md:hidden flex flex-wrap items-center gap-2">
            <Selector
              value={p.metodo}
              onChange={(e) => update(i, { metodo: e.target.value as PagoMixtoLinea["metodo"] })}
              className="h-11 flex-1 rounded-lg border border-slate-200 bg-white px-2.5 text-sm font-medium"
            >
              <option value="efectivo">Efectivo</option>
              <option value="transferencia">Transferencia</option>
              <option value="tarjeta">Tarjeta/Débito</option>
              <option value="cheque">Cheque</option>
            </Selector>
            <input
              type="number"
              inputMode="numeric"
              value={p.monto}
              onChange={(e) => update(i, { monto: e.target.value })}
              placeholder="Monto (Gs.)"
              className="h-11 flex-1 rounded-lg border border-slate-200 px-3 text-sm text-right tabular-nums font-semibold"
            />
            <button
              type="button"
              onClick={() => autoCompletar(i)}
              disabled={restante <= 0}
              className="h-11 rounded-lg border border-[#4FAEB2]/40 bg-[#4FAEB2]/[0.08] px-3 text-xs font-bold text-[#3F8E91] disabled:opacity-40"
            >+ resto</button>
            {pagos.length > 1 && (
              <button
                type="button"
                onClick={() => remove(i)}
                className="h-11 w-11 rounded-lg border border-slate-200 text-slate-400 text-lg"
              >×</button>
            )}
            {needEntidad && (
              <div className="w-full grid grid-cols-1 gap-2">
                <Selector value={p.entidad_id} onChange={(e) => update(i, { entidad_id: e.target.value })} className="h-10 rounded-lg border border-slate-200 bg-white px-2.5 text-sm">
                  <option value="">— Entidad —</option>
                  {entidades.map((e) => (
                    <option key={e.id} value={e.id}>{e.codigo ? `${e.codigo} · ` : ""}{e.nombre}</option>
                  ))}
                </Selector>
                <input type="text" value={p.referencia} onChange={(e) => update(i, { referencia: e.target.value })} placeholder="Comprobante / ref." className="h-10 rounded-lg border border-slate-200 px-3 text-sm" />
                {p.metodo === "transferencia" && (
                  <input type="text" value={p.titular} onChange={(e) => update(i, { titular: e.target.value })} placeholder="Titular" className="h-10 rounded-lg border border-slate-200 px-3 text-sm" />
                )}
              </div>
            )}
          </div>
        </div>
        );
      })}
      <button
        type="button"
        onClick={add}
        className="w-full text-sm py-2.5 rounded-lg border border-dashed border-slate-300 text-slate-600 hover:bg-white font-medium"
      >
        + Agregar pago
      </button>
      <div className="flex items-center justify-between pt-1 text-sm">
        <span className="text-slate-500">
          Total cobrado:{" "}
          <span className={`font-bold tabular-nums ${suma === total ? "text-emerald-600" : "text-slate-800"}`}>
            {formatGs(suma)}
          </span>
        </span>
        <span
          className={`font-bold tabular-nums ${
            restante === 0 ? "text-emerald-600" : restante > 0 ? "text-amber-600" : "text-red-600"
          }`}
        >
          {restante > 0 ? (
            `Falta ${formatGs(restante)}`
          ) : restante < 0 ? (
            `Sobra ${formatGs(-restante)}`
          ) : (
            <span className="inline-flex items-center gap-1"><Check className="h-4 w-4" aria-hidden /> Coincide</span>
          )}
        </span>
      </div>
    </div>
  );
}

function CategoriaCombo({
  value,
  onChange,
  options,
}: {
  value: string;
  onChange: (id: string) => void;
  options: { id: string; nombre: string }[];
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const wrapRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    const t = setTimeout(() => inputRef.current?.focus(), 30);
    return () => clearTimeout(t);
  }, [open]);

  useEffect(() => {
    function onDoc(e: MouseEvent) {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
        setQ("");
      }
    }
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, []);

  const selected = options.find((o) => o.id === value) ?? null;
  const nq = q.trim().toLowerCase();
  const filtered = nq
    ? options.filter((o) => o.nombre.toLowerCase().includes(nq))
    : options;

  return (
    <div ref={wrapRef} className="relative sm:w-56">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className={`flex h-12 w-full items-center justify-between gap-2 rounded-xl border-2 bg-white px-3 text-sm outline-none transition-all ${
          open || selected
            ? "border-[#4FAEB2] text-slate-800 ring-4 ring-[#4FAEB2]/15"
            : "border-[#4FAEB2]/30 text-slate-700 hover:border-[#4FAEB2]/60"
        }`}
      >
        <span className="truncate">
          {selected ? selected.nombre : "Todos los rubros"}
        </span>
        <ChevronDown
          className={`h-4 w-4 shrink-0 text-slate-400 transition-transform ${open ? "rotate-180" : ""}`}
        />
      </button>
      {open && (
        <div className="absolute right-0 top-full z-40 mt-2 w-full min-w-[16rem] overflow-hidden rounded-xl border border-2 border-[#4FAEB2]/25 bg-white shadow-[0_16px_40px_-12px_rgba(15,23,42,0.28)]">
          <div className="relative border-b border-slate-100 p-2">
            <Search className="pointer-events-none absolute left-4 top-1/2 h-4 w-4 -translate-y-1/2 text-[#4FAEB2]" />
            <input
              ref={inputRef}
              type="text"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Buscar rubro…"
              className="h-9 w-full rounded-lg border border-slate-200 bg-white pl-9 pr-3 text-sm text-slate-800 outline-none focus:border-[#4FAEB2] focus:ring-2 focus:ring-[#4FAEB2]/15"
            />
          </div>
          <ul className="max-h-72 overflow-y-auto py-1">
            <li>
              <button
                type="button"
                onClick={() => { onChange(""); setOpen(false); setQ(""); }}
                className={`flex w-full items-center gap-2 px-3 py-2 text-left text-sm transition-colors ${
                  !value ? "bg-[#4FAEB2]/10 font-semibold text-[#3F8E91]" : "text-slate-700 hover:bg-slate-50"
                }`}
              >
                Todos los rubros
              </button>
            </li>
            {filtered.length === 0 ? (
              <li className="px-3 py-2 text-center text-xs text-slate-400">Sin resultados.</li>
            ) : (
              filtered.map((c) => (
                <li key={c.id}>
                  <button
                    type="button"
                    onClick={() => { onChange(c.id); setOpen(false); setQ(""); }}
                    className={`flex w-full items-center gap-2 px-3 py-2 text-left text-sm transition-colors ${
                      value === c.id
                        ? "bg-[#4FAEB2]/10 font-semibold text-[#3F8E91]"
                        : "text-slate-700 hover:bg-slate-50"
                    }`}
                  >
                    <span className="truncate">{c.nombre}</span>
                  </button>
                </li>
              ))
            )}
          </ul>
        </div>
      )}
    </div>
  );
}
