import { sumarDiasYmd } from "@/lib/fechas/asuncion-bounds";

/** 0=Dom … 6=Sáb de un `YYYY-MM-DD` calendario. */
function diaSemana(ymd: string): number {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/**
 * Primer día (`YYYY-MM-DD`) de la ventana de los últimos N días hábiles
 * (lunes a viernes), contando `hoy` si es día hábil. Los fines de semana no
 * cuentan: un viernes cerrado se sigue viendo el lunes y el martes.
 */
export function desdeDiasHabiles(hoy: string, habiles = 3): string {
  let cursor = hoy;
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
