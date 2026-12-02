import { NextRequest, NextResponse } from "next/server";
import { getTenantSupabaseFromAuth, getTenantSupabaseFromAuthWithRol } from "@/lib/supabase/tenant-api";
import { tieneFacultad } from "@/lib/perfiles/server/facultades-usuario";
import { successResponse, errorResponse } from "@/lib/api/response";
import { API_ERRORS } from "@/lib/api/errors";
import { exigirSucursal, respuestaSucursalNoAsignada } from "@/lib/sucursales/filtro";
import { ajustarStockUbicacion } from "@/lib/multideposito/server";
import { firmaUsuario } from "@/lib/usuarios/server/firma-usuario";
import { guardarDelta } from "@/lib/inventario/server/movimiento-delta";
import { bloqueoMovimientoManualInventario } from "@/lib/inventario/server/guard-modificar";

/**
 * GET /api/inventario/movimientos — lista movimientos via PostgREST (compat Hostinger sin pool PG).
 */
export async function GET(request: NextRequest) {
  try {
    const ctx = await getTenantSupabaseFromAuthWithRol(request);
    if (!ctx) return NextResponse.json(errorResponse(API_ERRORS.UNAUTHORIZED), { status: 401 });
    const empresaId = ctx.auth.empresa_id;

    // El historial completo de un producto (pantalla «Historial de productos»)
    // pide la casilla del perfil; el administrador siempre puede. Solo lectura.
    if (new URL(request.url).searchParams.get("completo") === "1") {
      if (!(await tieneFacultad(ctx.supabase, ctx.auth, "ver_historial_productos"))) {
        return NextResponse.json(errorResponse("No tenés permiso para ver el historial de productos."), { status: 403 });
      }
    }

    // Filtros opcionales para el historial por producto (solo lectura). Sin
    // ellos, la lista general sigue trayendo los últimos 500.
    const sp = new URL(request.url).searchParams;
    const productoId = (sp.get("producto_id") ?? "").trim();
    const ubicacionId = (sp.get("ubicacion_id") ?? "").trim();
    const reFecha = /^\d{4}-\d{2}-\d{2}$/;
    const desde = reFecha.test(sp.get("desde") ?? "") ? sp.get("desde") : null;
    const hasta = reFecha.test(sp.get("hasta") ?? "") ? sp.get("hasta") : null;
    const completo = sp.get("completo") === "1";
    const sucursalId = exigirSucursal(ctx.auth.sucursal_id);

    const armar = () => {
      let q = ctx.supabase
        .from("movimientos_inventario")
        .select(
          "id, empresa_id, producto_id, producto_nombre, producto_sku, tipo, cantidad, costo_unitario, origen, referencia, fecha, created_at, updated_at, created_by, usuario_nombre, ubicacion_id, stock_antes, stock_despues"
        )
        .eq("empresa_id", empresaId)
        .eq("sucursal_id", sucursalId);
      if (productoId) q = q.eq("producto_id", productoId);
      if (ubicacionId) q = q.eq("ubicacion_id", ubicacionId);
      if (desde) q = q.gte("fecha", `${desde}T00:00:00-03:00`);
      if (hasta) q = q.lte("fecha", `${hasta}T23:59:59.999-03:00`);
      return q.order("fecha", { ascending: false }).order("id", { ascending: false });
    };

    let data: unknown[] | null;
    if (completo) {
      // Historial completo: se pagina de a 1000 (tope de PostgREST) hasta agotar.
      const acumulado: unknown[] = [];
      for (let desdeFila = 0; desdeFila < 200000; desdeFila += 1000) {
        const r = await armar().range(desdeFila, desdeFila + 999);
        if (r.error) throw new Error(r.error.message);
        const lote = r.data ?? [];
        acumulado.push(...lote);
        if (lote.length < 1000) break;
      }
      data = acumulado;
    } else {
      const r = await armar().limit(500);
      if (r.error) throw new Error(r.error.message);
      data = r.data;
    }

    // La columna "Usuario" mostraba tres cosas distintas según cómo se hubiera
    // grabado cada fila: el nombre, el correo, o nada.
    //
    // Resolver solo por `created_by` no alcanzaba: las filas viejas no lo
    // tienen y caían al texto crudo guardado, que suele ser el correo. Por eso
    // se arma también un índice por correo, y cualquiera de los dos caminos
    // termina en el MISMO nombre de `usuarios`. Así todas las filas del mismo
    // usuario dicen lo mismo, sin importar cómo se grabaron.
    const filas = (data ?? []) as Array<Record<string, unknown>>;

    const porId = new Map<string, string>();
    const porEmail = new Map<string, string>();
    {
      // La tabla de usuarios de una empresa es chica: se trae entera y se
      // indexa, en vez de una consulta por cada forma de resolver.
      const uq = await ctx.supabase
        .from("usuarios").select("id, nombre, email")
        .eq("empresa_id", empresaId);
      for (const u of (uq.data ?? []) as Array<Record<string, unknown>>) {
        const email = String(u.email ?? "").trim().toLowerCase();
        const nombre = String(u.nombre ?? "").trim() || email;
        if (!nombre) continue;
        porId.set(String(u.id), nombre);
        if (email) porEmail.set(email, nombre);
      }
    }

    const movimientos = filas.map((m) => {
      const guardado = String(m.usuario_nombre ?? "").trim();
      const usuario_nombre =
        porId.get(String(m.created_by ?? "")) ??
        porEmail.get(guardado.toLowerCase()) ??
        (guardado || null);
      return { ...m, usuario_nombre };
    });

    return NextResponse.json(successResponse({ movimientos }));
  } catch (err) {
    const rSuc = respuestaSucursalNoAsignada(err);
    if (rSuc) return rSuc;
    console.error("[/api/inventario/movimientos GET]", err instanceof Error ? err.message : err);
    return NextResponse.json(errorResponse("No se pudieron cargar los movimientos."), { status: 500 });
  }
}

type PostBody = {
  producto_id?: unknown;
  tipo?: unknown;
  cantidad?: unknown;
  costo_unitario?: unknown;
  origen?: unknown;
  referencia?: unknown;
  ubicacion_id?: unknown;
};

/**
 * POST /api/inventario/movimientos — registra un movimiento de stock.
 *
 * Si viene `ubicacion_id`, además ajusta la fila (empresa, producto, ubicacion)
 * en `inventario_stock_ubicacion` (suma para ENTRADA, resta para SALIDA, delta
 * signado para AJUSTE). El total global `productos.stock_actual` se actualiza
 * en paralelo (delta) para mantener compatibilidad con el resto de la app que
 * lee stock desde ahí.
 */
export async function POST(request: NextRequest) {
  // Entradas, salidas y ajustes manuales: solo administradores.
  const bloqueoInv = await bloqueoMovimientoManualInventario(request);
  if (bloqueoInv) return bloqueoInv;
  try {
    const ctx = await getTenantSupabaseFromAuth(request);
    if (!ctx) return NextResponse.json(errorResponse(API_ERRORS.UNAUTHORIZED), { status: 401 });
    const empresaId = ctx.auth.empresa_id;
    const sucursalId = exigirSucursal(ctx.auth.sucursal_id);
    const supabase = ctx.supabase;

    const body = (await request.json().catch(() => ({}))) as PostBody;
    const producto_id = String(body.producto_id ?? "").trim();
    const tipo = String(body.tipo ?? "").toUpperCase();
    const cantidad = Number(body.cantidad);
    // Esta ruta es solo para ajustes manuales: el costo y el origen no se
    // reciben del cliente. Las compras, ventas y transferencias generan sus
    // movimientos desde sus propios módulos, sin pasar por acá.
    const costo_unitario = 0;
    const origen = "ajuste_manual";
    const referencia = typeof body.referencia === "string" && body.referencia.trim() ? body.referencia.trim() : null;
    const ubicacionId = typeof body.ubicacion_id === "string" && body.ubicacion_id.trim() ? body.ubicacion_id.trim() : null;

    if (!producto_id) return NextResponse.json(errorResponse("producto_id es obligatorio."), { status: 400 });
    if (tipo !== "AJUSTE") {
      return NextResponse.json(
        errorResponse("Desde acá solo se pueden registrar ajustes de inventario. Las compras y ventas generan sus movimientos desde sus módulos."),
        { status: 400 }
      );
    }
    if (body.origen != null && String(body.origen) !== "ajuste_manual") {
      return NextResponse.json(errorResponse("El origen de un ajuste manual es siempre «ajuste_manual»."), { status: 400 });
    }
    if (!Number.isFinite(cantidad) || cantidad === 0) {
      return NextResponse.json(errorResponse("cantidad debe ser un número distinto de 0."), { status: 400 });
    }
    // Un ajuste manual cambia el stock sin respaldo de una compra o una venta:
    // sin motivo escrito no hay forma de auditarlo después.
    if (tipo === "AJUSTE" && !referencia) {
      return NextResponse.json(
        errorResponse("El motivo es obligatorio para un ajuste de inventario."),
        { status: 400 }
      );
    }

    // Obtener datos del producto para snapshot y recálculo del stock global.
    const prodQ = await supabase
      .from("productos")
      .select("id, nombre, sku, stock_actual, costo_promedio")
      .eq("empresa_id", empresaId)
      .eq("id", producto_id)
      .maybeSingle();
    if (prodQ.error || !prodQ.data) {
      return NextResponse.json(errorResponse("Producto no encontrado."), { status: 404 });
    }
    const prod = prodQ.data as { id: string; nombre: string; sku: string; stock_actual: number; costo_promedio: number };

    // delta signado: el ajuste respeta el signo del payload (+ suma, − resta).
    const delta = cantidad;

    // El stock no puede quedar negativo. Antes el `Math.max(0, ...)` de más
    // abajo lo tapaba: la salida se registraba igual y el stock caía a cero en
    // silencio, así que el movimiento y las existencias dejaban de cuadrar.
    const stockActual = Number(prod.stock_actual) || 0;
    if (delta < 0 && stockActual + delta < 0) {
      return NextResponse.json(
        errorResponse(
          `Stock insuficiente: "${prod.nombre}" tiene ${stockActual} y se intentan sacar ${Math.abs(delta)}.`
        ),
        { status: 400 }
      );
    }

    // Ajuste del stock por ubicación (solo si se especificó depósito).
    if (ubicacionId) {
      const err = await ajustarStockUbicacion(supabase, empresaId, ubicacionId, producto_id, delta);
      if (err) return NextResponse.json(errorResponse(`No se pudo ajustar el stock del depósito: ${err}`), { status: 400 });
    }

    // Quién lo hizo: un solo criterio para toda la app (ver firmaUsuario).
    const firma = await firmaUsuario(supabase, ctx.auth);

    // Insertar la fila del movimiento.
    const filaMov: Record<string, unknown> = {
      empresa_id: empresaId,
      sucursal_id: sucursalId,
      producto_id,
      producto_nombre: prod.nombre,
      producto_sku: prod.sku,
      tipo,
      cantidad: Math.abs(cantidad),
      costo_unitario,
      origen,
      referencia,
      fecha: new Date().toISOString(),
      created_by: firma.id,
      usuario_nombre: firma.nombre,
    };
    // En qué depósito pasó. El stock de la ubicación ya se ajustó arriba, pero
    // el movimiento no lo guardaba: después, mirando el historial, no había
    // forma de saber en qué depósito se había hecho el ajuste.
    if (ubicacionId) filaMov.ubicacion_id = ubicacionId;
    let insert = await supabase.from("movimientos_inventario").insert(filaMov).select().single();
    if (insert.error && /ubicacion_id/.test(insert.error.message ?? "")) {
      // Sin el script 51 la columna no existe: el movimiento se registra igual.
      delete filaMov.ubicacion_id;
      insert = await supabase.from("movimientos_inventario").insert(filaMov).select().single();
    }
    if (insert.error) {
      return NextResponse.json(errorResponse(insert.error.message), { status: 400 });
    }

    // Actualizar el stock global del producto (usado por el resto de la app).
    // Para ENTRADA con costo, recalcular CPP.
    const nuevoStock = Math.max(0, Number(prod.stock_actual) + delta);

    // El signo y el stock antes/después, para el historial de ajustes (1.4).
    // Va aparte del insert a propósito: ver guardarDelta.
    await guardarDelta(supabase, empresaId, String((insert.data as { id: string }).id), {
      delta,
      stockAntes: stockActual,
      stockDespues: nuevoStock,
    });

    // Un ajuste no toca el costo del producto.
    const patch: { stock_actual: number } = { stock_actual: nuevoStock };
    await supabase.from("productos").update(patch).eq("id", producto_id).eq("empresa_id", empresaId);

    return NextResponse.json(successResponse({ movimiento: insert.data }));
  } catch (err) {
    const rSuc = respuestaSucursalNoAsignada(err);
    if (rSuc) return rSuc;
    console.error("[/api/inventario/movimientos POST]", err instanceof Error ? err.message : err);
    return NextResponse.json(errorResponse("No se pudo registrar el movimiento."), { status: 500 });
  }
}
