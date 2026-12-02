// ESCENAS (pedido del cliente, 30/11/2026). La unidad de trabajo es la escena
// = UNA idea (2 a 4 frases, 8 a 20 s), no un plano de 5 s: antes cada pedazo
// de frase ("cerca de 300") buscaba su propia imagen exacta y la mitad fallaba.
// Adentro de una escena se corta entre tomas DEL MISMO SUJETO; las tomas no
// buscan nada: reparten el material que aprobo el juez para la escena.
//
// Este modulo no toca red ni base (lo prueban scripts/tests/escenas.test.ts).

import type { Phrase } from "../director/phrases.js";
import type { VisualCandidate } from "../lib/documentalSources.js";

export type Especificidad = "especifica" | "generica";
export type TipoPreferido = "video" | "imagen";

export interface FraseEscena {
  from: number;
  to: number;
  // De que habla ESA frase, en ingles. Igual al de la escena si sigue el sujeto.
  sujeto: string;
}

export interface EscenaPlan {
  numero: number;
  // Unidades (palabras) del plan, inclusive.
  from: number;
  to: number;
  sujeto: string;
  tituloVisual: string;
  alternativas: string[];
  tipoPreferido: TipoPreferido;
  especificidad: Especificidad;
  epoca?: number;
  lugar?: string;
  frases: FraseEscena[];
  // Busqueda de YouTube en el idioma del lugar, y articulo / entidad de Wikipedia.
  queryLocal?: string;
  articulo?: string;
  entidad?: string;
}

export const ESCENA_MAX = 20;

// ---------- Titulo visual y alternativas ----------

const ESTILO =
  /\b(cinematic|cinematographic|beautiful|stunning|epic|dramatic|moody|4k|8k|uhd|hd|high[- ]quality|high[- ]resolution|realistic|photorealistic|illustration|illustrated|aesthetic|close[- ]?up|wide[- ]?shot|drone[- ]?shot|b[- ]?roll|slow[- ]?motion|footage|stock)\b/gi;

const palabras = (s: string) => s.split(/\s+/).filter(Boolean);
const esIdentidad = (w: string) => /^["(]?\p{Lu}/u.test(w) || /\d/.test(w);

// Sin palabras de estilo y de 2 a 5 palabras. Si sobran, caen las que no
// identifican nada (nombres propios y fechas se quedan), en su orden.
export function limpiarTitulo(raw: string): string {
  const limpio = raw.replace(ESTILO, " ").replace(/["“”]/g, "").replace(/[.,;:]+(\s|$)/g, " ").replace(/\s+/g, " ").trim();
  const ws = palabras(limpio);
  if (ws.length <= 5) return ws.join(" ");
  const quedan = new Set<number>();
  for (let i = 0; i < ws.length && quedan.size < 5; i++) if (esIdentidad(ws[i]!)) quedan.add(i);
  for (let i = 0; i < ws.length && quedan.size < 5; i++) quedan.add(i);
  return ws.filter((_, i) => quedan.has(i)).join(" ");
}

// Nombres, lugares y fechas del titulo: lo que ninguna alternativa puede perder.
export function identidades(titulo: string): string[] {
  return palabras(titulo).filter(esIdentidad);
}

// Las alternativas cambian la descripcion y CONSERVAN nombres, fechas y
// lugares ("Apollo 11" no pasa a "a rocket"): lo que falta se agrega.
export function alternativasDe(titulo: string, raw: unknown): string[] {
  const ids = identidades(titulo);
  const out: string[] = [];
  for (const r of Array.isArray(raw) ? raw : []) {
    if (typeof r !== "string") continue;
    const alt = r.replace(ESTILO, " ").replace(/["“”]/g, "").replace(/\s+/g, " ").trim();
    if (!alt) continue;
    const tiene = new Set(palabras(alt).map((w) => plano(w)));
    const faltan = ids.filter((w) => !tiene.has(plano(w)));
    const fixed = [...faltan.filter((w) => !/^\d+$/.test(w)), ...palabras(alt), ...faltan.filter((w) => /^\d+$/.test(w))].join(" ");
    if (plano(fixed) === plano(titulo) || out.some((o) => plano(o) === plano(fixed))) continue;
    out.push(fixed);
  }
  return out.slice(0, 3);
}

// ---------- Una idea por escena ----------

const plano = (s: string) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
const VACIAS = new Set(["the", "and", "with", "from", "into", "over", "las", "los", "del", "con", "una", "para", "por"]);
const raices = (s: string) => new Set(plano(s).split(" ").filter((w) => w.length >= 3 && !VACIAS.has(w)).map((w) => w.replace(/(es|s)$/, "").slice(0, 6)));

// ¿El mismo sujeto? Igual, o comparten casi todo el mas corto: dos frases del
// mismo video suelen compartir el lugar ("Paricutin tremors" y "Dionisio Pulido
// Paricutin farmer") y son ideas distintas.
export function mismoSujeto(a: string, b: string): boolean {
  if (!a.trim() || !b.trim()) return true;
  if (plano(a) === plano(b)) return true;
  const ra = raices(a);
  const rb = raices(b);
  if (!ra.size || !rb.size) return true;
  let comun = 0;
  for (const w of ra) if (rb.has(w)) comun += 1;
  return comun / Math.min(ra.size, rb.size) >= 0.67;
}

// Escenas cuyas frases cambian de sujeto: lista para pedirle UNA correccion.
export function escenasMezcladas(escenas: EscenaPlan[]): EscenaPlan[] {
  return escenas.filter((e) => e.frases.some((f) => !mismoSujeto(f.sujeto, e.tituloVisual) && !mismoSujeto(f.sujeto, e.sujeto)));
}

// Si una frase habla de otro sujeto, es otra escena. La nueva toma el sujeto de
// esa frase como titulo y hereda lugar y epoca.
export function separarIdeas(escenas: EscenaPlan[]): { escenas: EscenaPlan[]; separadas: number } {
  const out: EscenaPlan[] = [];
  let separadas = 0;
  for (const e of escenas) {
    const grupos: { sujeto: string; frases: FraseEscena[] }[] = [];
    for (const f of e.frases) {
      const propio = mismoSujeto(f.sujeto, e.tituloVisual) || mismoSujeto(f.sujeto, e.sujeto) ? "" : f.sujeto;
      const last = grupos[grupos.length - 1];
      if (last && (last.sujeto === propio || (!!last.sujeto && !!propio && mismoSujeto(last.sujeto, propio)))) last.frases.push(f);
      else grupos.push({ sujeto: propio, frases: [f] });
    }
    if (grupos.length <= 1) {
      // Todas las frases hablan de otra cosa que el titulo: manda lo que se dice.
      if (grupos[0]?.sujeto) out.push({ ...e, sujeto: grupos[0].sujeto, tituloVisual: limpiarTitulo(grupos[0].sujeto), alternativas: [] });
      else out.push(e);
      continue;
    }
    separadas += grupos.length - 1;
    grupos.forEach((g, i) => {
      const from = i === 0 ? e.from : g.frases[0]!.from;
      const to = i === grupos.length - 1 ? e.to : grupos[i + 1]!.frases[0]!.from - 1;
      if (!g.sujeto) return out.push({ ...e, from, to, frases: g.frases });
      const { queryLocal: _q, articulo: _a, entidad: _e, ...base } = e;
      out.push({ ...base, from, to, sujeto: g.sujeto, tituloVisual: limpiarTitulo(g.sujeto), alternativas: [], frases: g.frases });
    });
  }
  return { escenas: renumerar(out), separadas };
}

// Sin huecos ni solapes, de la primera a la ultima palabra.
export function cubrir(escenas: EscenaPlan[], total: number): EscenaPlan[] {
  const out: EscenaPlan[] = [];
  for (const e of [...escenas].sort((a, b) => a.from - b.from || a.to - b.to)) {
    const prev = out[out.length - 1];
    const from = prev ? prev.to + 1 : 0;
    if (e.to < from) continue;
    if (prev && e.from > from) prev.to = e.from - 1;
    out.push({ ...e, from: prev ? prev.to + 1 : 0 });
  }
  const last = out[out.length - 1];
  if (last) last.to = total - 1;
  for (const e of out) {
    e.frases = e.frases.map((f) => ({ ...f, from: Math.max(f.from, e.from), to: Math.min(f.to, e.to) })).filter((f) => f.to >= f.from);
    if (!e.frases.length) e.frases = [{ from: e.from, to: e.to, sujeto: e.tituloVisual }];
  }
  return renumerar(out);
}

// Una escena de mas de 20 s se parte en un limite de frase (mismo titulo).
export function partirLargas(escenas: EscenaPlan[], units: Phrase[]): EscenaPlan[] {
  const fin = (to: number) => units[to + 1]?.start ?? units[to]!.end;
  const out: EscenaPlan[] = [];
  for (const e of escenas) {
    let from = e.from;
    let frases: FraseEscena[] = [];
    e.frases.forEach((f, i) => {
      if (frases.length && fin(f.to) - units[from]!.start > ESCENA_MAX) {
        out.push({ ...e, from, to: f.from - 1, frases });
        from = f.from;
        frases = [];
      }
      frases.push(f);
      if (i === e.frases.length - 1) out.push({ ...e, from, to: e.to, frases });
    });
  }
  return renumerar(out);
}

export function renumerar(escenas: EscenaPlan[]): EscenaPlan[] {
  return escenas.map((e, i) => ({ ...e, numero: i + 1 }));
}

// Una toma que el montajista marca como de OTRA idea abre su propia escena.
export interface TomaPlan {
  from: number;
  to: number;
  escena?: number;
  otraIdea?: string;
}
export function separarTomas<T extends TomaPlan>(escenas: EscenaPlan[], tomas: T[]): { escenas: EscenaPlan[]; tomas: T[]; separadas: number } {
  const out: EscenaPlan[] = [];
  let separadas = 0;
  for (const e of escenas) {
    const suyas = tomas.filter((t) => t.from >= e.from && t.from <= e.to).sort((a, b) => a.from - b.from);
    const cortes: { from: number; titulo: string }[] = [];
    let actual = e.tituloVisual;
    for (const t of suyas) {
      const titulo = t.otraIdea && !mismoSujeto(t.otraIdea, e.tituloVisual) ? limpiarTitulo(t.otraIdea) : e.tituloVisual;
      if (cortes.length && mismoSujeto(titulo, actual)) continue;
      cortes.push({ from: cortes.length ? t.from : e.from, titulo });
      actual = titulo;
    }
    if (cortes.length <= 1 && (!cortes[0] || cortes[0].titulo === e.tituloVisual)) {
      out.push(e);
      continue;
    }
    separadas += Math.max(0, cortes.length - 1);
    cortes.forEach((c, i) => {
      const from = c.from;
      const to = i === cortes.length - 1 ? e.to : cortes[i + 1]!.from - 1;
      if (c.titulo === e.tituloVisual) return out.push({ ...e, from, to, frases: [{ from, to, sujeto: c.titulo }] });
      const { queryLocal: _q, articulo: _a, entidad: _en, ...base } = e;
      out.push({ ...base, from, to, sujeto: c.titulo, tituloVisual: c.titulo, alternativas: [], frases: [{ from, to, sujeto: c.titulo }] });
    });
  }
  const nuevas = renumerar(out);
  for (const t of tomas) t.escena = nuevas.find((e) => t.from >= e.from && t.from <= e.to)?.numero ?? nuevas.length;
  return { escenas: nuevas, tomas, separadas };
}

// ---------- Fuentes ----------

export type FuenteEscena = "youtube" | "commons" | "wikipedia" | "wikidata" | "openverse" | "archive" | "nasa" | "pexels" | "pixabay";
export const FUENTES_REALES: FuenteEscena[] = ["youtube", "commons", "wikipedia", "wikidata", "openverse", "archive", "nasa"];
export const FUENTES_STOCK: FuenteEscena[] = ["pexels", "pixabay"];

// El stock entra SOLO en escenas genericas.
export function fuentesDe(e: Pick<EscenaPlan, "especificidad">, youtube: boolean): FuenteEscena[] {
  const reales = FUENTES_REALES.filter((f) => f !== "youtube" || youtube);
  return e.especificidad === "generica" ? [...reales, ...FUENTES_STOCK] : reales;
}

// Hasta 10 candidatos mezclados: uno de cada fuente por vuelta; a igual vuelta,
// primero los del tipo preferido. Nada de stock en una escena especifica,
// venga por donde venga.
export const MAX_CANDIDATOS = 10;
const ES_STOCK = new Set<string>(["pexels", "pixabay", "coverr", "unsplash"]);
export function mezclarCandidatos(
  listas: Partial<Record<FuenteEscena, VisualCandidate[]>>,
  e: Pick<EscenaPlan, "especificidad" | "tipoPreferido">,
  max = MAX_CANDIDATOS
): VisualCandidate[] {
  const quiere = e.tipoPreferido === "video" ? "VIDEO" : "IMAGE";
  const filas = Object.values(listas).map((l) =>
    (l ?? []).filter((c) => e.especificidad === "generica" || !ES_STOCK.has(c.provider)).sort((a, b) => Number(b.type === quiere) - Number(a.type === quiere))
  );
  const out: VisualCandidate[] = [];
  const vistos = new Set<string>();
  for (let k = 0; out.length < max && filas.some((f) => f.length > k); k++) {
    const vuelta = filas.flatMap((f) => (f[k] ? [f[k]!] : [])).sort((a, b) => Number(b.type === quiere) - Number(a.type === quiere));
    for (const c of vuelta) {
      const t = claveTitulo(c);
      if (out.length >= max || vistos.has(c.url) || (t && vistos.has(t))) continue;
      vistos.add(c.url);
      if (t) vistos.add(t);
      out.push(c);
    }
  }
  return out;
}

// La misma foto llega por Commons y por Openverse con URLs distintas pero con
// el mismo titulo ("San Juan Parangaricutiro, iglesia 07"): se cuenta una vez.
// Solo titulos de fotos con algo que los distinga (no "IMG_1234" ni videos de
// YouTube, que comparten titulo entre tramos).
export function claveTitulo(c: Pick<VisualCandidate, "title" | "provider" | "type">): string | null {
  if (c.provider === "youtube" || !c.title) return null;
  const t = c.title
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/\.(jpe?g|png|tiff?|gif|webp)$/, "")
    .replace(/^file:/, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  if (t.length < 10 || /^(img|dsc|dscn|p|pict|photo)\s?\d+$/.test(t)) return null;
  return `t:${t}`;
}

// Busqueda de reserva, sin nombres ni fechas: "Nuevo San Juan forestry company"
// pasa a "forestry company Mexico". Cae lo que nombra el lugar de la escena,
// las fechas y los nombres propios (mayuscula despues de la primera palabra,
// o la primera si la sigue otra con mayuscula). "" si no queda nada (una
// persona con nombre no tiene reserva generica).
export function consultaSinNombres(titulo: string, lugar?: string): string {
  const norm = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  const enLugar = new Set(norm(lugar ?? "").split(/[^a-z0-9]+/).filter((w) => w.length > 2));
  const ws = palabras(limpiarTitulo(titulo));
  const quedan = ws.filter((w, i) => {
    if (/\d/.test(w) || enLugar.has(norm(w))) return false;
    if (!/^\p{Lu}/u.test(w)) return true;
    if (i > 0) return false;
    return !(ws[1] && /^\p{Lu}/u.test(ws[1]));
  });
  if (!quedan.length) return "";
  const pais = norm(lugar ?? "").split(",").pop()?.trim();
  return [...quedan, ...(pais && pais.length > 2 && !quedan.some((w) => norm(w) === pais) ? [pais.replace(/^\p{Ll}/u, (x) => x.toUpperCase())] : [])].join(" ");
}

// Recorte de un material ya aprobado en otra escena: otra zona y otro
// movimiento, para que no se note que es la misma imagen. Con caja, alrededor
// del sujeto; sin caja, un tercio al costado. Un clip, ademas, otro momento.
export function encuadreDeReuso(caja: Caja | undefined, vez: number, segundos?: number): { x: number; y: number; zoom: number; t?: number; motion: "zoom_in" | "zoom_out" | "pan_left" | "pan_right" | "push" } {
  const motions = ["pan_left", "zoom_out", "pan_right", "zoom_in"] as const;
  const motion = motions[vez % motions.length]!;
  const zoom = 1.6;
  const base = caja ? { x: caja.x + caja.ancho / 2, y: caja.y + caja.alto / 2 } : { x: vez % 2 ? 0.68 : 0.32, y: 0.45 };
  const lim = (v: number) => Math.min(0.85, Math.max(0.15, v));
  return { x: lim(base.x), y: lim(base.y), zoom, ...(segundos && segundos > 6 ? { t: Math.round(segundos * 0.55 * 100) / 100 } : {}), motion };
}

// ---------- Eleccion por puntaje ----------

export interface Caja {
  x: number;
  y: number;
  ancho: number;
  alto: number;
}
export type TipoImagen = "foto" | "mapa" | "diagrama" | "satelite" | "collage" | "captura";
export type Certeza = "seguro" | "probable" | "no_se";
export interface VeredictoEscena {
  index: number;
  code: string;
  puntaje: number;
  certeza: Certeza;
  texto: boolean;
  tipoImagen: TipoImagen;
  logoCorner?: string;
}

export const PUNTAJE_MINIMO = 50;
// En una escena generica del lugar y la epoca alcanza con menos (San Juan,
// 02/12/2026: lo del lugar correcto quedaba entre 35 y 49).
export const PUNTAJE_MINIMO_GENERICA = 40;
const PIDE_GRAFICO = /\b(map|maps|diagram|satellite|chart|plan|landsat)\b/i;

// Texto, collages, capturas y el logo chico de esquina RESTAN puntos (vetan la
// marca de agua, la gente a camara y las contradicciones: eso va en el codigo).
export function puntajeFinal(v: Pick<VeredictoEscena, "puntaje" | "texto" | "tipoImagen" | "logoCorner">, tituloVisual: string): number {
  let p = v.puntaje;
  // GoMotion: el texto resta, no veta (un archivo de 1943 con su placa sirve).
  if (v.texto) p -= 10;
  if (v.tipoImagen === "collage" || v.tipoImagen === "captura") p -= 25;
  if (["mapa", "diagrama", "satelite"].includes(v.tipoImagen) && !PIDE_GRAFICO.test(tituloVisual)) p -= 20;
  if (v.logoCorner) p -= 5;
  return Math.max(0, p);
}

// Aprobados, el mejor primero (reglas de GoMotion):
// - una contradiccion veta siempre (eso llega como codigo, no como "ok");
// - en una escena especifica vale "seguro" o "probable" (el titulo o la fuente
//   respaldan la identidad); lo generico ahi es una falla;
// - en una generica vale material del lugar y la epoca, con cualquier certeza;
// - "no se" pierde contra cualquier seguro o probable; entre los que quedan,
//   gana el mejor puntaje.
export function aprobados<T extends VeredictoEscena>(veredictos: T[], e: Pick<EscenaPlan, "especificidad" | "tituloVisual" | "tipoPreferido">, tipoDe: (index: number) => "VIDEO" | "IMAGE"): T[] {
  const quiere = e.tipoPreferido === "video" ? "VIDEO" : "IMAGE";
  const generica = e.especificidad === "generica";
  const minimo = generica ? PUNTAJE_MINIMO_GENERICA : PUNTAJE_MINIMO;
  const pasan = veredictos.filter((v) => {
    if (v.code !== "ok" && !(v.code === "generico" && generica)) return false;
    if (puntajeFinal(v, e.tituloVisual) < minimo) return false;
    return generica || v.certeza !== "no_se";
  });
  const firmes = pasan.filter((v) => v.certeza !== "no_se");
  const nota = (v: T) => puntajeFinal(v, e.tituloVisual) + (tipoDe(v.index) === quiere ? 5 : 0);
  return (firmes.length ? firmes : pasan).sort((a, b) => nota(b) - nota(a));
}

// ---------- Reparto del material entre las tomas ----------

// Un material aprobado: una foto dura lo que haga falta; un clip, lo suyo.
export interface MaterialDur {
  tipo: "IMAGE" | "VIDEO";
  segundos?: number;
}
export interface Intervalo {
  material: number;
  desde: number;
  hasta: number;
}
export const MARGEN_CLIP = 0.25;
const MIN_INTERVALO = 2.2;

const cupo = (m: MaterialDur) => (m.tipo === "IMAGE" ? Infinity : Math.max(0, (m.segundos ?? 0) - MARGEN_CLIP));

// Reparte la escena entre sus materiales, cada uno en UN tramo continuo (con
// un solo material, toda la escena: sin cortes que salten entre recortes de la
// misma foto). Los cortes caen en los limites de toma; si un clip no alcanza se
// corre el corte DENTRO de la escena. null: no alcanza (nunca congelar ni
// estirar entre escenas).
export function repartirTomas(tomas: number[], materiales: MaterialDur[]): Intervalo[] | null {
  const total = tomas.reduce((a, b) => a + b, 0);
  if (!tomas.length || !materiales.length) return null;
  const limites = [0];
  for (const t of tomas) limites.push(limites[limites.length - 1]! + t);
  const maxK = Math.min(tomas.length, materiales.length, 3);

  // Con la mayor cantidad de materiales posible: primero con los cortes en los
  // limites de toma y, si un clip no llega, corriendo el corte dentro de la escena.
  const exacto = (k: number): Intervalo[] | null => {
    let mejor: { out: Intervalo[]; nota: number } | null = null;
    for (const orden of ordenes(materiales.length, k)) {
      for (const grupos of composiciones(tomas.length, k)) {
        const out: Intervalo[] = [];
        let i = 0;
        let ok = true;
        grupos.forEach((g, n) => {
          const desde = limites[i]!;
          const hasta = limites[i + g]!;
          if (cupo(materiales[orden[n]!]!) < hasta - desde) ok = false;
          out.push({ material: orden[n]!, desde, hasta });
          i += g;
        });
        if (!ok) continue;
        // Parejo, y respetando el orden del juez.
        const nota = Math.max(...out.map((x) => x.hasta - x.desde)) + orden.reduce((t, m, n) => t + Math.abs(m - n) * 0.5, 0);
        if (!mejor || nota < mejor.nota) mejor = { out, nota };
      }
    }
    return mejor ? mejor.out : null;
  };
  // Los clips dan lo que tienen y el resto lo cubren los otros materiales de la
  // MISMA escena (nunca la escena de al lado).
  const corrido = (k: number): Intervalo[] | null => {
    for (const orden of ordenes(materiales.length, k)) {
      const cupos = orden.map((m) => cupo(materiales[m]!));
      if (cupos.some((c) => c < MIN_INTERVALO) || cupos.reduce((x, y) => x + y, 0) < total || total < k * MIN_INTERVALO) continue;
      const largos = cupos.map((c) => Math.min(c, total / k));
      for (let vuelta = 0; vuelta < 5; vuelta++) {
        const falta = total - largos.reduce((x, y) => x + y, 0);
        if (falta < 0.01) break;
        const libres = largos.flatMap((l, n) => (cupos[n]! - l > 0.01 ? [n] : []));
        for (const n of libres) largos[n] = Math.min(cupos[n]!, largos[n]! + falta / libres.length);
      }
      let t = 0;
      return orden.map((m, n) => {
        const desde = t;
        t = n === k - 1 ? total : t + largos[n]!;
        return { material: m, desde, hasta: t };
      });
    }
    return null;
  };
  for (let k = maxK; k >= 1; k--) {
    const r = exacto(k) ?? (k > 1 ? corrido(k) : null);
    if (r) return r;
  }
  // Ultimo: mas materiales que tomas (dos clips cortos para una toma larga).
  for (let k = maxK + 1; k <= Math.min(materiales.length, 3); k++) {
    const r = corrido(k);
    if (r) return r;
  }
  return null;
}

function composiciones(n: number, k: number): number[][] {
  if (k === 1) return [[n]];
  const out: number[][] = [];
  for (let a = 1; a <= n - k + 1; a++) for (const r of composiciones(n - a, k - 1)) out.push([a, ...r]);
  return out;
}

function ordenes(n: number, k: number): number[][] {
  if (k === 0) return [[]];
  const out: number[][] = [];
  const rec = (pre: number[]) => {
    if (pre.length === k) return void out.push(pre);
    for (let i = 0; i < n; i++) if (!pre.includes(i)) rec([...pre, i]);
  };
  rec([]);
  return out;
}

// Que parte de cada toma muestra cada intervalo (una toma puede tener dos).
export interface Porcion {
  toma: number;
  material: number;
  segundos: number;
  // Segundo del material en que arranca (los clips siguen donde iban).
  desdeMaterial: number;
}
export function porcionesDe(tomas: number[], intervalos: Intervalo[]): Porcion[] {
  const out: Porcion[] = [];
  let t = 0;
  tomas.forEach((d, toma) => {
    const a = t;
    const b = t + d;
    for (const x of intervalos) {
      const desde = Math.max(a, x.desde);
      const hasta = Math.min(b, x.hasta);
      if (hasta - desde > 0.05) out.push({ toma, material: x.material, segundos: hasta - desde, desdeMaterial: desde - x.desde });
    }
    t = b;
  });
  return out;
}

// ---------- Material rechazado ----------

export interface UsoMaterial {
  escena: number;
  fila: string;
  url: string;
  // Plano original si es un recorte.
  cropOf?: number;
  orden: number;
}

// Cuando el QA rechaza un material se invalidan TODOS sus usos: el mismo
// archivo en cualquier escena, los recortes que salen de esos planos y las
// tomas de esas escenas. Devuelve las escenas que se vuelven a resolver.
export function escenasAfectadas(usos: UsoMaterial[], rechazadas: Iterable<string>): Set<number> {
  const urls = new Set(rechazadas);
  const escenas = new Set<number>();
  let antes = -1;
  while (antes !== escenas.size) {
    antes = escenas.size;
    for (const u of usos) if (urls.has(u.url)) escenas.add(u.escena);
    const ordenes = new Set(usos.filter((u) => urls.has(u.url)).map((u) => u.orden));
    for (const u of usos) {
      if (u.cropOf !== undefined && ordenes.has(u.cropOf)) {
        escenas.add(u.escena);
        urls.add(u.url);
      }
    }
  }
  return escenas;
}

// Lo que ya no puede volver: material rechazado, videos de IA o ficcion (todo
// el documental) y tramos ya rechazados (no se vuelven a bajar).
export class Descartes {
  private material = new Set<string>();
  private videos = new Map<string, string>();
  private tramos = new Map<string, number[]>();
  private porEscena = new Map<number, Set<string>>();

  static clave(c: Pick<VisualCandidate, "provider" | "external_id">): string {
    return `${c.provider}:${c.external_id.split("@")[0]!.split("#")[0]}`;
  }
  // Rechazo propio del material (marca, gente a camara, oscuro, QA): para todos.
  rechazar(c: Pick<VisualCandidate, "provider" | "external_id" | "url">): void {
    this.material.add(Descartes.clave(c));
    this.material.add(c.url);
  }
  // Rechazo del QA de un tramo de YouTube: cae ese archivo, no el video entero.
  rechazarUrl(url: string): void {
    this.material.add(url);
  }
  // No sirve para ESTA escena (otro sujeto, otra epoca): para otra, puede que si.
  rechazarEn(escena: number, c: Pick<VisualCandidate, "provider" | "external_id">): void {
    const s = this.porEscena.get(escena) ?? new Set<string>();
    s.add(Descartes.clave(c));
    this.porEscena.set(escena, s);
  }
  rechazarVideo(id: string, motivo: string): void {
    this.videos.set(id, motivo);
  }
  rechazarTramo(id: string, t: number): void {
    this.tramos.set(id, [...(this.tramos.get(id) ?? []), t]);
  }
  tramoRechazado(id: string, t: number, cerca = 20): boolean {
    return (this.tramos.get(id) ?? []).some((x) => Math.abs(x - t) < cerca);
  }
  fuera(c: Pick<VisualCandidate, "provider" | "external_id" | "url">, escena?: number): boolean {
    const k = Descartes.clave(c);
    if (this.material.has(k) || this.material.has(c.url)) return true;
    if (c.provider === "youtube" && this.videos.has(c.external_id.split("@")[0]!)) return true;
    return escena !== undefined && !!this.porEscena.get(escena)?.has(k);
  }
  resumen(): { materiales: number; videos: { id: string; motivo: string }[]; tramos: number } {
    return {
      materiales: this.material.size,
      videos: [...this.videos].map(([id, motivo]) => ({ id, motivo })),
      tramos: [...this.tramos.values()].reduce((n, t) => n + t.length, 0),
    };
  }
}

// Codigos propios de la imagen (valen para todo el video) y los que dependen
// de la escena ("equivocado", "epoca", "generico").
export const RECHAZO_PROPIO = new Set(["marca_agua", "oscuro"]);

// ---------- Recortes por la caja del sujeto ----------

export function cajaDe(raw: unknown): Caja | undefined {
  const c = raw as Record<string, unknown> | null | undefined;
  if (!c || typeof c !== "object") return undefined;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : NaN);
  const x = Math.max(0, Math.min(1, n(c.x)));
  const y = Math.max(0, Math.min(1, n(c.y)));
  const ancho = Math.min(1 - x, n(c.ancho));
  const alto = Math.min(1 - y, n(c.alto));
  if (![x, y, ancho, alto].every((v) => Number.isFinite(v)) || ancho <= 0.02 || alto <= 0.02) return undefined;
  return { x, y, ancho, alto };
}

// Encuadre que CONTIENE la caja del sujeto, con `margen` alrededor (lo que se
// come el movimiento de camara). El zoom baja hasta que entra; null si no se
// puede acercar sin cortarlo.
export function recorteDeSujeto(caja: Caja, zoom: number, margen = 0.06): { x: number; y: number; zoom: number } | null {
  const ancho = Math.min(1, caja.ancho + 2 * margen);
  const alto = Math.min(1, caja.alto + 2 * margen);
  const z = Math.min(zoom, 1 / ancho, 1 / alto);
  if (z < 1.04) return null;
  const media = 0.5 / z;
  const centro = (v: number) => Math.min(1 - media, Math.max(media, v));
  return { x: centro(caja.x + caja.ancho / 2), y: centro(caja.y + caja.alto / 2), zoom: Math.round(z * 1000) / 1000 };
}

// ---------- Ilustraciones ----------

export const TOPE_ILUSTRACIONES = 0.25;
export function avisoIlustraciones(ilustradas: number[], total: number): string | null {
  if (total === 0 || ilustradas.length / total <= TOPE_ILUSTRACIONES) return null;
  return `ilustraciones: ${ilustradas.length} de ${total} escenas (${Math.round((ilustradas.length / total) * 100)} %, tope ${TOPE_ILUSTRACIONES * 100} %): escenas ${ilustradas.join(", ")} -- revisar la busqueda`;
}
