/**
 * Formatea un número de factura al esquema paraguayo NNN-NNN-NNNNNNN.
 * Acepta input parcial (mientras el usuario tipea) y va agregando los guiones
 * a medida que el largo alcanza los cortes 3 y 6. Ignora caracteres no numéricos.
 * Trunca al máximo de 13 dígitos.
 */
export function formatearNumeroFactura(raw: string): string {
  // Si la persona escribe los guiones ("1-1-123"), se respetan como separadores
  // de los tres tramos para que después se completen con ceros.
  if ((raw ?? "").includes("-")) {
    const tramos = String(raw).split("-").slice(0, 3).map((p) => p.replace(/\D+/g, ""));
    const max = [3, 3, 7];
    return tramos.map((p, i) => p.slice(0, max[i])).join("-");
  }
  const digits = (raw ?? "").replace(/\D+/g, "").slice(0, 13);
  if (digits.length <= 3) return digits;
  if (digits.length <= 6) return `${digits.slice(0, 3)}-${digits.slice(3)}`;
  return `${digits.slice(0, 3)}-${digits.slice(3, 6)}-${digits.slice(6)}`;
}

/**
 * Completa con ceros a la izquierda cada tramo (EEE-CCC-FFFFFFF): "1-1-123" →
 * "001-001-0000123". Si no hay tres tramos con dígitos, lo deja como está.
 */
export function completarNumeroFactura(raw: string): string {
  const partes = String(raw ?? "").split("-").map((p) => p.replace(/\D+/g, ""));
  if (partes.length !== 3 || partes.some((p) => !p)) return String(raw ?? "").trim();
  return `${partes[0].padStart(3, "0").slice(0, 3)}-${partes[1].padStart(3, "0").slice(0, 3)}-${partes[2].padStart(7, "0").slice(0, 7)}`;
}

/**
 * Compras: completa EEE-CCC-FFFFFF con ceros ("9-1-1732" → "009-001-001732").
 * Si no hay tres tramos con dígitos, devuelve lo que vino (solo dígitos y guiones).
 */
export function completarNumeroFacturaCompra(raw: string): string {
  const partes = String(raw ?? "").split("-").map((p) => p.replace(/\D+/g, ""));
  if (partes.length !== 3 || partes.some((p) => !p)) return String(raw ?? "").trim();
  return `${partes[0].padStart(3, "0").slice(-3)}-${partes[1].padStart(3, "0").slice(-3)}-${partes[2].padStart(6, "0").slice(-6)}`;
}

/**
 * Idem para display de un número guardado: si ya viene con guiones, respeta;
 * si viene solo con dígitos, aplica el formato. Útil para tablas y comprobantes.
 */
export function displayNumeroFactura(v: string | null | undefined): string {
  if (!v) return "";
  if (v.includes("-")) return v;
  return formatearNumeroFactura(v);
}

/** Formato legal paraguayo de un número de comprobante: 001-001-0000001. */
export const RE_NUMERO_FACTURA = /^\d{3}-\d{3}-\d{7}$/;

/** El timbrado de la DNIT son 8 dígitos. */
export const RE_TIMBRADO = /^\d{8}$/;

/**
 * Valida el número de comprobante ya formateado. Devuelve el mensaje de error
 * o `null` si está bien. Un número vacío se considera válido: hay comprobantes
 * (tickets internos, notas) que se cargan sin número.
 */
export function errorNumeroFactura(v: string | null | undefined): string | null {
  const s = String(v ?? "").trim();
  if (!s) return null;
  return RE_NUMERO_FACTURA.test(s)
    ? null
    : "El N° de factura debe tener el formato 001-001-0000001.";
}

/** Idem para el timbrado, que sí es obligatorio en una compra con factura. */
export function errorTimbrado(v: string | null | undefined): string | null {
  const s = String(v ?? "").replace(/\D+/g, "");
  if (!s) return "Ingresá el N° de timbrado.";
  return RE_TIMBRADO.test(s) ? null : "El N° de timbrado son 8 dígitos.";
}
