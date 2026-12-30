import { NextRequest, NextResponse } from "next/server";
import { getTenantSupabaseFromAuth } from "@/lib/supabase/tenant-api";
import { fetchDataSchemaForEmpresaId } from "@/lib/supabase/empresa-data-schema";
import { successResponse, errorResponse } from "@/lib/api/response";
import { API_ERRORS } from "@/lib/api/errors";
import { getAutoimpresor } from "@/lib/facturacion/server/facturacion-modo-pg";
import { AutoimpresorError, emitirFacturaAutoimpresor } from "@/lib/facturacion/server/autoimpresor-emitir";
import { numeroALetras } from "@/lib/documentos/numero-a-letras";
import { htmlRellenoPreimpresa } from "@/lib/facturacion/preimpresa";
import { leerPreimpresa } from "@/lib/facturacion/server/preimpresa-config";

export const dynamic = "force-dynamic";

/**
 * POST /api/ventas/[id]/factura-autoimpresor — emite la factura (número del
 *      timbrado autoimpresor). Si ya tiene, devuelve la misma.
 * GET  /api/ventas/[id]/factura-autoimpresor — la hoja para imprimir:
 *      ORIGINAL (cliente) y DUPLICADO (archivo tributario), con los datos que
 *      pide la SET: emisor, RUC, timbrado y vigencia, número, condición de
 *      venta, cliente, IVA discriminado y total en letras. ?auto=1 imprime solo.
 */

export async function POST(request: NextRequest, ctxParams: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await ctxParams.params;
    const ctx = await getTenantSupabaseFromAuth(request);
    if (!ctx) return NextResponse.json(errorResponse(API_ERRORS.UNAUTHORIZED), { status: 401 });
    const schema = await fetchDataSchemaForEmpresaId(ctx.auth.empresa_id);
    const r = await emitirFacturaAutoimpresor({
      schemaRaw: schema,
      empresaId: ctx.auth.empresa_id,
      sucursalId: ctx.auth.sucursal_id ?? null,
      ventaId: id,
    });
    return NextResponse.json(successResponse(r));
  } catch (err) {
    if (err instanceof AutoimpresorError) {
      return NextResponse.json(errorResponse(err.message), { status: err.status });
    }
    const msg = err instanceof Error ? err.message : "";
    console.error("[/api/ventas/[id]/factura-autoimpresor POST]", msg);
    // Con el motivo de la base: «no está configurado» a secas no dejaba saber
    // qué faltaba (pedido del cliente: «dice que no está configurado»).
    if (/empresa_autoimpresor_config/.test(msg) && /does not exist/i.test(msg)) {
      return NextResponse.json(errorResponse(`No se pudo registrar la factura del talonario: ${msg}`), { status: 503 });
    }
    return NextResponse.json(errorResponse(`No se pudo emitir la factura: ${msg || "error desconocido"}`), { status: 500 });
  }
}

function esc(v: unknown): string {
  return String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
const gs = (v: number) => Math.round(Number(v) || 0).toLocaleString("es-PY");
function fecha(v: unknown): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(v ?? ""));
  return m ? `${m[3]}/${m[2]}/${m[1]}` : "—";
}

/** dd/mm/aaaa hh:mm en hora de Paraguay. */
function fechaHoraPy(v: unknown): string {
  const d = new Date(String(v ?? ""));
  if (Number.isNaN(d.getTime())) return fecha(v);
  const p = new Intl.DateTimeFormat("es-PY", { timeZone: "America/Asuncion", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(d);
  const g = (t: string) => p.find((x) => x.type === t)?.value ?? "";
  return `${g("day")}/${g("month")}/${g("year")} ${g("hour")}:${g("minute")}`;
}

export async function GET(request: NextRequest, ctxParams: { params: Promise<{ id: string }> }) {
  const { id } = await ctxParams.params;
  const ctx = await getTenantSupabaseFromAuth(request);
  if (!ctx) return new NextResponse("No autorizado", { status: 401 });
  const empresaId = ctx.auth.empresa_id;
  const sb = ctx.supabase;

  const vq = await sb.from("ventas").select("id, numero_control, fecha, tipo_venta, plazo_dias, factura_id").eq("empresa_id", empresaId).eq("id", id).maybeSingle();
  const v = vq.data as { numero_control?: string; fecha?: string; tipo_venta?: string; plazo_dias?: number | null; factura_id?: string | null } | null;
  if (!v) return new NextResponse("Venta no encontrada", { status: 404 });
  if (!v.factura_id) return new NextResponse("Esta venta no tiene factura emitida.", { status: 404 });

  const fq = await sb.from("facturas").select("numero_factura, fecha, tipo, cliente_razon_social, cliente_ruc, monto, created_at").eq("empresa_id", empresaId).eq("id", v.factura_id).maybeSingle();
  const f = fq.data as { numero_factura: string; fecha: string; created_at?: string | null; tipo: string; cliente_razon_social: string | null; cliente_ruc: string | null; monto: number } | null;
  if (!f) return new NextResponse("Factura no encontrada", { status: 404 });
  const iq = await sb.from("factura_items").select("descripcion, cantidad, precio_unitario, tipo_iva, total").eq("empresa_id", empresaId).eq("factura_id", v.factura_id);
  const items = (iq.data ?? []) as Array<{ descripcion: string; cantidad: number; precio_unitario: number; tipo_iva: string; total: number }>;

  const schema = await fetchDataSchemaForEmpresaId(empresaId);
  const cfg = await getAutoimpresor(schema, empresaId);

  /**
   * TALONARIO PREIMPRESO (lo que usa el cliente): se escriben solo los datos
   * variables, cada uno en su recuadro. El número ya viene impreso en la hoja:
   * se avisa cuál poner en la impresora para que coincida con el registrado.
   */
  const papel = await leerPreimpresa(schema, empresaId);
  if (papel.tipo_papel === "preimpresa") {
    let direccion = "";
    const vc = await sb.from("ventas").select("cliente_id").eq("empresa_id", empresaId).eq("id", id).maybeSingle();
    const cid = (vc.data as { cliente_id?: string | null } | null)?.cliente_id;
    if (cid) {
      const cq = await sb.from("clientes").select("*").eq("empresa_id", empresaId).eq("id", cid).maybeSingle();
      direccion = String((cq.data as { direccion?: string | null } | null)?.direccion ?? "");
    }
    // Código y peso del producto: se buscan por el renglón de la venta (la factura no guarda el producto).
    const vi = await sb.from("ventas_items").select("producto_id, producto_nombre, sku, cantidad").eq("empresa_id", empresaId).eq("venta_id", id);
    const vitems = (vi.data ?? []) as Array<{ producto_id: string | null; producto_nombre: string; sku: string; cantidad: number }>;
    const ids = Array.from(new Set(vitems.map((x) => x.producto_id).filter((x): x is string => !!x)));
    const prods = new Map<string, Record<string, unknown>>();
    if (ids.length) {
      const pq = await sb.from("productos").select("*").eq("empresa_id", empresaId).in("id", ids);
      for (const p of (pq.data ?? []) as Array<Record<string, unknown>>) prods.set(String(p.id), p);
    }
    const usados = new Set<number>();
    const datosItem = (it: { descripcion: string; cantidad: number }) => {
      let k = vitems.findIndex((x, i) => !usados.has(i) && x.producto_nombre === it.descripcion && Number(x.cantidad) === Number(it.cantidad));
      if (k < 0) k = vitems.findIndex((x, i) => !usados.has(i) && x.producto_nombre === it.descripcion);
      if (k < 0) return { codigo: "", peso: 0 };
      usados.add(k);
      const vit = vitems[k];
      const p = vit.producto_id ? prods.get(vit.producto_id) : undefined;
      const peso = Number(p?.peso ?? p?.peso_kg ?? p?.peso_unitario ?? 0) || 0;
      return { codigo: String(vit.sku ?? ""), peso };
    };
    const totalRelleno = items.reduce((acc, it) => acc + (Number(it.total) || 0), 0);
    const html = htmlRellenoPreimpresa(papel.formato, {
      fecha: fecha(f.fecha),
      // La condición sale de cómo se cargó la venta; si no la tiene, de la factura.
      credito: (v.tipo_venta ? String(v.tipo_venta) : String(f.tipo ?? "")).trim().toLowerCase().startsWith("cr"),
      nro_venta: String(v.numero_control ?? ""),
      nro_factura: String(f.numero_factura ?? ""),
      fecha_hora: fechaHoraPy(f.created_at ?? f.fecha),
      razon_social: String(f.cliente_razon_social ?? ""),
      ruc: String(f.cliente_ruc ?? ""),
      direccion,
      items: items.map((it) => {
        const tasa = String(it.tipo_iva ?? "10%").toUpperCase();
        const di = datosItem(it);
        return {
          codigo: di.codigo,
          peso_unitario: di.peso,
          cantidad: Number(it.cantidad) || 0,
          descripcion: String(it.descripcion ?? ""),
          precio: Number(it.precio_unitario) || 0,
          tasa: tasa.startsWith("EX") ? "EX" as const : tasa.startsWith("5") ? "5" as const : "10" as const,
          total: Number(it.total) || 0,
        };
      }),
      total_letras: numeroALetras(totalRelleno),
    }, {
      titulo: `Factura ${f.numero_factura}`,
      aviso: `Poné en la impresora la próxima hoja del talonario (timbrado ${cfg.timbrado_numero ?? ""}).`,
      auto: new URL(request.url).searchParams.get("auto") === "1",
    });
    return new NextResponse(html, { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } });
  }

  // Columnas de la SET: exentas, 5% y 10%, con el IVA incluido en el precio.
  let ex = 0, g5 = 0, g10 = 0;
  for (const it of items) {
    const t = Number(it.total) || 0;
    const tasa = String(it.tipo_iva ?? "10%").toUpperCase();
    if (tasa.startsWith("EX")) ex += t; else if (tasa.startsWith("5")) g5 += t; else g10 += t;
  }
  const iva5 = Math.round(g5 / 21), iva10 = Math.round(g10 / 11);
  const total = ex + g5 + g10;
  const credito = String(f.tipo ?? "").toLowerCase() === "credito";

  const hoja = (copia: string) => `
  <section class="fac">
    <div class="cab">
      <div class="emisor">
        <p class="razon">${esc(cfg.razon_social_emisor || cfg.nombre_fantasia || "")}</p>
        ${cfg.nombre_fantasia && cfg.razon_social_emisor ? `<p>${esc(cfg.nombre_fantasia)}</p>` : ""}
        <p>${esc(cfg.direccion_matriz || "")}</p>
        ${cfg.telefono ? `<p>Tel.: ${esc(cfg.telefono)}</p>` : ""}
      </div>
      <div class="timbrado">
        <p>TIMBRADO N° <b>${esc(cfg.timbrado_numero)}</b></p>
        <p>Inicio de vigencia: ${fecha(cfg.timbrado_inicio_vigencia)}</p>
        <p>Fin de vigencia: ${fecha(cfg.timbrado_fin_vigencia)}</p>
        <p>RUC: <b>${esc(cfg.ruc_emisor)}</b></p>
        <p class="tipo">FACTURA</p>
        <p class="nro">N° ${esc(f.numero_factura)}</p>
      </div>
    </div>

    <div class="cli">
      <p><span>Fecha de emisión:</span> ${fecha(f.fecha)}</p>
      <p><span>Condición de venta:</span> ${credito ? `☐ Contado ☒ Crédito${v.plazo_dias ? ` (${v.plazo_dias} días)` : ""}` : "☒ Contado ☐ Crédito"}</p>
      <p><span>Nombre o razón social:</span> ${esc(f.cliente_razon_social)}</p>
      <p><span>RUC / C.I.:</span> ${esc(f.cliente_ruc)}</p>
    </div>

    <table>
      <thead>
        <tr><th class="c">Cant.</th><th>Descripción</th><th class="n">Precio unit.</th><th class="n">Exentas</th><th class="n">5%</th><th class="n">10%</th></tr>
      </thead>
      <tbody>
        ${items.map((it) => {
          const tasa = String(it.tipo_iva ?? "10%").toUpperCase();
          const t = Number(it.total) || 0;
          return `<tr><td class="c">${(Number(it.cantidad) || 0).toLocaleString("es-PY", { maximumFractionDigits: 3 })}</td>
            <td>${esc(it.descripcion)}</td><td class="n">${gs(it.precio_unitario)}</td>
            <td class="n">${tasa.startsWith("EX") ? gs(t) : ""}</td><td class="n">${tasa.startsWith("5") ? gs(t) : ""}</td>
            <td class="n">${!tasa.startsWith("EX") && !tasa.startsWith("5") ? gs(t) : ""}</td></tr>`;
        }).join("")}
      </tbody>
      <tfoot>
        <tr><td colspan="3">Subtotales</td><td class="n">${gs(ex)}</td><td class="n">${gs(g5)}</td><td class="n">${gs(g10)}</td></tr>
        <tr class="tot"><td colspan="5">TOTAL A PAGAR: Gs. ${esc(numeroALetras(total))}</td><td class="n">${gs(total)}</td></tr>
        <tr><td colspan="6">Liquidación del IVA: (5%) ${gs(iva5)} · (10%) ${gs(iva10)} · Total IVA: ${gs(iva5 + iva10)}</td></tr>
      </tfoot>
    </table>
    <p class="copia">${copia}</p>
  </section>`;

  const html = `<!doctype html><html lang="es"><head><meta charset="utf-8"><title>Factura ${esc(f.numero_factura)}</title>
<style>
  @page { size: A4; margin: 10mm; }
  body { font-family: Arial, Helvetica, sans-serif; color: #111; font-size: 10.5px; margin: 0; }
  .fac { border: 1px solid #111; padding: 8px 10px; margin-bottom: 8mm; page-break-inside: avoid; }
  .cab { display: grid; grid-template-columns: 1fr 230px; gap: 10px; border-bottom: 1px solid #111; padding-bottom: 6px; }
  .emisor p, .timbrado p, .cli p { margin: 1px 0; }
  .razon { font-size: 14px; font-weight: 700; }
  .timbrado { border-left: 1px solid #111; padding-left: 10px; }
  .tipo { font-size: 14px; font-weight: 700; margin-top: 4px !important; }
  .nro { font-size: 13px; font-weight: 700; }
  .cli { padding: 6px 0; border-bottom: 1px solid #111; display: grid; grid-template-columns: 1fr 1fr; gap: 0 12px; }
  .cli span { color: #444; }
  table { width: 100%; border-collapse: collapse; margin-top: 6px; }
  th { font-size: 9.5px; text-align: left; border-bottom: 1px solid #111; padding: 3px; }
  td { padding: 2px 3px; border-bottom: 1px solid #eee; }
  .n { text-align: right; font-variant-numeric: tabular-nums; } .c { text-align: center; width: 48px; }
  tfoot td { border-top: 1px solid #111; border-bottom: none; font-weight: 600; }
  tfoot .tot td { font-size: 11.5px; font-weight: 700; }
  .copia { text-align: right; font-size: 9px; color: #444; margin: 4px 0 0; }
  @media print { .noprint { display: none; } }
</style></head><body>
${hoja("ORIGINAL: CLIENTE")}
${hoja("DUPLICADO: ARCHIVO TRIBUTARIO")}
${new URL(request.url).searchParams.get("auto") === "1" ? "<script>window.onload=()=>window.print()</script>" : ""}
</body></html>`;
  return new NextResponse(html, { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } });
}
