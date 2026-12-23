import { NextRequest, NextResponse } from "next/server";
import { getTenantSupabaseFromAuth } from "@/lib/supabase/tenant-api";
import { successResponse, errorResponse } from "@/lib/api/response";
import { API_ERRORS } from "@/lib/api/errors";
import { normalizeUpperText, normalizeUpperCodigoBarras } from "@/lib/text/normalize";
import type { AppSupabaseClient } from "@/lib/supabase/schema";
import { aplicarFiltroSucursal, exigirSucursal, respuestaSucursalNoAsignada } from "@/lib/sucursales/filtro";
import { requireAdminProductos } from "@/lib/productos/require-admin-productos";
import { firmaUsuario } from "@/lib/usuarios/server/firma-usuario";
import { cotizacionVentaUsd } from "@/lib/precios/server/precio-para-cliente";
import { guardarDelta } from "@/lib/inventario/server/movimiento-delta";

const PRODUCTO_COLS =
  "id, empresa_id, nombre, sku, costo_promedio, precio_venta, stock_actual, stock_minimo, " +
  "unidad_medida, metodo_valuacion, activo, created_at, updated_at, " +
  "codigo_barras, codigo_barras_interno, imagen_path, imagen_url, " +
  "categoria_principal_id, ubicacion_principal_id, proveedor_principal_id, " +
  "es_vendible, es_insumo, controla_stock, valorizado, unidad_compra, unidad_receta, " +
  "factor_compra_receta, tiempo_prep_minutos, descripcion, precio_mayorista, cantidad_minima_mayorista, precio_distribuidor, modo_receta, tipo_iva, controla_lote, " +
  // Ficha en dolares y descuentos (script 32).
  "costo_usd, markup_pct, descuento_pct, precio_usd, peso_kg";

/**
 * Sin las columnas que agregan los scripts 32 y 37, por si no están corridos.
 * PostgREST rechaza la consulta entera cuando se le nombra una columna que no
 * existe: sin este respaldo, una función nueva deja la ficha del producto sin
 * abrir hasta que alguien corra una migración.
 */
const PRODUCTO_COLS_BASE = PRODUCTO_COLS
  .replace(", costo_usd, markup_pct, descuento_pct, precio_usd, peso_kg", "");

function esColumnaFaltante(msg: string): boolean {
  return /column .* does not exist|42703/i.test(msg)
    && /costo_usd|markup_pct|descuento_pct|precio_usd|peso_kg/.test(msg);
}

function toNumber(v: unknown): unknown {
  return typeof v === "string" ? Number(v) : v;
}
function toNumberOrNull(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
function rowToApi(r: Record<string, unknown>): Record<string, unknown> {
  return {
    ...r,
    costo_promedio: toNumber(r.costo_promedio),
    precio_venta: toNumber(r.precio_venta),
    stock_actual: toNumber(r.stock_actual),
    stock_minimo: toNumber(r.stock_minimo),
    factor_compra_receta: toNumber(r.factor_compra_receta),
    precio_mayorista: r.precio_mayorista != null ? toNumber(r.precio_mayorista) : null,
    cantidad_minima_mayorista: r.cantidad_minima_mayorista != null ? toNumber(r.cantidad_minima_mayorista) : null,
    precio_distribuidor: r.precio_distribuidor != null ? toNumber(r.precio_distribuidor) : null,
    costo_usd: r.costo_usd != null ? toNumber(r.costo_usd) : null,
    precio_usd: r.precio_usd != null ? toNumber(r.precio_usd) : null,
    markup_pct: r.markup_pct != null ? toNumber(r.markup_pct) : null,
    descuento_pct: r.descuento_pct != null ? toNumber(r.descuento_pct) : 0,
    peso_kg: r.peso_kg != null ? toNumber(r.peso_kg) : null,
  };
}

async function existsId(
  sb: AppSupabaseClient,
  table: "categorias_productos" | "inventario_ubicaciones" | "proveedores",
  empresaId: string,
  id: string
): Promise<boolean> {
  const { data, error } = await sb
    .from(table)
    .select("id")
    .eq("empresa_id", empresaId)
    .eq("id", id)
    .limit(1);
  if (error) throw new Error(error.message);
  return (data ?? []).length > 0;
}

export async function GET(
  request: NextRequest,
  ctxParams: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await ctxParams.params;
    const ctx = await getTenantSupabaseFromAuth(request);
    if (!ctx) return NextResponse.json(errorResponse(API_ERRORS.UNAUTHORIZED), { status: 401 });
    // El filtro por sucursal también autoriza: sin él, conociendo el UUID se
    // podría leer un producto de otra sucursal.
    const leer = (cols: string) =>
      aplicarFiltroSucursal(
        ctx.supabase
          .from("productos")
          .select(cols)
          .eq("empresa_id", ctx.auth.empresa_id)
          .eq("id", id),
        exigirSucursal(ctx.auth.sucursal_id)
      ).maybeSingle();

    let { data, error } = await leer(PRODUCTO_COLS);
    if (error && esColumnaFaltante(error.message ?? "")) {
      ({ data, error } = await leer(PRODUCTO_COLS_BASE));
    }
    if (error) throw new Error(error.message);
    if (!data) return NextResponse.json(errorResponse(API_ERRORS.NOT_FOUND), { status: 404 });
    return NextResponse.json(successResponse({ producto: rowToApi(data as unknown as Record<string, unknown>) }));
  } catch (err) {
    const rSuc = respuestaSucursalNoAsignada(err);
    if (rSuc) return rSuc;
    console.error("[/api/productos/[id] GET]", err instanceof Error ? err.message : err);
    return NextResponse.json(errorResponse("No se pudo cargar el producto."), { status: 500 });
  }
}

export async function PATCH(
  request: NextRequest,
  ctxParams: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await ctxParams.params;
    // Editar productos: solo administradores (lectura queda abierta en GET).
    const guard = await requireAdminProductos(request);
    if (!guard.ok) return guard.response;
    const ctx = guard.ctx;
    const empresaId = ctx.auth.empresa_id;
    const sb = ctx.supabase;

    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json(errorResponse("JSON inválido."), { status: 400 });
    }

    const patch: Record<string, unknown> = {};
    if (body.nombre !== undefined) patch.nombre = normalizeUpperText(body.nombre);
    if (body.sku !== undefined) patch.sku = normalizeUpperText(body.sku);
    if (body.costo_promedio !== undefined) patch.costo_promedio = Number(body.costo_promedio) || 0;
    if (body.precio_venta !== undefined) patch.precio_venta = Number(body.precio_venta) || 0;
    // `stock_actual` NO se escribe acá.
    //
    // Antes este PATCH lo pisaba directo y el kardex no se enteraba: un producto
    // podía quedar con 163 unidades de entradas registradas y stock 1, sin
    // ninguna fila que explicara la diferencia. El stock solo se mueve con un
    // movimiento, así que si piden cambiarlo lo convertimos en un AJUSTE
    // auditable (más abajo, después de guardar el resto de la ficha).
    const stockSolicitado =
      body.stock_actual !== undefined && Number.isFinite(Number(body.stock_actual))
        ? Math.max(0, Number(body.stock_actual))
        : null;
    const motivoAjuste =
      typeof body.motivo_ajuste_stock === "string" && body.motivo_ajuste_stock.trim()
        ? body.motivo_ajuste_stock.trim()
        : "Ajuste manual desde la ficha del producto";
    if (body.stock_minimo !== undefined) patch.stock_minimo = Number(body.stock_minimo) || 0;
    if (body.unidad_medida !== undefined) patch.unidad_medida = normalizeUpperText(body.unidad_medida) || "UNIDAD";
    if (body.metodo_valuacion !== undefined) {
      const mv = body.metodo_valuacion;
      patch.metodo_valuacion = mv === "FIFO" || mv === "LIFO" ? mv : "CPP";
    }
    if (body.codigo_barras !== undefined) patch.codigo_barras = normalizeUpperCodigoBarras(body.codigo_barras);
    if (body.codigo_barras_interno !== undefined) patch.codigo_barras_interno = body.codigo_barras_interno === true;
    if (body.imagen_path !== undefined) {
      const v = body.imagen_path != null ? String(body.imagen_path) : "";
      patch.imagen_path = v || null;
    }
    if (body.imagen_url !== undefined) {
      const v = body.imagen_url != null ? String(body.imagen_url) : "";
      patch.imagen_url = v || null;
    }

    let categoriaCambia = false;
    let categoriaNueva: string | null = null;
    if (body.categoria_principal_id !== undefined) {
      const v = body.categoria_principal_id == null ? null : String(body.categoria_principal_id);
      if (v && !(await existsId(sb, "categorias_productos", empresaId, v))) {
        return NextResponse.json(errorResponse("El rubro seleccionado no existe."), { status: 400 });
      }
      patch.categoria_principal_id = v;
      categoriaCambia = true;
      categoriaNueva = v;
    }
    if (body.ubicacion_principal_id !== undefined) {
      const v = body.ubicacion_principal_id == null ? null : String(body.ubicacion_principal_id);
      if (v && !(await existsId(sb, "inventario_ubicaciones", empresaId, v))) {
        return NextResponse.json(errorResponse("La ubicación seleccionada no existe."), { status: 400 });
      }
      patch.ubicacion_principal_id = v;
    }
    if (body.proveedor_principal_id !== undefined) {
      const v = body.proveedor_principal_id == null ? null : String(body.proveedor_principal_id);
      if (v && !(await existsId(sb, "proveedores", empresaId, v))) {
        return NextResponse.json(errorResponse("El proveedor seleccionado no existe."), { status: 400 });
      }
      patch.proveedor_principal_id = v;
    }
    if (typeof body.es_vendible === "boolean") patch.es_vendible = body.es_vendible;
    if (typeof body.es_insumo === "boolean") patch.es_insumo = body.es_insumo;
    if (typeof body.controla_stock === "boolean") patch.controla_stock = body.controla_stock;
    if (typeof body.controla_lote === "boolean") patch.controla_lote = body.controla_lote;
    if (typeof body.valorizado === "boolean") patch.valorizado = body.valorizado;
    if (body.unidad_compra !== undefined)
      patch.unidad_compra = body.unidad_compra == null ? null : String(body.unidad_compra).trim() || null;
    if (body.unidad_receta !== undefined)
      patch.unidad_receta = body.unidad_receta == null ? null : String(body.unidad_receta).trim() || null;
    if (typeof body.factor_compra_receta === "number" && body.factor_compra_receta > 0)
      patch.factor_compra_receta = body.factor_compra_receta;
    if (typeof body.tiempo_prep_minutos === "number" && body.tiempo_prep_minutos >= 0)
      patch.tiempo_prep_minutos = Math.floor(body.tiempo_prep_minutos);
    if (body.descripcion !== undefined)
      patch.descripcion = body.descripcion == null ? null : String(body.descripcion).trim() || null;
    if (body.precio_mayorista !== undefined) patch.precio_mayorista = toNumberOrNull(body.precio_mayorista);
    if (body.cantidad_minima_mayorista !== undefined) patch.cantidad_minima_mayorista = toNumberOrNull(body.cantidad_minima_mayorista);
    if (body.precio_distribuidor !== undefined) patch.precio_distribuidor = toNumberOrNull(body.precio_distribuidor);
    if (body.costo_usd !== undefined) patch.costo_usd = toNumberOrNull(body.costo_usd);
    // Precio de lista en dólares (script 37). Vacío vuelve a NULL: el
    // producto pasa a venderse en guaraníes y manda `precio_venta`.
    if (body.precio_usd !== undefined) patch.precio_usd = toNumberOrNull(body.precio_usd);
    // Si cambia el precio en dólares, el guaraní se fija con la cotización de
    // hoy: es el "momento de carga" de ese precio. Si no cambia, el guaraní
    // guardado queda como está aunque el dólar se haya movido.
    if (patch.precio_usd != null && Number(patch.precio_usd) > 0) {
      const actualQ = await sb.from("productos").select("precio_usd").eq("empresa_id", empresaId).eq("id", id).maybeSingle();
      const anterior = Number((actualQ.data as { precio_usd?: number | string | null } | null)?.precio_usd);
      if (!actualQ.error && anterior !== Number(patch.precio_usd)) {
        const tc = await cotizacionVentaUsd(sb, empresaId);
        if (tc) patch.precio_venta = Math.round(Number(patch.precio_usd) * tc);
      }
    }
    if (body.peso_kg !== undefined) {
      const pk = toNumberOrNull(body.peso_kg);
      patch.peso_kg = pk != null && pk >= 0 ? pk : null;
    }
    if (body.markup_pct !== undefined) patch.markup_pct = toNumberOrNull(body.markup_pct);
    if (body.descuento_pct !== undefined) patch.descuento_pct = toNumberOrNull(body.descuento_pct) ?? 0;
    if (body.modo_receta !== undefined) {
      const mr = body.modo_receta;
      patch.modo_receta = mr === "produccion_previa" ? "produccion_previa" : "preparado_al_vender";
    }
    if (body.tipo_iva === "EXENTA" || body.tipo_iva === "5%" || body.tipo_iva === "10%") {
      patch.tipo_iva = body.tipo_iva;
    }

    // Si lo único que mandaron es el stock, igual hay que pasar por el UPDATE
    // para recuperar la fila (y de paso marcar que la ficha se tocó).
    if (Object.keys(patch).length === 0 && stockSolicitado !== null) {
      patch.updated_at = new Date().toISOString();
    }

    if (Object.keys(patch).length === 0) {
      const leerUna = (cols: string) => sb
        .from("productos")
        .select(cols)
        .eq("empresa_id", empresaId)
        .eq("id", id)
        .maybeSingle();
      let { data: existing, error: errGet } = await leerUna(PRODUCTO_COLS);
      if (errGet && esColumnaFaltante(errGet.message ?? "")) {
        ({ data: existing, error: errGet } = await leerUna(PRODUCTO_COLS_BASE));
      }
      if (errGet) throw new Error(errGet.message);
      if (!existing) return NextResponse.json(errorResponse(API_ERRORS.NOT_FOUND), { status: 404 });
      return NextResponse.json(successResponse({ producto: rowToApi(existing as unknown as Record<string, unknown>) }));
    }

    // Si la base todavía no tiene las columnas de los scripts 32/37, se
    // guarda el resto en vez de perder toda la edición por un campo que el
    // usuario quizá ni tocó.
    const guardar = (datos: Record<string, unknown>, cols: string) =>
      aplicarFiltroSucursal(
        sb.from("productos").update(datos).eq("empresa_id", empresaId).eq("id", id),
        exigirSucursal(ctx.auth.sucursal_id)
      )
        .select(cols)
        .maybeSingle();

    let upd = await guardar(patch, PRODUCTO_COLS);
    if (upd.error && esColumnaFaltante(upd.error.message ?? "")) {
      const sinNuevas = { ...patch };
      for (const k of ["costo_usd", "markup_pct", "descuento_pct", "precio_usd", "peso_kg"]) delete sinNuevas[k];
      upd = await guardar(sinNuevas, PRODUCTO_COLS_BASE);
    }
    if (upd.error) {
      const msg = upd.error.message ?? "";
      if (/duplicate key|unique|23505/i.test(msg)) {
        if (/sku/i.test(msg)) return NextResponse.json(errorResponse("Ya existe un producto con ese SKU."), { status: 409 });
        if (/codigo_barras|barras/i.test(msg))
          return NextResponse.json(errorResponse("Ya existe un producto con ese código de barras."), { status: 409 });
        return NextResponse.json(errorResponse("Conflicto de datos únicos."), { status: 409 });
      }
      console.error("[/api/productos/[id] PATCH]", msg);
      return NextResponse.json(errorResponse("No se pudo actualizar el producto."), { status: 500 });
    }
    if (!upd.data) return NextResponse.json(errorResponse(API_ERRORS.NOT_FOUND), { status: 404 });
    const updRow = upd.data as unknown as Record<string, unknown>;

    // ── Cambio de stock pedido desde la ficha → movimiento de AJUSTE ─────────
    // Se registra la diferencia, no el valor absoluto, para que el kardex
    // siempre explique el saldo. Si falla, el stock no se toca: preferimos un
    // stock desactualizado a uno que nadie puede justificar.
    if (stockSolicitado !== null) {
      const stockPrevio = Number(updRow.stock_actual) || 0;
      const delta = stockSolicitado - stockPrevio;
      if (delta !== 0) {
        const firma = await firmaUsuario(sb, ctx.auth);
        const mov = await sb.from("movimientos_inventario").insert({
          empresa_id: empresaId,
          sucursal_id: exigirSucursal(ctx.auth.sucursal_id),
          producto_id: id,
          producto_nombre: String(updRow.nombre ?? ""),
          producto_sku: String(updRow.sku ?? ""),
          tipo: "AJUSTE",
          cantidad: Math.abs(delta),
          costo_unitario: Number(updRow.costo_promedio) || 0,
          origen: "ajuste_manual",
          referencia: `${motivoAjuste} (${stockPrevio} → ${stockSolicitado})`,
          fecha: new Date().toISOString(),
          created_by: firma.id,
          usuario_nombre: firma.nombre,
        }).select("id").single();
        if (mov.error) {
          console.error("[/api/productos/[id] PATCH] ajuste_stock", mov.error.message);
          return NextResponse.json(
            errorResponse("Se guardaron los datos del producto, pero no se pudo registrar el ajuste de stock. El stock quedó sin cambios."),
            { status: 409 },
          );
        }
        // El signo, para el historial de ajustes (1.4).
        await guardarDelta(sb, empresaId, String((mov.data as { id: string }).id), {
          delta,
          stockAntes: stockPrevio,
          stockDespues: stockSolicitado,
        });

        await sb
          .from("productos")
          .update({ stock_actual: stockSolicitado })
          .eq("empresa_id", empresaId)
          .eq("id", id);
        updRow.stock_actual = stockSolicitado;
      }
    }

    // Sincronizar rubro principal en puente producto_categorias
    if (categoriaCambia) {
      try {
        // Limpiar es_principal anterior
        await sb
          .from("producto_categorias")
          .update({ es_principal: false })
          .eq("empresa_id", empresaId)
          .eq("producto_id", id)
          .eq("es_principal", true);
        if (categoriaNueva) {
          // Upsert manual: chequear si existe, sino insertar
          const { data: existing } = await sb
            .from("producto_categorias")
            .select("id")
            .eq("empresa_id", empresaId)
            .eq("producto_id", id)
            .eq("categoria_id", categoriaNueva)
            .limit(1);
          if ((existing ?? []).length > 0) {
            await sb
              .from("producto_categorias")
              .update({ es_principal: true })
              .eq("empresa_id", empresaId)
              .eq("producto_id", id)
              .eq("categoria_id", categoriaNueva);
          } else {
            await sb.from("producto_categorias").insert({
              empresa_id: empresaId,
              sucursal_id: exigirSucursal(ctx.auth.sucursal_id),
              producto_id: id,
              categoria_id: categoriaNueva,
              es_principal: true,
            });
          }
        }
      } catch (err) {
        // No-fatal a propósito: el producto ya se guardó. No se convierte en 409
        // aunque falte la sucursal — sería abortar después de haber escrito.
        console.error("[/api/productos/[id] PATCH] sync producto_categorias", err instanceof Error ? err.message : err);
      }
    }

    return NextResponse.json(successResponse({ producto: rowToApi(updRow) }));
  } catch (err) {
    const rSuc = respuestaSucursalNoAsignada(err);
    if (rSuc) return rSuc;
    console.error("[/api/productos/[id] PATCH] outer", err instanceof Error ? err.message : err);
    return NextResponse.json(errorResponse("No se pudo actualizar el producto."), { status: 500 });
  }
}

/**
 * DELETE /api/productos/[id]
 * Soft delete: marca `activo=false`. No borra fisicamente para preservar FKs
 * historicas (ventas_items, compras, movimientos_inventario apuntan a este id).
 * Si mas adelante se necesita hard-delete, hay que garantizar que no haya
 * referencias vivas.
 */
export async function DELETE(
  request: NextRequest,
  ctxParams: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await ctxParams.params;
    if (!id) return NextResponse.json(errorResponse(API_ERRORS.BAD_REQUEST ?? "id requerido"), { status: 400 });

    // Eliminar productos: solo administradores (lectura queda abierta en GET).
    const guard = await requireAdminProductos(request);
    if (!guard.ok) return guard.response;
    const ctx = guard.ctx;

    const empresaId = ctx.auth.empresa_id;
    const sb = ctx.supabase;

    // Verificar existencia (y misma empresa) antes de tocar nada.
    const { data: existing, error: errFind } = await sb
      .from("productos")
      .select("id, activo")
      .eq("empresa_id", empresaId)
      .eq("id", id)
      .maybeSingle();
    if (errFind) return NextResponse.json(errorResponse(errFind.message), { status: 400 });
    if (!existing) return NextResponse.json(errorResponse(API_ERRORS.NOT_FOUND), { status: 404 });

    const { error } = await sb
      .from("productos")
      .update({ activo: false })
      .eq("empresa_id", empresaId)
      .eq("id", id);
    if (error) return NextResponse.json(errorResponse(error.message), { status: 400 });

    return NextResponse.json(successResponse({ ok: true, id }));
  } catch (err) {
    console.error("[/api/productos/[id] DELETE]", err instanceof Error ? err.message : err);
    return NextResponse.json(errorResponse("No se pudo eliminar el producto."), { status: 500 });
  }
}
