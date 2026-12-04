import { sumarDiasYmd } from "@/lib/fechas/asuncion-bounds";

/** 0=Dom … 6=Sáb de un `YYYY-MM-DD` calendario. */
function diaSemana(ymd: string): number {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/**
 * Primer día (`YYYY-MM-DD`) de la ventana: hoy + los N días hábiles
 * anteriores (lunes a viernes), sin contar hoy. Un viernes se ve hoy más
 * martes, miércoles y jueves.
 */
export function desdeDiasHabiles(hoy: string, habiles = 3): string {
  let cursor = sumarDiasYmd(hoy, -1);
  let contados = 0;
  for (let i = 0; i < 30; i++) {
    const dow = diaSemana(cursor);
    if (dow !== 0 && dow !== 6) {
      contados++;
      if (contados >= habiles) return cursor;
    }
    cursor = sumarDiasYmd(cursor, -1);
  }
  return cursor;
}
