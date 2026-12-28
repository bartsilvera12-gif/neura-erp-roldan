export type MetodoValuacion = "CPP" | "FIFO" | "LIFO";
export type TipoMovimiento = "ENTRADA" | "SALIDA" | "AJUSTE";
export type OrigenMovimiento =
  | "compra" | "venta" | "ajuste_manual" | "inventario_inicial"
  | "anulacion_venta" | "anulacion_compra" | "produccion"
  | "devolucion_venta" | "devolucion_proveedor"
  // Entre depósitos de la misma sucursal (/depositos): un solo origen para
  // las dos patas, que se compensan en el kardex.
  | "transferencia"
  // Transferencias entre sucursales (modulo 8) y edicion de ventas (2.2).
  | "transferencia_salida" | "transferencia_entrada"
  | "edicion_venta" | "edicion_venta_reversa";
export type TipoIvaProducto = "EXENTA" | "5%" | "10%";

export interface Producto {
  id: string;
  nombre: string;
  sku: string;
  /**
   * Códigos que el producto tuvo antes y por los que la gente lo sigue
   * pidiendo. Se buscan enteros y se muestran al lado del código actual.
   */
  codigos_anteriores?: string[];
  codigos_anteriores_detalle?: Array<{
    codigo: string;
    origen: string | null;
    vigente_hasta: string | null;
    nota: string | null;
  }>;
  costo_promedio: number;
  precio_venta: number;            // precio minorista
  /** Precio mayorista (opcional, informativo — no se aplica automáticamente en ventas). */
  precio_mayorista?: number | null;
  /** Cantidad mínima para precio mayorista (opcional, informativo). */
  cantidad_minima_mayorista?: number | null;
  /** Precio distribuidor (opcional). Precio comercial por canal — NO es el costo. */
  precio_distribuidor?: number | null;
  /** Costo en dolares de la factura del proveedor (script 32). */
  costo_usd?: number | null;
  /** Precio de lista en dólares. null = se vende en guaraníes. */
  precio_usd?: number | null;
  /** % de remarcacion con el que se armo el precio. No se aplica solo. */
  markup_pct?: number | null;
  /** Descuento propio del articulo. Reemplaza al del rubro, no se suma. */
  descuento_pct?: number | null;
  /** Peso teórico en kilos (opcional). */
  peso_kg?: number | null;
  /**
   * El precio de arriba lo puso un depósito, no el producto (script 51).
   * Solo viene cuando la consulta pidió un depósito.
   */
  precio_de_deposito?: boolean;
  /** Stock en ese depósito. null = el producto no está desglosado por depósito. */
  stock_en_deposito?: number | null;
  /** Stock total del producto, para poder compararlo con el del depósito. */
  stock_global?: number | null;
  /**
   * Stock con el que trabaja la pantalla. Con un depósito elegido es el de
   * ESE depósito (ver `stock_en_deposito`); si no, el total del producto.
   */
  stock_actual: number;
  stock_minimo: number;
  unidad_medida: string;
  metodo_valuacion: MetodoValuacion;
  codigo_barras?: string | null;
  codigo_barras_interno?: boolean;
  imagen_path?: string | null;
  imagen_url?: string | null;
  categoria_principal_id?: string | null;
  ubicacion_principal_id?: string | null;
  proveedor_principal_id?: string | null;
  /** Clasificación gastronómica: producto que se vende al cliente final. */
  es_vendible?: boolean;
  /** Clasificación gastronómica: producto usado como insumo en recetas. */
  es_insumo?: boolean;
  /** Si false, no descuenta stock (ajustes/servicios). */
  controla_stock?: boolean;
  /** Si true, cada línea de compra pide lote + fecha de vencimiento. */
  controla_lote?: boolean;
  /** Si false, no entra en valuación (combos/promos). */
  valorizado?: boolean;
  /** Unidad usada al comprar (ej. "Bolsa 25kg"). */
  unidad_compra?: string | null;
  /** Unidad usada en recetas (ej. "g"). */
  unidad_receta?: string | null;
  /** Factor para 1 unidad_compra → unidades_receta (ej. 25000). */
  factor_compra_receta?: number;
  /** Tiempo estimado de preparación en minutos (para Kanban cocina). */
  tiempo_prep_minutos?: number;
  /** Descripción detallada (visible en Menú y edición). */
  descripcion?: string | null;
  /** Modo de receta (productos de Menú): 'preparado_al_vender' | 'produccion_previa'. */
  modo_receta?: string;
  /** IVA que se aplica al vender este producto (default '10%'). Se copia a la línea de venta. */
  tipo_iva?: TipoIvaProducto;
}

export interface MovimientoInventario {
  id: string;
  producto_id: string;
  producto_nombre: string;
  producto_sku: string;
  tipo: TipoMovimiento;
  cantidad: number;
  costo_unitario: number;
  origen: OrigenMovimiento;
  fecha: string;       // ISO string
  referencia?: string; // ej: "COMP-000001"
  created_by?: string | null;
  usuario_nombre?: string | null;
}
