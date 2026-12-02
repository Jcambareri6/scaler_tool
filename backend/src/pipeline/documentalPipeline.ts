import Anthropic from "@anthropic-ai/sdk";
import { spawn } from "node:child_process";
import { rm } from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";
import { uploadPublicFile } from "../lib/storage.js";
import { contactSheet, grabFrame, type SheetTile } from "./documentalQa.js";
import { supabase } from "../lib/supabase.js";
import { runTool } from "../tools/index.js";
import { getActiveProvider } from "../lib/providers.js";
import { mapWithConcurrency } from "../lib/concurrency.js";
import { reportJobProgress } from "../lib/jobProgress.js";
import { makeWorkDir } from "../lib/workDir.js";
import { envInt } from "../lib/env.js";
import { buildPhrases, type Phrase } from "../director/phrases.js";
import { directMontaje, leadOf, type MontajePlan, type PlannedShot, type ShotGraphic } from "../director/montajista.js";
import { JUDGE_MODEL, QA_MODEL } from "../director/visualJudge.js";
import { HuellaRegistry } from "../lib/huella.js";
import { correctPlace, haversineKm } from "../lib/geocode.js";
import { MAPA_MODEL, directMapa } from "../director/directorMapa.js";
import { formatValue, poblacion, samplePoints, serie } from "../lib/datosAbiertos.js";
import { getDocumentalStyle, type DocumentalStyle } from "../lib/documentalStyles.js";
import { prewarmYouTubeSearches, youtubeEnabled } from "../lib/youtubeSource.js";
import { buildLibrary, type LibraryVideo } from "../lib/documentalLibrary.js";
import { archivoCreditos, type ObraCredito } from "../lib/creditos.js";
import { definirEstilo, saldoSnapgen, type EstiloSerie } from "../lib/ilustracion.js";
import { motionCatalog } from "../lib/motion.js";
import { plannableTypes } from "../tools/planOverlays.tool.js";
import { Descartes, avisoIlustraciones } from "./escenas.js";
import { contextosDeEscenas, nuevoEstado, qaDeEscenas, resolverTodas, tomasDeUnaImagen, type EscenaEstado, type Resolucion } from "./resolverEscenas.js";
import type { TranscribedWord } from "../tools/transcribeAudio.tool.js";
import type { GenerateOverlayInput, GenerateOverlayOutput } from "../tools/generateOverlay.tool.js";
import type { ContentPolicy, OverlaySpec, OverlayType } from "../types/shared/typeShared.js";

// HUB del formato documental (estilo Make a Videos sobre la arquitectura hub
// and spoke de Scaler):
//   1. Montajista (director/montajista.ts): el guion en ESCENAS (una idea cada
//      una) con su titulo visual, y las tomas y graficos de cada escena.
//   2. Cada TOMA es una fila de `scenes` (la revision, el reemplazo,
//      build_timeline y el render siguen igual) agrupada por content.escena.
//   3. Por ESCENA (resolverEscenas.ts): todas las fuentes en paralelo y un
//      juicio con la narracion completa; las tomas reparten lo aprobado.
//   4. Sin imagen real: una ilustracion con el estilo de la serie.
//   5. Graficos y rotulos: los del plan, validados en modo estricto
//      (generate_overlay, texto literal del guion), como siempre.

// El tema del video y el lugar de la historia: el QA no los cuenta como obra repetida.
function mainSubjectsOf(ctx: DocumentalContext): string[] {
  return [ctx.videoTopic, ctx.storyPlace, ...(ctx.storyPlace?.split(",") ?? [])].map((s) => s?.trim() ?? "").filter(Boolean);
}

export function normTema(s: string): string {
  return s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
}

const require = createRequire(import.meta.url);
const ffmpegPath = require("ffmpeg-static") as string | null;

export interface DocumentalContext {
  projectId: string;
  userId: string;
  jobId: string;
  scriptId: string;
  scriptText: string;
  words: TranscribedWord[];
  videoTopic?: string;
  styleId?: string | null;
  contentPolicy?: ContentPolicy;
  channelLanguage?: string | null;
  // Donde pasa la historia (storyPlace, una vez por video): va al juez.
  storyPlace?: string;
  // Medicion (solo mide): segundos esperando un lugar de bajada de YouTube
  // vs. bajando, y tramos por via.
  bajadas?: { esperaMs: number; bajandoMs: number; porVia: Record<string, { n: number; ms: number }> };
  // Biblioteca del video (YouTube escaneado y descrito una sola vez).
  library?: LibraryVideo[];
}

export interface ShotRow {
  id: string;
  order: number;
  text: string;
  shot: PlannedShot;
  start: number;
  end: number;
}

interface ShotOutcome {
  sceneId: string;
  order: number;
  escena: number;
  source: string;
  qa: "ok" | "seguro";
  provider?: string;
  rejected: number;
}

function phraseText(phrases: Phrase[], shot: PlannedShot): string {
  return phrases.slice(shot.from, shot.to + 1).map((p) => p.text).join(" ");
}

function formatTime(totalSeconds: number): string {
  const s = Math.max(0, Math.round(totalSeconds));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

const MAP_OVERLAYS = new Set(["map_marker", "map_globe"]);

function toSpec(g: ShotGraphic, basemap?: "satellite" | "dark"): OverlaySpec {
  return {
    type: g.type as OverlayType,
    text: g.text,
    source: "script",
    ...(g.label ? { label: g.label } : {}),
    ...(g.items ? { items: g.items } : {}),
    ...(g.icon ? { icon: g.icon } : {}),
    ...(g.geo ? { geo: g.geo } : {}),
    ...(basemap && MAP_OVERLAYS.has(g.type) ? { basemap } : {}),
  };
}

// Graficos con datos reales por plano (attachData).
const dataSpecs = new WeakMap<PlannedShot, OverlaySpec>();

// Trae las cifras del Banco Mundial de los planos con `datos`. Sin datos (pais
// sin codigo, region, serie vacia) el plano sigue con su grafico o su visual:
// "un grafico con una linea inventada es peor que ningun grafico".
async function attachData(shots: PlannedShot[]): Promise<{ con: number; sin: number }> {
  const counts = { con: 0, sin: 0 };
  let last = -Infinity;
  for (const [i, shot] of shots.entries()) {
    const d = shot.datos;
    if (!d) continue;
    // Como mucho 2 por video y nunca seguidos.
    if (counts.con >= 2 || i - last < 2) {
      delete shot.datos;
      continue;
    }
    let spec: OverlaySpec | null = null;
    if (d.tipo === "serie" && d.indicador) {
      const s = await serie(d.pais, d.indicador, d.desde ?? 1960, d.hasta ?? new Date().getFullYear()).catch(() => null);
      if (s) {
        spec = {
          type: "line_chart",
          text: d.titulo || `${s.nombre} · ${s.pais}`,
          label: s.fuente,
          source: "data",
          items: samplePoints(s.puntos, 8).map((p) => ({ label: String(p.anio), text: formatValue(p.valor) })),
        };
      }
    } else if (d.tipo === "piramide") {
      const years = d.anios?.length ? d.anios : [1960, new Date().getFullYear() - 2, 2050];
      const p = await poblacion(d.pais, years).catch(() => null);
      if (p && p.anios.length) {
        spec = {
          type: "population_pyramid",
          text: d.titulo || `Población · ${p.pais}`,
          label: p.fuente,
          source: "data",
          pyramid: { years: p.anios.map((a) => ({ year: a.anio, men: a.hombres, women: a.mujeres })) },
        };
      }
    }
    if (spec) {
      dataSpecs.set(shot, spec);
      counts.con += 1;
      last = i;
    } else {
      delete shot.datos;
      counts.sin += 1;
    }
  }
  return counts;
}

// Coordenadas reales (geocode.ts, como MaV): el lugar de cada plano y la
// coordenada de cada mapa se corrigen si el modelo se equivoco por mas de
// 25 km o no la dio, y llevan el tamano del sitio (elige el zoom).
async function correctPlaces(shots: PlannedShot[]): Promise<number> {
  let corrected = 0;
  // Primer lugar ya ubicado del video: pista para los que vienen sin coordenada.
  let anchor: { lat: number; lon: number } | undefined;
  const fix = async (name: string, model: { lat: number; lon: number } | undefined) => {
    const fixed = await correctPlace(name, model, anchor);
    if (fixed) anchor ??= { lat: fixed.lat, lon: fixed.lon };
    return fixed;
  };
  for (const shot of shots) {
    if (shot.lugar?.nombre) {
      const fixed = await fix(shot.lugar.nombre, shot.lugar);
      if (fixed) {
        if (fixed.corrected) corrected += 1;
        shot.lugar = { ...shot.lugar, lat: fixed.lat, lon: fixed.lon, ...(fixed.km ? { km: fixed.km } : {}) };
      }
    }
    for (const key of ["grafico", "rotulo"] as const) {
      const g = shot[key];
      if (!g || !MAP_OVERLAYS.has(g.type)) continue;
      const fixed = await fix(g.text, g.geo);
      if (!fixed) continue;
      if (fixed.corrected) corrected += 1;
      g.geo = { lat: fixed.lat, lon: fixed.lon, ...(fixed.km ? { km: fixed.km } : {}) };
    }
  }
  return corrected;
}

// Graficos, rotulos, mapa y tarjeta de capitulo del plano, validados en modo
// estricto. El que no pasa se descarta solo (nunca tira el plano).
async function validatedOverlays(
  shot: PlannedShot,
  sceneId: string,
  sceneText: string,
  windowText: string,
  fullText: string,
  chapterTitle: string | undefined,
  toolCtx: { userId: string; jobId: string },
  startSeconds: number,
  basemap?: "satellite" | "dark"
): Promise<OverlaySpec[]> {
  const wanted: OverlaySpec[] = [];
  // Tarjeta de capitulo: nunca en el gancho (primeros 20 s) y, si va, es lo
  // unico del plano (en la prueba se pisaba con hitos y numeros).
  const chapterCard = chapterTitle && startSeconds >= CHAPTER_MIN_START ? chapterTitle : undefined;
  if (chapterCard) {
    wanted.push({ type: "title_card", text: chapterCard, source: "script" });
  } else {
    if (shot.grafico) wanted.push(toSpec(shot.grafico, basemap));
    if (shot.clase === "mapa" && shot.lugar && !shot.grafico) {
      wanted.push({
        type: "map_marker",
        text: shot.lugar.nombre,
        source: "script",
        geo: { lat: shot.lugar.lat, lon: shot.lugar.lon, ...(shot.lugar.km ? { km: shot.lugar.km } : {}) },
        ...(basemap ? { basemap } : {}),
      });
    }
    if (shot.rotulo) wanted.push(toSpec(shot.rotulo, basemap));
  }
  const valid: OverlaySpec[] = [];
  // Datos reales (Banco Mundial): no pasan por el modo estricto (la cifra no
  // sale del guion, sale de la fuente, que va en pantalla). Reemplazan al grafico.
  const dataSpec = chapterCard ? undefined : dataSpecs.get(shot);
  if (dataSpec) {
    valid.push({ ...dataSpec, anchor: 0 });
    const i = wanted.findIndex((w) => w.type !== "title_card" && shot.grafico && w.type === shot.grafico.type);
    if (i >= 0) wanted.splice(i, 1);
  }
  for (const planned of wanted) {
    try {
      const { overlay } = await runTool<GenerateOverlayInput, GenerateOverlayOutput>(
        "generate_overlay",
        { scene_id: sceneId, script_text: windowText, full_text: fullText, overlay: planned },
        toolCtx
      );
      // Nunca dos graficos que digan lo mismo en el plano ("14 de abril" dos veces).
      const norm = (s: string) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9 ]/g, "").trim();
      const mine = norm(overlay.text);
      if (valid.some((v) => { const other = norm(v.text); return other.includes(mine) || mine.includes(other); })) {
        console.warn(`[documental] ${planned.type} descartado: repite el texto de otro grafico del plano ("${overlay.text}")`);
        continue;
      }
      const at = sceneText.toLowerCase().indexOf(overlay.text.toLowerCase());
      // Plano de mapa: el mapa tapa el plano entero (la base es textura).
      const full = shot.clase === "mapa" && MAP_OVERLAYS.has(overlay.type);
      valid.push({ ...overlay, anchor: at >= 0 && sceneText.length > 0 ? at / sceneText.length : 0, ...(full ? { full: true } : {}) });
    } catch (err) {
      console.warn(`[documental] ${planned.type} descartado: ${(err as Error).message}`);
    }
  }
  return valid;
}

async function writeShotScenes(ctx: DocumentalContext, phrases: Phrase[], plan: MontajePlan): Promise<ShotRow[]> {
  const { error: deleteError } = await supabase.from("scenes").delete().eq("script_id", ctx.scriptId);
  if (deleteError) throw new Error(deleteError.message);
  const rows = plan.shots.map((shot, i) => {
    const start = phrases[shot.from]!.start;
    const end = plan.shots[i + 1] ? phrases[plan.shots[i + 1]!.from]!.start : phrases[shot.to]!.end;
    const text = phraseText(phrases, shot);
    return {
      script_id: ctx.scriptId,
      order: i + 1,
      content: {
        text,
        timeStart: formatTime(start),
        timeEnd: formatTime(end),
        startSeconds: start,
        endSeconds: end,
        duration: `${Math.round(end - start)}s`,
        // La imagen entra antes que su palabra (MaV): build_timeline lo aplica.
        ...(i > 0 && leadOf(shot) > 0 ? { leadSeconds: leadOf(shot) } : {}),
        ...(shot.escena !== undefined ? { escena: shot.escena } : {}),
        shot: {
          clase: shot.clase,
          sujeto: shot.sujeto,
          query: shot.query,
          ...(shot.entidad ? { entidad: shot.entidad } : {}),
          ...(shot.obligatorio?.length ? { obligatorio: shot.obligatorio } : {}),
          ...(shot.anio ? { anio: shot.anio } : {}),
          ...(shot.lugar ? { lugar: shot.lugar } : {}),
          ...(shot.capitulo ? { capitulo: shot.capitulo } : {}),
          ...(shot.parte !== undefined ? { parte: shot.parte } : {}),
          ...(shot.respaldo?.length ? { respaldo: shot.respaldo } : {}),
          ...(shot.queryLocal ? { queryLocal: shot.queryLocal } : {}),
          ...(shot.escena !== undefined ? { escena: shot.escena } : {}),
          ...(shot.temaBloque ? { temaBloque: shot.temaBloque } : {}),
          ...(shot.articulo ? { articulo: shot.articulo } : {}),
        },
      },
    };
  });
  const { data, error } = await supabase.from("scenes").insert(rows).select("id, order");
  if (error) throw new Error(error.message);
  const ids = new Map((data ?? []).map((r) => [r.order as number, r.id as string]));
  return rows.map((row, i) => ({
    id: ids.get(row.order)!,
    order: row.order,
    text: row.content.text,
    shot: plan.shots[i]!,
    start: row.content.startSeconds,
    end: row.content.endSeconds,
  }));
}

// Base de textura: el mapa que tapa la toma, o la niebla de una escena que no
// consiguio imagen ni ilustracion (contada como falla).
async function persistTextura(ctx: DocumentalContext, row: ShotRow, url: string, qa: { reason: string; source: string }): Promise<void> {
  await supabase.from("assets").delete().eq("scene_id", row.id).in("type", ["VIDEO", "IMAGE"]);
  const { error } = await supabase.from("assets").insert({
    video_project_id: ctx.projectId,
    scene_id: row.id,
    type: "IMAGE",
    storage_key: url,
    metadata: {
      kind: "documental",
      provider: "textura",
      external_id: `textura-${row.order}`,
      url: "",
      license: "Propia",
      keyword: qa.source,
      shot_class: row.shot.clase,
      ...(row.shot.escena !== undefined ? { escena: row.shot.escena } : {}),
      sequence: 0,
      duration_seconds: row.end - row.start,
      qa: { code: "seguro", reason: qa.reason, source: qa.source, rejected: [] },
    },
  });
  if (error) throw new Error(error.message);
}

// Donde pasa la historia, UNA llamada corta por video (Haiku): el juez la
// usa para rechazar material de otro pais o region. null si la historia no
// tiene un lugar (un tema global) o si falla: el juez sigue como antes.
export const STORY_PLACE_MODEL = "claude-haiku-5-5";
// Haiku primero; si contesta cortado o falla, el modelo del juez. Con 200
// tokens la respuesta salia cortada ("Unexpected end of JSON input") y el
// video quedaba sin lugar: sin control de pais y sin mapa de reserva.
async function storyPlace(judge: Judge, ctx: DocumentalContext): Promise<string | undefined> {
  const prompt = `Titulo: ${ctx.videoTopic ?? "(sin titulo)"}\nGuion: ${ctx.scriptText.slice(0, 3000)}\n\n¿En que lugar del mundo pasa esta historia? Responde la region y el pais, de lo mas chico a lo mas grande ("Baja California, Mexico"; "Cataratas del Iguazu, Misiones, Argentina y Parana, Brasil"). Si pasa en varios paises, nombralos. Si no tiene un lugar (un tema global o abstracto), responde "". Responde SOLO JSON: {"lugar": "..."}`;
  for (const model of [STORY_PLACE_MODEL, judge.model]) {
    try {
      const message = await judge.client.messages.create({ model, max_tokens: 2000, messages: [{ role: "user", content: prompt }] });
      judge.usage.place_input = (judge.usage.place_input ?? 0) + message.usage.input_tokens;
      judge.usage.place_output = (judge.usage.place_output ?? 0) + message.usage.output_tokens;
      const text = message.content.map((b) => (b.type === "text" ? b.text : "")).join("");
      const a = text.indexOf("{");
      const b = text.lastIndexOf("}");
      if (a < 0 || b <= a) throw new Error(`sin JSON (${message.stop_reason})`);
      const parsed = JSON.parse(text.slice(a, b + 1)) as { lugar?: unknown };
      const lugar = typeof parsed.lugar === "string" ? parsed.lugar.trim().slice(0, 160) : "";
      return lugar || undefined;
    } catch (err) {
      console.warn(`[documental] lugar de la historia fallo con ${model}: ${(err as Error).message}`);
    }
  }
  return undefined;
}

export type Judge = { client: Anthropic; model: string; qaModel?: string; workDir: string; usage: Record<string, number> };

// Precio por millon de tokens (entrada, salida), USD. Para estimar el costo
// de cada video y verlo en documental_plan.usage.costo_usd.
const PRICE_PER_M: Record<string, [number, number]> = {
  "claude-haiku-5-5": [0.1, 0.5],
  "claude-sonnet-5-5": [2, 10],
  "claude-sonnet-5": [2, 10],
  "claude-opus-5-5": [4, 20],
  "claude-opus-5": [5, 25],
};
function priced(model: string, input = 0, output = 0): number {
  const [i, o] = PRICE_PER_M[model] ?? [2, 10];
  return (input * i + output * o) / 1_000_000;
}
export function estimateCostUsd(
  judge: Record<string, number>,
  montaje: Record<string, { input?: number; output?: number }> | undefined,
  judgeModel: string,
  qaModel: string
): { total: number; partes: Record<string, number> } {
  const partes: Record<string, number> = {
    juez: priced(judgeModel, judge.input, judge.output),
    biblioteca: priced(judgeModel, judge.biblioteca_input, judge.biblioteca_output),
    qa: priced(qaModel, judge.qa_input, judge.qa_output),
    lugar: priced("claude-haiku-5-5", judge.place_input, judge.place_output),
    montaje: Object.entries(montaje ?? {}).reduce((s, [m, u]) => s + priced(m, u?.input, u?.output), 0),
  };
  for (const k of Object.keys(partes)) partes[k] = Math.round(partes[k]! * 1000) / 1000;
  return { total: Object.values(partes).reduce((a, b) => a + b, 0), partes };
}

// Visual (url + tipo) de cada plano, desde assets.
type ShotVisual = { url: string; type: "VIDEO" | "IMAGE"; provider: string; via: string; title?: string; duration?: number };

async function shotVisuals(ctx: DocumentalContext): Promise<Map<string, ShotVisual>> {
  const { data } = await supabase
    .from("assets")
    .select("scene_id, type, storage_key, metadata")
    .eq("video_project_id", ctx.projectId)
    .in("type", ["VIDEO", "IMAGE"])
    .contains("metadata", { kind: "documental" });
  const map = new Map<string, ShotVisual>();
  for (const r of data ?? []) {
    const m = r.metadata as { provider?: string; qa?: { source?: string }; title?: string; duration_seconds?: number; source_duration_seconds?: number };
    map.set(r.scene_id as string, {
      url: r.storage_key as string,
      type: r.type as "VIDEO" | "IMAGE",
      provider: m.provider ?? "",
      via: m.qa?.source ?? m.provider ?? "",
      ...(m.title ? { title: m.title } : {}),
      ...((m.source_duration_seconds ?? m.duration_seconds) ? { duration: (m.source_duration_seconds ?? m.duration_seconds)! } : {}),
    });
  }
  return map;
}

async function frameFor(url: string, type: "VIDEO" | "IMAGE", workDir: string, frames: Map<string, string | null>): Promise<string | null> {
  if (frames.has(url)) return frames.get(url)!;
  const out = path.join(workDir, `qa-${frames.size}.jpg`);
  const frame = await grabFrame(url, type, out).catch(() => null);
  frames.set(url, frame);
  return frame;
}

// Hoja de contactos de todo el documental (MaV, hojaDeContacto).
async function buildContactSheet(
  ctx: DocumentalContext,
  byOrder: ShotRow[],
  workDir: string,
  frames: Map<string, string | null>
): Promise<string | null> {
  const visuals = await shotVisuals(ctx);
  const tiles: SheetTile[] = [];
  await mapWithConcurrency(byOrder, 6, async (row) => {
    const v = visuals.get(row.id);
    if (v) await frameFor(v.url, v.type, workDir, frames);
  });
  for (const row of byOrder) {
    const v = visuals.get(row.id);
    const frame = v ? frames.get(v.url) ?? null : null;
    tiles.push({
      frame,
      label: `${row.order} E${row.shot.escena ?? "?"} ${v?.via ?? "sin visual"}`,
      flagged: !v || v.provider === "textura" || !frame,
    });
  }
  return contactSheet(tiles, workDir, ctx.projectId);
}

// La tarjeta de capitulo no va en el gancho.
const CHAPTER_MIN_START = 20;
// Textura del estilo para el rotulo (como MaV: papel, hormigon o niebla;
// nunca negro). Se genera con ffmpeg y se sube una vez por video.
function textureKind(style: DocumentalStyle): "papel" | "hormigon" | "niebla" {
  if (style.look.layer === "paper") return "papel";
  if (style.id === "expediente" || style.id === "noticiero") return "hormigon";
  return "niebla";
}

async function textureUrl(style: DocumentalStyle, ctx: DocumentalContext, workDir: string): Promise<string> {
  const kind = textureKind(style);
  const graph = {
    papel: "color=c=0xd8cbad:s=1920x1080,noise=alls=22:allf=u,gblur=sigma=1.4,vignette=PI/5",
    hormigon: "color=c=0x6a6a66:s=1920x1080,noise=alls=34:allf=u,gblur=sigma=0.9,vignette=PI/5",
    // Ruido de baja resolucion agrandado = manchas suaves (un blur fuerte
    // sobre ruido fino promedia todo y queda casi negro).
    niebla:
      "color=c=0x3a4049:s=64x36,noise=alls=70:allf=u,hue=s=0,scale=1920:1080:flags=bicubic,gblur=sigma=18,colorbalance=bs=0.06:bm=0.04,noise=alls=5:allf=u,hue=s=0.3,vignette=PI/4",
  }[kind];
  const out = path.join(workDir, `textura-${kind}.jpg`);
  await runFfmpeg(["-y", "-f", "lavfi", "-i", graph, "-frames:v", "1", "-q:v", "3", out]);
  return uploadPublicFile({ bucket: "scene-uploads", r2Prefix: "skaler-media", path: `${ctx.projectId}/textura-${kind}-${Date.now()}.jpg`, contentType: "image/jpeg", body: out });
}

function runFfmpeg(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!ffmpegPath) return reject(new Error("ffmpeg-static no resolvio el binario"));
    const proc = spawn(ffmpegPath, args, { windowsHide: true });
    let stderr = "";
    proc.stderr.on("data", (c) => (stderr += c.toString()));
    proc.on("error", reject);
    proc.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg ${code}: ${stderr.slice(-300)}`))));
  });
}

// RELLENO SEGUIDO (pedido del cliente, 21/11/2026): dos planos seguidos de
// relleno (mapa del plan, mapa satelital o rotulo sobre la niebla) se notan
// mucho. Devuelve cada racha de 2 o mas para avisar y corregir a mano.
export function fillerRuns(rows: { order: number; clase: string; provider?: string | undefined }[]): { planos: number[]; tipos: string[] }[] {
  const tipo = (r: { clase: string; provider?: string | undefined }) => (r.clase === "mapa" || r.provider === "mapa" ? "mapa" : r.provider === "textura" || r.provider === "rotulo" ? "rotulo" : null);
  const runs: { planos: number[]; tipos: string[] }[] = [];
  let current: { order: number; t: string }[] = [];
  const close = () => {
    if (current.length >= 2) runs.push({ planos: current.map((c) => c.order), tipos: current.map((c) => c.t) });
    current = [];
  };
  for (const r of [...rows].sort((a, b) => a.order - b.order)) {
    const t = tipo(r);
    if (t) current.push({ order: r.order, t });
    else close();
  }
  close();
  return runs;
}

// FOTO SOBRE PAPEL (GoMotion, su recurso mas usado: ~15 en 23 min). Una foto
// fija de archivo (Commons, Wikidata, Openverse, archivo) se muestra enmarcada
// sobre papel antiguo con su leyenda, en vez de la foto sola: suma una
// animacion sin depender del montajista. Como mucho una cada
// PHOTO_FRAME_GAP s, nunca dos seguidas y solo en planos sin otro grafico.
// Solo si la foto cubre UNA toma: en una escena de una sola imagen el marco
// cortaria el movimiento continuo. El arbol de fotos esta apagado.
const PHOTO_FRAME_GAP = envInt("DOCUMENTAL_PHOTO_FRAME_GAP", 40);
const PHOTO_FRAME_SOURCES = new Set(["commons", "wikidata", "wikipedia", "openverse", "archive_org", "archive"]);
const PHOTO_FRAME_MIN_SECONDS = 3;

async function framePhotos(ctx: DocumentalContext, rows: ShotRow[], soloUna: Set<string>): Promise<number> {
  if (process.env.DOCUMENTAL_FOTO_PAPEL === "off" || rows.length === 0) return 0;
  const visuals = await shotVisuals(ctx);
  const { data } = await supabase.from("scenes").select("id, content").in("id", rows.map((r) => r.id));
  const contentOf = new Map((data ?? []).map((s) => [s.id as string, (s.content as Record<string, unknown>) ?? {}]));
  let lastAt = -Infinity;
  let prevFramed = false;
  let marcos = 0;
  for (const row of [...rows].sort((a, b) => a.order - b.order)) {
    const content = contentOf.get(row.id) ?? {};
    const overlays = Array.isArray(content.overlays) ? (content.overlays as OverlaySpec[]) : [];

    const visual = visuals.get(row.id);
    const eligible =
      !!visual &&
      visual.type === "IMAGE" &&
      PHOTO_FRAME_SOURCES.has(visual.provider) &&
      overlays.length === 0 &&
      soloUna.has(row.id) &&
      row.shot.clase !== "mapa" &&
      row.end - row.start >= PHOTO_FRAME_MIN_SECONDS &&
      !prevFramed &&
      row.start - lastAt >= PHOTO_FRAME_GAP;
    if (!eligible) {
      prevFramed = false;
      continue;
    }
    // Leyenda: el nombre de lo que muestra (entidad o lugar), corto y sin cifras.
    // Sin entidad ni lugar, el sujeto del plano si es corto (PILOTO 8: las 3
    // fotos salian sin leyenda).
    const shortName = (n: string | undefined) => {
      const t = (n ?? "").trim();
      return t && t.split(/\s+/).length <= 5 && !/\d/.test(t) ? t : "";
    };
    const caption = shortName(row.shot.entidad) || shortName(row.shot.lugar?.nombre) || shortName(row.shot.sujeto);
    const spec: OverlaySpec = { type: "photo_frame", text: caption, source: "script", image: visual.url, anchor: 0, full: true };
    await supabase.from("scenes").update({ content: { ...content, overlays: [spec], overlay: spec } }).eq("id", row.id);
    marcos += 1;
    lastAt = row.start;
    prevFramed = true;
  }
  return marcos;
}

// ESTILO MAPA INTERACTIVO (como el directorMapa de MaV): el video entero es un
// mapa explicativo, un plano map_cartoon por frase, sin montajista ni juez.
// La base de cada escena es la textura del estilo (el mapa la tapa entera).
// Devuelve false si no se pudo (sin provider o sin escenas): sigue el normal.
async function runMapaDocumental(ctx: DocumentalContext, phrases: Phrase[], style: DocumentalStyle): Promise<boolean> {
  const provider = await getActiveProvider("anthropic");
  if (!provider?.api_key || !style.mapaCartoon) return false;
  await reportJobProgress(ctx.jobId, 25, "El director de mapas está armando el mapa animado...", { force: true });
  const result = await directMapa({
    client: new Anthropic({ apiKey: provider.api_key }),
    model: (provider.configuration?.mapa_model as string | undefined) ?? MAPA_MODEL,
    phrases,
    scriptText: ctx.scriptText,
    language: ctx.channelLanguage ?? "",
    min: style.mapaCartoon.planoMin,
    max: style.mapaCartoon.planoMax,
  });
  if (!result) return false;
  // Etiquetas de lugares con su coordenada real: el modelo las ubica de
  // memoria y de cerca un error de 20 km deja "TULUM" en el mar. Solo si el
  // resultado cae cerca (<= 300 km) de donde la puso el modelo; mares y
  // golfos se dejan como estan (su "centro" es lo que el modelo eligio).
  await reportJobProgress(ctx.jobId, 75, "Ubicando los nombres de los lugares en el mapa...", { force: true });
  let labelsFixed = 0;
  for (const escena of result.escenas) {
    for (const l of (escena.etiquetas as { texto?: string; lat?: number; lon?: number }[] | undefined) ?? []) {
      if (!l?.texto || typeof l.lat !== "number" || typeof l.lon !== "number") continue;
      if (/\b(mar|golfo|oc[eé]ano|caribe|sea|gulf|ocean|bah[ií]a|estrecho|canal)\b/i.test(l.texto)) continue;
      const fixed = await correctPlace(l.texto, { lat: l.lat, lon: l.lon }).catch(() => null);
      if (fixed?.corrected && haversineKm({ lat: l.lat, lon: l.lon }, fixed) <= 300) {
        l.lat = fixed.lat;
        l.lon = fixed.lon;
        labelsFixed += 1;
      }
    }
  }
  if (labelsFixed) console.log(`[documental] ${ctx.projectId}: ${labelsFixed} etiquetas del mapa ubicadas en su lugar real`);
  await reportJobProgress(ctx.jobId, 80, `Mapa listo: ${result.shots.length} planos (${result.buenas} escenas de Claude). Guardando...`, { force: true });

  const { error: deleteError } = await supabase.from("scenes").delete().eq("script_id", ctx.scriptId);
  if (deleteError) throw new Error(deleteError.message);
  const rows = result.shots.map((s, i) => {
    const spec = { type: "map_cartoon", text: s.line, source: "script", escena: result.escenas[i], anchor: 0 };
    return {
      script_id: ctx.scriptId,
      order: i + 1,
      content: {
        text: s.line,
        timeStart: formatTime(s.start),
        timeEnd: formatTime(s.end),
        startSeconds: s.start,
        endSeconds: s.end,
        duration: `${Math.round(s.end - s.start)}s`,
        shot: { clase: "mapa", sujeto: "mapa explicativo", query: "" },
        overlays: [spec],
        overlay: spec,
      },
    };
  });
  const { data, error } = await supabase.from("scenes").insert(rows).select("id, order");
  if (error) throw new Error(error.message);
  const ids = new Map((data ?? []).map((r) => [r.order as number, r.id as string]));

  // Base: la textura del estilo, una sola subida para todas las escenas.
  const workDir = await makeWorkDir("skaler-mapa-");
  const outcomes: { sceneId: string; order: number; source: string; qa: string; provider: string; rejected: number }[] = [];
  try {
    const base = await textureUrl(style, ctx, workDir);
    await mapWithConcurrency(result.shots, 6, async (s, i) => {
      const id = ids.get(i + 1)!;
      const row: ShotRow = { id, order: i + 1, text: s.line, shot: { from: s.from, to: s.to, clase: "mapa", sujeto: "mapa explicativo", query: "" }, start: s.start, end: s.end };
      await persistTextura(ctx, row, base, { reason: "fondo del mapa explicativo", source: "mapa" });
      outcomes.push({ sceneId: id, order: i + 1, source: "mapa", qa: "ok", provider: "mapa", rejected: 0 });
    });
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }

  const summary = {
    style: style.id,
    source: "directorMapa",
    chapters: [],
    issues: result.buenas < result.shots.length ? [`${result.shots.length - result.buenas} plano(s) repiten la escena anterior`] : [],
    usage: { mapa: result.usage },
    shots: outcomes.sort((a, b) => a.order - b.order),
    qa: { hoja: null },
    created_at: new Date().toISOString(),
  };
  const { error: saveError } = await supabase.from("video_projects").update({ documental_plan: summary, video_style: style.id }).eq("id", ctx.projectId);
  if (saveError) console.warn(`[documental] no se pudo guardar el plan del mapa: ${saveError.message}`);
  console.log(`[documental] ${ctx.projectId}: mapa explicativo, ${result.shots.length} planos, ${result.buenas} escenas de Claude`);
  return true;
}

// Un documental NUNCA sigue sin graficos (25/11/2026: dos corridas salieron
// sin una sola animacion porque motion/node_modules no estaba instalado y el
// montajista no tuvo ningun tipo para elegir). La API que no hace videos
// puede seguir sin motion: esto solo corre al armar un documental.
export function assertMotionReady(): string[] {
  const catalog = motionCatalog();
  if (!catalog) {
    const dir = process.env.MOTION_DIR ?? path.resolve(process.cwd(), "motion");
    throw new Error(`Graficos animados no disponibles: falta ${path.join(dir, "catalog.json")} o ${path.join(dir, "node_modules")} (correr npm install en motion/). El documental no se arma sin animaciones.`);
  }
  const types = plannableTypes();
  if (types.length === 0) throw new Error("Graficos animados no disponibles: plannableTypes() esta vacio (el catalogo de motion no tiene ningun tipo planificable). El documental no se arma sin animaciones.");
  return types;
}

export async function runDocumentalMontaje(ctx: DocumentalContext): Promise<void> {
  const motionTypes = assertMotionReady();
  console.log(`[documental] ${ctx.projectId}: graficos disponibles (${motionTypes.length}): ${motionTypes.join(", ")}`);
  const style = getDocumentalStyle(ctx.styleId);
  const toolCtx = { userId: ctx.userId, jobId: ctx.jobId };
  const phrases = buildPhrases([ctx.scriptText], ctx.words);
  if (phrases.length === 0) throw new Error("El guion no tiene frases para armar el documental");

  // Mapa interactivo: el video entero es un mapa explicativo.
  if (style.mapaCartoon) {
    const done = await runMapaDocumental(ctx, phrases, style).catch((err) => {
      console.warn(`[documental] el director de mapas fallo, sigue el documental normal: ${(err as Error).message}`);
      return false;
    });
    if (done) return;
  }

  // 1. Montajista: escenas (una idea cada una), tomas y graficos.
  await reportJobProgress(ctx.jobId, 25, `El montajista está dividiendo el guion en escenas (${style.name})...`, { force: true });
  const plan = await directMontaje({ phrases, style, ...(ctx.videoTopic ? { videoTopic: ctx.videoTopic } : {}) });
  console.log(`[documental] ${ctx.projectId}: ${plan.escenas.length} escenas y ${plan.shots.length} tomas (${plan.source}), ${plan.issues.length} avisos del verificador`);
  for (const i of plan.issues) console.log(`[montajista] ${i}`);
  const conGrafico = plan.shots.filter((x) => x.grafico || x.rotulo).length;
  console.log(`[documental] ${ctx.projectId}: graficos en el plan: ${conGrafico}`);
  // Nunca se sigue sin graficos en el plan (con el plan de reserva, tampoco).
  if (conGrafico === 0) throw new Error("El montajista no puso ningun grafico en el plan: no se sigue (antes de buscar material)");

  // 2. Planos -> escenas, con sus graficos validados.
  // Coordenadas reales antes de guardar (lugar y mapas).
  const placesFixed = await correctPlaces(plan.shots).catch((err) => {
    console.warn(`[documental] geocodificador fallo: ${(err as Error).message}`);
    return 0;
  });
  if (placesFixed) console.log(`[documental] ${ctx.projectId}: ${placesFixed} coordenadas corregidas`);
  // Datos reales del Banco Mundial para los planos que los piden.
  const data = await attachData(plan.shots);
  if (data.con || data.sin) console.log(`[documental] ${ctx.projectId}: graficos con datos ${data.con}, sin datos ${data.sin}`);
  // Los planos estan anclados a palabras: las escenas se arman sobre plan.units.
  const rows = await writeShotScenes(ctx, plan.units, plan);
  // Tarjetas de capitulo como MaV (directorV2.ponerCapitulos): solo en
  // videos de 3+ min, en capitulos de 60+ s y con 90 s entre tarjetas.
  // El capitulo sigue existiendo (musica, capitulos de YouTube); solo se
  // saltea su tarjeta en pantalla.
  const chapterTitle = new Map<number, string>();
  const videoEnd = rows.length ? Math.max(...rows.map((r) => r.end)) : 0;
  let lastCard = -Infinity;
  plan.chapters.forEach((c, i) => {
    const startRow = rows.find((r) => r.shot.capitulo === i + 1);
    if (!startRow) return;
    const nextStart = rows.find((r) => r.shot.capitulo === i + 2)?.start ?? videoEnd;
    if (videoEnd < 180 || nextStart - startRow.start < 60 || startRow.start - lastCard < 90) return;
    chapterTitle.set(i + 1, c.titulo);
    lastCard = startRow.start;
  });
  // Los planos duran 2,5-9 s y una frase suele quedar repartida en dos o
  // tres: el texto del grafico se valida contra el plano y sus vecinos (sigue
  // siendo literal del guion, solo tolera que este corrido un plano).
  const byOrder = [...rows].sort((a, b) => a.order - b.order);
  const windowText = new Map(
    byOrder.map((r, i) => [r.id, [byOrder[i - 1]?.text, r.text, byOrder[i + 1]?.text].filter(Boolean).join(" ")])
  );
  await mapWithConcurrency(rows, 6, async (row) => {
    const overlays = await validatedOverlays(row.shot, row.id, row.text, windowText.get(row.id) ?? row.text, ctx.scriptText, row.shot.capitulo ? chapterTitle.get(row.shot.capitulo) : undefined, toolCtx, row.start, style.graphics.mapBase);
    const { data: current } = await supabase.from("scenes").select("content").eq("id", row.id).single();
    const { error } = await supabase
      .from("scenes")
      .update({ content: { ...((current?.content as Record<string, unknown>) ?? {}), overlays, overlay: overlays[0] ?? null } })
      .eq("id", row.id);
    if (error) throw new Error(error.message);
  });

  // 3-4. Material por ESCENA.
  const provider = await getActiveProvider("anthropic");
  const workDir = await makeWorkDir("skaler-juez-");
  const judgeUsage: Record<string, number> = {};
  const judge: Judge | null =
    provider?.api_key && process.env.DOCUMENTAL_JUDGE !== "off"
      ? {
          client: new Anthropic({ apiKey: provider.api_key }),
          model: (provider.configuration?.juez_model as string | undefined) ?? JUDGE_MODEL,
          qaModel: (provider.configuration?.qa_model as string | undefined) ?? QA_MODEL,
          workDir,
          usage: judgeUsage,
        }
      : null;
  if (!judge) throw new Error("El documental necesita el juez visual (provider anthropic): nada se acepta sin juzgar");
  const descartes = new Descartes();
  const frames = new Map<string, string | null>();
  const tiempos: Record<string, number> = {};
  const medir = async <T>(nombre: string, f: () => Promise<T>): Promise<T> => {
    const t0 = Date.now();
    try {
      return await f();
    } finally {
      tiempos[nombre] = Math.round((Date.now() - t0) / 1000);
      console.log(`[documental] ${ctx.projectId}: ${nombre} en ${tiempos[nombre]} s`);
    }
  };
  // Tomas de mapa CON su mapa encima: van sobre textura, no buscan imagen.
  const { data: guardadas } = await supabase.from("scenes").select("id, content").eq("script_id", ctx.scriptId);
  const conMapa = new Set(
    (guardadas ?? []).flatMap((x) => {
      const o = (x.content as { overlays?: { type?: string; full?: boolean }[] } | null)?.overlays;
      return Array.isArray(o) && o.some((y) => /^map_/.test(y.type ?? "") && y.full) ? [x.id as string] : [];
    })
  );
  const estados: EscenaEstado[] = plan.escenas.map((e) => {
    const todas = byOrder.filter((x) => x.shot.escena === e.numero);
    return nuevoEstado(e, todas, todas.filter((x) => !conMapa.has(x.id)));
  });
  let estilo: EstiloSerie | null = null;
  let qaDecisiones: Awaited<ReturnType<typeof qaDeEscenas>> = { decisiones: [], rechazados: 0 };
  let hoja: string | null = null;
  let res: Resolucion | null = null;
  const saldoAntes = await saldoSnapgen();
  let marcos = 0;
  try {
    // Donde pasa la historia (una llamada corta): el juez rechaza otro pais.
    if (!ctx.storyPlace) {
      const place = await storyPlace(judge, ctx);
      if (place) ctx.storyPlace = place;
      console.log(`[documental] ${ctx.projectId}: la historia pasa en ${place ?? "(sin lugar)"}`);
    }
    // Estilo de las ilustraciones: UNA vez, antes de generar ninguna.
    estilo = await definirEstilo(judge.client, judge.qaModel ?? judge.model, { topic: ctx.videoTopic ?? "", place: ctx.storyPlace ?? "", script: ctx.scriptText }, judgeUsage);
    console.log(`[ilustracion] estilo de la serie: tecnica = ${estilo.tecnica} | paleta = ${estilo.paleta} | luz = ${estilo.luz}`);
    const ytQueries = estados.filter((e) => e.tomas.length).flatMap((e) => [e.plan.tituloVisual, e.plan.queryLocal ?? ""]);
    if (youtubeEnabled()) prewarmYouTubeSearches(ytQueries);
    // BIBLIOTECA DEL VIDEO: los videos de esas busquedas, escaneados por
    // pedazos y descritos UNA vez.
    if (youtubeEnabled() && process.env.DOCUMENTAL_BIBLIOTECA !== "off") {
      await reportJobProgress(ctx.jobId, 30, "Armando la biblioteca del video (metraje de YouTube)...", { force: true });
      ctx.library = await medir("biblioteca", () =>
        buildLibrary({
          client: judge.client,
          model: judge.model,
          usage: judge.usage,
          workDir: judge.workDir,
          queries: ytQueries,
          topic: ctx.videoTopic ?? "",
          place: ctx.storyPlace ?? "",
          shots: estados.length,
          onFiccion: (id) => descartes.rechazarVideo(id, "biblioteca: IA o ficcion"),
        }).catch((err) => {
          console.warn(`[biblioteca] fallo: ${(err as Error).message.slice(0, 200)}`);
          return [];
        })
      );
      console.log(`[documental] ${ctx.projectId}: biblioteca de ${ctx.library.length} videos y ${ctx.library.reduce((n, v) => n + v.frames.filter((f) => f.ok).length, 0)} cuadros aptos`);
    }
    const lang = /ingl|english|^en\b/i.test(ctx.channelLanguage ?? "") ? "en" : "es";
    res = {
      ctx,
      judge,
      descartes,
      huellas: new HuellaRegistry(),
      usados: new Set(),
      videoEscenas: new Map(),
      contextos: contextosDeEscenas(estados, ctx.videoTopic, ctx.storyPlace),
      estilo,
      idioma: lang,
      limite: 0,
      ilustraciones: { generadas: 0, aprobadas: 0 },
      // El detalle de cada escena se guarda apenas se resuelve (antes solo al
      // final: con la corrida a mitad no habia como ver por que fallaba).
      guardarParcial: (() => {
        let cola = Promise.resolve();
        return () => {
          cola = cola.then(async () => {
            const { error } = await supabase
              .from("video_projects")
              .update({ documental_plan: { parcial: true, actualizado: new Date().toISOString(), estilo_ilustraciones: estilo, escenas: estados.map((x) => x.audit) } })
              .eq("id", ctx.projectId);
            if (error) throw new Error(error.message);
          });
          return cola;
        };
      })(),
    };
    const r = res;
    await medir("busqueda", () =>
      resolverTodas(r, estados, byOrder, async (done) => {
        await reportJobProgress(ctx.jobId, 30 + Math.round((done / estados.length) * 55), `Buscando material y eligiendo con el juez (escena ${done}/${estados.length})...`, { force: done === estados.length });
      })
    );
    // QA final con vision: un rechazo invalida todos los usos del material.
    if (process.env.DOCUMENTAL_QA_FINAL !== "off") {
      await reportJobProgress(ctx.jobId, 86, "Revisando el video entero con el juez (QA final)...", { force: true });
      qaDecisiones = await medir("qa", () =>
        qaDeEscenas(r, estados, byOrder, mainSubjectsOf(ctx)).catch((err) => {
          console.warn(`[documental] QA final fallo (sigue sin QA): ${(err as Error).message}`);
          return { decisiones: [], rechazados: 0 };
        })
      );
    }
    // Mapas del plan y escenas sin nada: textura.
    const nieblas = estados.filter((e) => e.audit.resultado === "niebla" || e.audit.resultado === "pendiente");
    const mapas = byOrder.filter((x) => conMapa.has(x.id));
    if (mapas.length || nieblas.length) {
      const tex = await textureUrl(style, ctx, workDir);
      for (const row of mapas) await persistTextura(ctx, row, tex, { reason: "plano de mapa del plan: el mapa tapa la textura", source: "mapa_plan" });
      for (const e of nieblas) {
        e.audit.resultado = "niebla";
        for (const row of e.tomas) await persistTextura(ctx, row, tex, { reason: "sin imagen real, sin recorte, sin ilustracion y sin ninguna imagen aprobada en el video", source: "niebla" });
      }
    }
    // Fotos sobre papel: solo las que cubren una sola toma.
    const soloUna = new Set(estados.flatMap((e) => tomasDeUnaImagen(e, byOrder)));
    marcos = await framePhotos(ctx, byOrder, soloUna).catch((err) => {
      console.warn(`[documental] fotos sobre papel fallaron: ${(err as Error).message}`);
      return 0;
    });
    console.log(`[documental] ${ctx.projectId}: ${marcos} fotos sobre papel`);
    await reportJobProgress(ctx.jobId, 89, "Armando la hoja de contactos...", { force: true });
    hoja = await buildContactSheet(ctx, byOrder, workDir, frames).catch((err) => {
      console.warn(`[documental] no se pudo armar la hoja de contactos: ${(err as Error).message}`);
      return null;
    });
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }

  const visuals = await shotVisuals(ctx);
  const outcomes: ShotOutcome[] = byOrder.map((row) => {
    const e = estados.find((x) => x.plan.numero === row.shot.escena);
    const v = visuals.get(row.id);
    const ok = !!v && v.provider !== "textura";
    return { sceneId: row.id, order: row.order, escena: row.shot.escena ?? 0, source: conMapa.has(row.id) ? "mapa_plan" : ok ? v!.via : "none", qa: ok ? "ok" : "seguro", ...(v ? { provider: conMapa.has(row.id) ? "mapa" : v.provider } : {}), rejected: e?.audit.rechazos.length ?? 0 };
  });
  // Control de relleno seguido: 2 o mas tomas seguidas de mapa o niebla.
  const rellenoSeguido = fillerRuns(byOrder.map((r) => ({ order: r.order, clase: r.shot.clase, provider: outcomes.find((o) => o.sceneId === r.id)?.provider })));
  for (const run of rellenoSeguido) {
    const aviso = `relleno seguido: planos ${run.planos.join(", ")} (${run.tipos.join(" + ")}) -- corregir en la revision`;
    console.warn(`[documental] ${ctx.projectId}: AVISO ${aviso}`);
    plan.issues.push(aviso);
  }
  // Tope de ilustraciones: no frena, se informa.
  const conImagen = estados.filter((e) => e.tomas.length);
  const ilustradas = conImagen.filter((e) => e.audit.ilustracion).map((e) => e.plan.numero);
  const avisoIlu = avisoIlustraciones(ilustradas, conImagen.length);
  if (avisoIlu) {
    console.warn(`[documental] ${ctx.projectId}: AVISO ${avisoIlu}`);
    plan.issues.push(avisoIlu);
  }
  const creditos = await guardarCreditos(ctx, byOrder).catch((err) => {
    console.warn(`[documental] no se pudo guardar el archivo de creditos: ${(err as Error).message}`);
    return null;
  });
  const saldoDespues = await saldoSnapgen();
  const gastoIlu = saldoAntes !== null && saldoDespues !== null ? Math.round((saldoAntes - saldoDespues) * 10_000) / 10_000 : null;

  // 5. Plan guardado para la revision y la auditoria.
  const costo = estimateCostUsd(judgeUsage, plan.usage as Record<string, { input?: number; output?: number }> | undefined, judge.model, judge.qaModel ?? QA_MODEL);
  console.log(`[documental] ${ctx.projectId}: costo de modelos ~${costo.total.toFixed(2)} USD (${JSON.stringify(costo.partes)})`);
  console.log(`[documental] ${ctx.projectId}: ilustraciones generadas ${res?.ilustraciones.generadas ?? 0}, aprobadas ${res?.ilustraciones.aprobadas ?? 0}, en pantalla ${ilustradas.length}; SnapGen: ${gastoIlu === null ? "saldo no disponible" : `${gastoIlu} USD (saldo ${saldoAntes} -> ${saldoDespues})`}`);
  const cuenta = (x: EscenaEstado["audit"]["resultado"]) => estados.filter((e) => e.audit.resultado === x).length;
  const porFuente: Record<string, number> = {};
  for (const e of estados) for (const x of e.audit.elegidos) porFuente[x.fuente] = (porFuente[x.fuente] ?? 0) + 1;
  console.log(`[documental] ${ctx.projectId}: escenas -> reales ${cuenta("real")}, recorte ${cuenta("recorte")}, ilustracion ${cuenta("ilustracion")}, rotulo ${cuenta("rotulo")}, niebla ${cuenta("niebla")}, mapa ${cuenta("mapa")}; materiales por fuente ${JSON.stringify(porFuente)}`);
  const summary = {
    style: style.id,
    source: plan.source,
    chapters: plan.chapters,
    issues: plan.issues,
    usage: { montaje: plan.usage, juez: judgeUsage, costo_usd: costo, snapgen: { antes: saldoAntes, despues: saldoDespues, gasto_usd: gastoIlu, ...(res?.ilustraciones ?? {}) } },
    tiempos,
    bajadas: ctx.bajadas ?? null,
    estilo_ilustraciones: estilo,
    ilustraciones: { escenas: ilustradas, total_escenas: conImagen.length, aviso: avisoIlu },
    escenas: estados.map((e) => e.audit),
    materiales_por_fuente: porFuente,
    descartes: descartes.resumen(),
    creditos,
    shots: outcomes,
    qa: {
      hoja,
      revisados: new Set(qaDecisiones.decisiones.filter((d) => d.ronda === 0).map((d) => d.sceneId)).size,
      marcados: qaDecisiones.rechazados,
      decisiones: qaDecisiones.decisiones,
      relleno_seguido: rellenoSeguido,
      fotos_sobre_papel: marcos,
    },
    created_at: new Date().toISOString(),
  };
  const { error } = await supabase.from("video_projects").update({ documental_plan: summary, video_style: style.id }).eq("id", ctx.projectId);
  if (error) console.warn(`[documental] no se pudo guardar el plan (¿se corrio la migracion 20261112000000?): ${error.message}`);
}

// Archivo de creditos del video (los obligatorios primero), en R2.
async function guardarCreditos(ctx: DocumentalContext, rows: ShotRow[]): Promise<{ url: string; obras: number } | null> {
  const orden = new Map(rows.map((r) => [r.id, r.order]));
  const { data } = await supabase.from("assets").select("scene_id, metadata").eq("video_project_id", ctx.projectId).in("type", ["VIDEO", "IMAGE"]).contains("metadata", { kind: "documental" });
  const { data: escenas } = await supabase.from("scenes").select("content").eq("script_id", ctx.scriptId);
  const mapas = (escenas ?? []).some((s) => ((s.content as { overlays?: { type?: string }[] } | null)?.overlays ?? []).some((o) => /^map_/.test(o.type ?? "")));
  const obras: ObraCredito[] = (data ?? [])
    .sort((a, b) => (orden.get(a.scene_id as string) ?? 0) - (orden.get(b.scene_id as string) ?? 0))
    .flatMap((a) => {
      const m = a.metadata as Record<string, unknown>;
      const provider = String(m.provider ?? "");
      if (!provider || provider === "textura" || provider === "mapa") return [];
      const t = (k: string) => (typeof m[k] === "string" ? (m[k] as string) : null);
      return [{ provider, title: t("title"), author: t("author"), license: t("license"), license_url: t("license_url"), source: t("url"), external_id: t("external_id"), start_seconds: typeof m.start_seconds === "number" ? m.start_seconds : null }];
    });
  if (!obras.length && !mapas) return null;
  const url = await uploadPublicFile({
    bucket: "scene-uploads",
    r2Prefix: "skaler-media",
    path: `${ctx.projectId}/creditos-${Date.now()}.txt`,
    contentType: "text/plain; charset=utf-8",
    body: Buffer.from(archivoCreditos(ctx.videoTopic ?? "", obras, mapas), "utf-8"),
  });
  return { url, obras: obras.length };
}
