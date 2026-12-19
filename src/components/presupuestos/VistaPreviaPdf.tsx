"use client";

import { useEffect, useState } from "react";
import { ImageDown, Loader2, Maximize2, Minimize2, X } from "lucide-react";
import { fetchWithSupabaseSession } from "@/lib/api/fetch-with-supabase-session";

type Ajuste = "page-fit" | "page-width";

const PDFJS_VERSION = "4.4.168";
const PDFJS_URL = `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VERSION}/build/pdf.min.mjs`;
const PDFJS_WORKER = `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VERSION}/build/pdf.worker.min.mjs`;

/**
 * Vista previa de un PDF del sistema, en una ventana encima de la pantalla.
 *
 * Se trae con la sesión (los PDF piden estar logueado) y se muestra tal cual
 * va a salir impreso, sin descargarlo. Se puede ampliar a pantalla completa,
 * ajustar a la página o al ancho y bajar como imagen en alta resolución.
 */
export default function VistaPreviaPdf({
  url,
  titulo = "Vista previa",
  onClose,
}: {
  /** Ruta de la API que devuelve el PDF. */
  url: string;
  titulo?: string;
  onClose: () => void;
}) {
  const [src, setSrc] = useState<string | null>(null);
  const [blobRef, setBlobRef] = useState<Blob | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [ampliado, setAmpliado] = useState(false);
  const [ajuste, setAjuste] = useState<Ajuste>("page-fit");
  const [generandoImg, setGenerandoImg] = useState(false);
  const [errorImg, setErrorImg] = useState<string | null>(null);

  useEffect(() => {
    let vivo = true;
    let objeto: string | null = null;
    void (async () => {
      try {
        const r = await fetchWithSupabaseSession(url, { cache: "no-store" });
        if (!r.ok) throw new Error(r.status === 404 ? "No se encontró el documento." : `No se pudo generar (${r.status}).`);
        const blob = await r.blob();
        if (!vivo) return;
        objeto = URL.createObjectURL(blob);
        setBlobRef(blob);
        setSrc(objeto);
      } catch (e) {
        if (vivo) setError(e instanceof Error ? e.message : "No se pudo generar la vista previa.");
      }
    })();
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", esc);
    return () => {
      vivo = false;
      window.removeEventListener("keydown", esc);
      if (objeto) URL.revokeObjectURL(objeto);
    };
  }, [url, onClose]);

  async function descargarImagen() {
    if (!blobRef) return;
    setGenerandoImg(true);
    setErrorImg(null);
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const pdfjs: any = await import(/* webpackIgnore: true */ PDFJS_URL);
      pdfjs.GlobalWorkerOptions.workerSrc = PDFJS_WORKER;
      const data = new Uint8Array(await blobRef.arrayBuffer());
      const pdf = await pdfjs.getDocument({ data }).promise;
      const escala = 3; // alta resolución
      const canvases: HTMLCanvasElement[] = [];
      for (let n = 1; n <= pdf.numPages; n++) {
        const page = await pdf.getPage(n);
        const vp = page.getViewport({ scale: escala });
        const c = document.createElement("canvas");
        c.width = Math.floor(vp.width);
        c.height = Math.floor(vp.height);
        const ctx = c.getContext("2d");
        if (!ctx) throw new Error("canvas");
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, c.width, c.height);
        await page.render({ canvasContext: ctx, viewport: vp }).promise;
        canvases.push(c);
      }
      const ancho = Math.max(...canvases.map((c) => c.width));
      const alto = canvases.reduce((s, c) => s + c.height, 0);
      const out = document.createElement("canvas");
      out.width = ancho;
      out.height = alto;
      const octx = out.getContext("2d");
      if (!octx) throw new Error("canvas");
      octx.fillStyle = "#ffffff";
      octx.fillRect(0, 0, ancho, alto);
      let y = 0;
      for (const c of canvases) { octx.drawImage(c, 0, y); y += c.height; }
      const png: Blob | null = await new Promise((res) => out.toBlob(res, "image/png"));
      if (!png) throw new Error("png");
      const a = document.createElement("a");
      a.href = URL.createObjectURL(png);
      a.download = `${titulo.replace(/[^\w.-]+/g, "_")}.png`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    } catch {
      setErrorImg("No se pudo generar la imagen. Probá con Descargar PDF.");
    } finally {
      setGenerandoImg(false);
    }
  }

  const btn = "inline-flex items-center gap-1.5 rounded-lg border border-slate-300 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50";
  const btnOn = "inline-flex items-center gap-1.5 rounded-lg border border-[#4FAEB2] bg-[#4FAEB2]/10 px-2.5 py-1 text-xs font-medium text-slate-800";

  return (
    <div
      className={`fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 ${ampliado ? "p-0" : "p-4"}`}
      onClick={onClose}
    >
      <div
        className={`flex flex-col overflow-hidden bg-white shadow-2xl ${
          ampliado ? "h-full w-full" : "h-full max-h-[92vh] w-full max-w-4xl rounded-xl"
        }`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-4 py-2.5">
          <p className="text-sm font-semibold text-slate-800">{titulo}</p>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" onClick={() => setAjuste("page-fit")} className={ajuste === "page-fit" ? btnOn : btn}>
              Página completa
            </button>
            <button type="button" onClick={() => setAjuste("page-width")} className={ajuste === "page-width" ? btnOn : btn}>
              Ajustar al ancho
            </button>
            <button type="button" onClick={() => void descargarImagen()} disabled={!blobRef || generandoImg} className={btn}>
              {generandoImg ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ImageDown className="h-3.5 w-3.5" />} Descargar imagen
            </button>
            <button type="button" onClick={() => setAmpliado((v) => !v)} className={btn}>
              {ampliado ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
              {ampliado ? "Reducir" : "Ampliar"}
            </button>
            <button type="button" onClick={onClose} className="rounded p-1 text-slate-500 hover:bg-slate-100" aria-label="Cerrar">
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
        {errorImg && <p className="bg-rose-50 px-4 py-1.5 text-xs text-rose-700">{errorImg}</p>}
        <div className="flex-1 bg-slate-100">
          {error ? (
            <p className="p-6 text-sm text-rose-700">{error}</p>
          ) : src ? (
            <iframe key={ajuste} src={`${src}#zoom=${ajuste}`} title={titulo} className="h-full w-full" />
          ) : (
            <p className="flex items-center gap-2 p-6 text-sm text-slate-500">
              <Loader2 className="h-4 w-4 animate-spin" /> Armando el documento…
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
