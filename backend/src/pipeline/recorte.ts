// Encuadre de un material (assets.metadata.crop): lo aplican el render y la
// preview. Los encuadres se calculan con la caja del sujeto que marca el juez
// (escenas.ts::recorteDeSujeto): nunca lo cortan.

export interface CropSpec {
  // Centro relativo de la ventana (0..1) y cuanto se acerca (1,5x a 2x).
  x: number;
  y: number;
  zoom: number;
  // Clip: segundo del archivo desde donde arranca (otro momento).
  t?: number;
  // Movimiento de camara forzado (distinto al del uso original).
  motion?: "zoom_in" | "zoom_out" | "pan_left" | "pan_right" | "push";
  // Desenfocada (videos viejos: detras del rotulo de falla).
  blur?: boolean;
}

// Un recorte bien formado (lo que viene de assets.metadata.crop).
export function isCrop(value: unknown): value is CropSpec {
  const c = value as Partial<CropSpec> | null | undefined;
  return !!c && typeof c.x === "number" && typeof c.y === "number" && typeof c.zoom === "number" && c.zoom >= 1;
}

// Filtro ffmpeg del recorte (antes de escalar): ventana de iw/zoom x ih/zoom
// cuyo centro queda en (x, y) relativo, sin salirse de la imagen.
export function cropFilter(crop: CropSpec): string {
  const z = Math.max(1, crop.zoom);
  const { fx, fy } = cropOffset(crop);
  return `crop=iw/${z}:ih/${z}:(iw-iw/${z})*${fx.toFixed(4)}:(ih-ih/${z})*${fy.toFixed(4)}`;
}

// Desplazamiento de la ventana del recorte como fraccion de lo que sobra
// (0 = borde izquierdo/superior, 1 = derecho/inferior). El render lo usa en
// crop=... y la preview en transform-origin (mismo resultado).
export function cropOffset(crop: CropSpec): { fx: number; fy: number } {
  const z = Math.max(1, crop.zoom);
  const span = 1 - 1 / z || 1;
  const clamp = (v: number) => Math.min(1, Math.max(0, v));
  return { fx: clamp((crop.x - 0.5 / z) / span), fy: clamp((crop.y - 0.5 / z) / span) };
}
