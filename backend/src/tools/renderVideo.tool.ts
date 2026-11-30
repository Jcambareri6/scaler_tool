import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { readFile, rm, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
// ffmpeg-static es CJS puro (`module.exports = <path>`) con un .d.ts en
// sintaxis "export default" que no interopera bien bajo module: nodenext
// -- mismo patron que pdf-parse en transcribeAudio.tool.ts, se importa con
// require via createRequire en vez de pelear con los tipos.
import { createRequire } from "module";
import { v2 as cloudinary } from "cloudinary";
import type { ToolDefinition } from "./tool.types.js";
import { ProviderNotConfiguredError } from "./tool.errors.js";
import { getActiveProvider } from "../lib/providers.js";
import { isMockMode } from "../lib/mock.js";
import { supabase } from "../lib/supabase.js";
import { withRetry } from "../lib/retry.js";
import { fetchWithTimeout } from "../lib/http.js";
import { mapWithConcurrency } from "../lib/concurrency.js";
import { uploadFileToR2 } from "../lib/r2.js";
import { resolveR2Target, uploadPublicFile } from "../lib/storage.js";
import { getOwnedProject } from "../lib/ownership.js";
import { makeWorkDir } from "../lib/workDir.js";
import { envInt } from "../lib/env.js";
import { reportJobProgress } from "../lib/jobProgress.js";
import { DOCUMENTAL_DENSITY, placeNavHeaders, placeOverlays, type OverlaySceneTiming } from "../lib/overlayTiming.js";
import {
  motionCatalog,
  motionOverlayGraph,
  numberLocale,
  renderAnimatedVideo,
  renderMotionClips,
  supportedOverlayTypes,
  type MotionClip,
} from "../lib/motion.js";
import { getChannelSettingsForProject } from "../lib/channelSettings.js";
import { getAudioDurationSeconds } from "../lib/audioDuration.js";
// Documental: un clip corto se estira como mucho asi (camara lenta) antes
// de sostener el ultimo cuadro. Nunca loop.
const MAX_SLOW_MOTION = 1.35;
import { navHeaderContext, resolveProjectStyle } from "../lib/niches.js";
import { buildWordAss, type CaptionCue } from "../lib/captions.js";
import { isAdmin } from "../lib/accounts.js";
import { effectiveFormat } from "../lib/formats.js";
import { WIKIMEDIA_USER_AGENT } from "./searchStock.tool.js";
import { getDocumentalStyle, type DocumentalStyle } from "../lib/documentalStyles.js";
import { cropFilter, isCrop, type CropSpec } from "../pipeline/recorte.js";
import {
  audioMixArgs,
  isSeriousTopic,
  lookFilter,
  motionFor,
  musicStops,
  parseQc,
  QC_FILTER_ARGS,
  sfxCues,
  zoomCutFilter,
  zoompanExpr,
  type Motion,
  type MusicSegment,
  type RenderQc,
} from "../lib/documentalRender.js";

const require = createRequire(import.meta.url);
const ffmpegPath = require("ffmpeg-static") as string | null;

export interface RenderVideoInput {
  video_project_id: string;
  timeline_id: string;
}

export interface RenderVideoOutput {
  storage_key: string;
  duration_seconds: number;
  // Formato documental: control de calidad del MP4 (negro, congelado, LUFS).
  qc?: RenderQc;
  // Pista de musica usada (creditos).
  music?: MusicCredit;
}

const RENDER_BUCKET = "renders";

// Cada render se guarda como una version nueva (no pisa el anterior): asi se
// puede volver a un render previo, y el front muestra el mas reciente (el
// final_render de created_at mas nuevo). Timestamp ordenable, sin ":".
export function renderVersion(date = new Date()): string {
  return date.toISOString().replace(/[:.]/g, "-");
}

export function renderKey(videoProjectId: string, version: string): string {
  return `skaler-renders/${videoProjectId}/${version}.mp4`;
}
// 720p/30fps: suficiente calidad para revisar, mantiene los tiempos de
// render razonables (el clip mas lento en esto es descargar+codificar, no
// la resolucion).
// Resolucion de salida segun video_projects.render_quality (ver migracion
// 20260926000000_render_quality.sql). Un valor desconocido o ausente cae a
// 720p, el comportamiento historico.
export type RenderQuality = "720p" | "1080p";
interface OutputSize {
  width: number;
  height: number;
}
const RENDER_SIZES: Record<RenderQuality, OutputSize> = {
  "720p": { width: 1280, height: 720 },
  "1080p": { width: 1920, height: 1080 },
};
function resolveOutputSize(quality: unknown): { quality: RenderQuality; size: OutputSize } {
  const key: RenderQuality = quality === "1080p" ? "1080p" : "720p";
  return { quality: key, size: RENDER_SIZES[key] };
}

function parseTime(value: string): number {
  const [mm, ss] = value.split(":").map(Number);
  return (mm ?? 0) * 60 + (ss ?? 0);
}

// Los segmentos se concatenan uno detras del otro, asi que el video solo
// queda sincronizado con el audio si cubren [0, fin] sin huecos: la
// posicion de cada clip en el video es la SUMA de las duraciones anteriores,
// no su `start`. Timelines viejos pueden traer huecos (pausas de la
// narracion entre escenas) o arrancar despues de 0 -- se cierran estirando
// el segmento anterior hasta el inicio del siguiente, y el primero arranca
// en 0 (si no, todo el video quedaba adelantado lo que tardaba en arrancar
// la primera palabra).
function closeGapsBetweenSegments(segments: RenderSegment[]): void {
  if (segments.length === 0) return;
  segments[0]!.start = 0;
  for (let i = 0; i < segments.length - 1; i++) {
    const nextStart = segments[i + 1]!.start;
    if (nextStart > segments[i]!.end) {
      segments[i]!.end = nextStart;
    }
  }
}

// Duracion de cada segmento en frames enteros a partir de sus limites
// absolutos (no de su largo individual): el error de redondear cada corte a
// un frame queda acotado a 1 frame en vez de acumularse corte tras corte.
// Con transiciones, cada fundido superpone TRANSITION_DURATION_SECONDS del
// segmento con el siguiente (xfade), lo que antes adelantaba 0.5s TODAS las
// escenas posteriores por cada corte (con ~200 segmentos, las imagenes iban
// hasta un minuto y medio por delante del audio, y se compensaba recien al
// final congelando el ultimo frame). Se estira cada segmento (menos el
// ultimo) lo que le come el fundido, asi cada clip termina de aparecer
// exactamente donde empieza su escena.
function assignSegmentDurations(segments: RenderSegment[], transitionsEnabled: boolean): void {
  const frameOf = (seconds: number) => Math.round(seconds * OUTPUT_FPS);
  segments.forEach((segment, i) => {
    const isLast = i === segments.length - 1;
    const endFrame = isLast ? frameOf(segment.end) : frameOf(segments[i + 1]!.start);
    const frames = Math.max(1, endFrame - frameOf(segment.start));
    segment.duration = frames / OUTPUT_FPS + (transitionsEnabled && !isLast ? TRANSITION_DURATION_SECONDS : 0);
  });
}

async function mockRender(videoProjectId: string, timelineId: string): Promise<RenderVideoOutput> {
  const { data: timeline, error } = await supabase
    .from("timelines")
    .select("content")
    .eq("id", timelineId)
    .single();
  if (error || !timeline) {
    throw new Error("Timeline not found");
  }

  const scenes = ((timeline.content as { scenes?: { end: string }[] } | null)?.scenes) ?? [];
  const durationSeconds = scenes.length > 0 ? parseTime(scenes[scenes.length - 1]!.end) : 0;

  return {
    storage_key: `mock://render/${videoProjectId}.mp4`,
    duration_seconds: durationSeconds,
  };
}

// `start_seconds`/`end_seconds` (precisos) los escribe build_timeline desde
// que existen; timelines viejos solo tienen "MM:SS" redondeado.
interface TimelineAssetEntry {
  storage_key: string;
  start: string;
  end: string;
  start_seconds?: number;
  end_seconds?: number;
  type?: string | undefined;
  // build_timeline copia la metadata del asset: de ahi sale el recorte.
  metadata?: Record<string, unknown> | null;
}

interface TimelineSceneEntry {
  scene_id: string;
  // Graficos animados ya validados y anclados a su palabra (ver
  // plan_overlays/generate_overlay/build_timeline), dibujados por motion/.
  overlay?: OverlaySceneTiming["overlay"];
  overlays?: OverlaySceneTiming["overlays"];
  order: number;
  start: string;
  end: string;
  start_seconds?: number;
  end_seconds?: number;
  // Una escena cubierta por mas de un clip (replaceStockSegmentsForScene
  // completo con otro candidato en vez de repetir el mismo) trae varios
  // aca, cada uno con su propio sub-tramo de tiempo. `asset` (singular) se
  // mantiene solo para compatibilidad con timelines viejos sin `assets`.
  asset: { storage_key: string; type?: string } | null;
  assets?: TimelineAssetEntry[];
}

interface TimelineSegmentEntry {
  text: string;
  start: number;
  end: number;
}

interface TimelineContent {
  scenes?: TimelineSceneEntry[];
  audio?: { storage_key: string } | null;
  // Fusionado por orchestrator.ts justo despues de transcribe_audio (ver
  // comentario ahi: "es solo plumbing de datos") -- mismo transcript que
  // usan los overlays, reusado aca para los subtitulos quemados.
  segments?: CaptionCue[];
}

export interface RenderSegment {
  storageKey: string;
  start: number;
  end: number;
  // Lo que dura el segmento en el video (ver assignSegmentDurations).
  duration: number;
  // Timelines viejos (de antes de que existiera generate_image) no tienen
  // `type` guardado -- se asume VIDEO, que es como se comportaba todo esto
  // antes de que IMAGE existiera.
  isImage: boolean;
  // Recorte de material ya aprobado (rescate del documental): zona, zoom,
  // momento del clip, movimiento y desenfoque (pipeline/recorte.ts).
  crop?: CropSpec;
  // Material que sigue a lo largo de varias tomas de su escena (documental).
  continuo?: string;
}

export function flattenSegments(scenes: TimelineSceneEntry[]): RenderSegment[] {
  const segments: RenderSegment[] = [];
  for (const scene of scenes) {
    const assets: TimelineAssetEntry[] =
      scene.assets && scene.assets.length > 0
        ? scene.assets
        : scene.asset
          ? [
              {
                storage_key: scene.asset.storage_key,
                start: scene.start,
                end: scene.end,
                ...(scene.start_seconds !== undefined ? { start_seconds: scene.start_seconds } : {}),
                ...(scene.end_seconds !== undefined ? { end_seconds: scene.end_seconds } : {}),
                type: scene.asset.type,
              },
            ]
          : [];
    for (const asset of assets) {
      if (!asset.storage_key) continue;
      // Escena de una sola imagen (o clip) repartida en varias tomas: UN
      // movimiento continuo, sin cortes que salten entre encuadres.
      const continuo = (asset.metadata as { continuo?: unknown } | null | undefined)?.continuo;
      const previa = segments[segments.length - 1];
      if (typeof continuo === "string" && previa?.continuo === continuo && previa.storageKey === asset.storage_key) {
        previa.end = asset.end_seconds ?? parseTime(asset.end);
        continue;
      }
      segments.push({
        ...(typeof continuo === "string" ? { continuo } : {}),
        storageKey: asset.storage_key,
        start: asset.start_seconds ?? parseTime(asset.start),
        end: asset.end_seconds ?? parseTime(asset.end),
        duration: 0,
        isImage: asset.type === "IMAGE",
        ...(isCrop((asset.metadata as { crop?: unknown } | null | undefined)?.crop) ? { crop: (asset.metadata as { crop: CropSpec }).crop } : {}),
      });
    }
  }
  return segments;
}

// Tope por descarga (clip o audio narrado), incluyendo el cuerpo entero --
// configurable porque en un servidor con buena red se puede bajar, y clips
// de stock pesados (4K) pueden necesitar mas.
const DOWNLOAD_TIMEOUT_MS = envInt("RENDER_DOWNLOAD_TIMEOUT_MS", 60 * 1000);
// Cuantos clips de una misma tanda se descargan en paralelo.
const DOWNLOAD_CONCURRENCY = envInt("RENDER_DOWNLOAD_CONCURRENCY", 5);

// Escribe la respuesta directo a disco a medida que llega, en vez de
// juntarla entera en un Buffer (`arrayBuffer()`) -- con clips de stock de
// cientos de MB y varias descargas en paralelo, eso sumaba varios GB de RAM
// de Node aparte de lo que usa ffmpeg (parte del "Ran out of memory (used
// over 4GB)" visto en produccion).
async function downloadTo(url: string, destPath: string): Promise<void> {
  await withRetry(async () => {
    // upload.wikimedia.org rechaza (403) el User-Agent default de Node.
    const init: RequestInit = url.includes("wikimedia.org") ? { headers: { "User-Agent": WIKIMEDIA_USER_AGENT } } : {};
    const response = await fetchWithTimeout(url, init, DOWNLOAD_TIMEOUT_MS);
    if (!response.ok || !response.body) {
      throw new Error(`No se pudo descargar ${url} (${response.status})`);
    }
    await pipeline(Readable.fromWeb(response.body as NodeReadableStream<Uint8Array>), createWriteStream(destPath));
  });
}

// Cloudinary sirve el render final por CDN (reproduce bien en un <video> del
// navegador y tiene descarga directa) -- Supabase Storage queda como
// fallback si el provider no esta configurado, para no romper instalaciones
// viejas sin cuenta de Cloudinary. Credenciales van en la fila `providers`
// (slug "cloudinary"): api_key column = api_secret, configuration =
// { cloud_name, api_key } (el api_key PUBLICO de Cloudinary, distinto del
// secret).
const CLOUDINARY_UPLOAD_TIMEOUT_MS = 5 * 60 * 1000;

async function uploadRenderToCloudinary(
  videoProjectId: string,
  outputPath: string,
  cloudName: string,
  apiKey: string,
  apiSecret: string,
  version: string
): Promise<string> {
  cloudinary.config({ cloud_name: cloudName, api_key: apiKey, api_secret: apiSecret, secure: true });
  // uploader.upload (sin _large) rechaza con 413 "Payload Too Large" para
  // videos de mas de ~100MB (limite de subida no fragmentada de Cloudinary,
  // visto en produccion) -- upload_large sube en chunks y no tiene ese
  // techo, sirve igual para archivos chicos asi que no hace falta elegir
  // entre uno u otro segun tamano.
  // OJO: sin callback, upload_large NO devuelve una Promise -- devuelve
  // directo el stream interno de subida (confirmado en produccion: el
  // "resultado" resultaba ser el objeto Writable, no la respuesta de
  // Cloudinary, y secure_url salia undefined). El tipo del .d.ts sugiere lo
  // contrario, pero hay que pasarle el callback si o si y envolverlo en una
  // Promise a mano para obtener el resultado real.
  const result = await new Promise<{ secure_url: string }>((resolve, reject) => {
    cloudinary.uploader.upload_large(
      outputPath,
      {
        resource_type: "video",
        folder: "skaler-renders",
        public_id: `${videoProjectId}-${version}`,
        overwrite: true,
        timeout: CLOUDINARY_UPLOAD_TIMEOUT_MS,
      },
      (error, uploadResult) => {
        if (error) reject(error);
        else if (!uploadResult) reject(new Error("Cloudinary no devolvio resultado para la subida"));
        else resolve(uploadResult as { secure_url: string });
      }
    );
  });
  return result.secure_url;
}

async function uploadRenderToSupabase(videoProjectId: string, outputBuffer: Buffer, version: string): Promise<string> {
  const { error: bucketError } = await supabase.storage.createBucket(RENDER_BUCKET, { public: true });
  if (bucketError && !/already exists/i.test(bucketError.message)) {
    throw new Error(bucketError.message);
  }

  const renderPath = `${videoProjectId}/${version}.mp4`;
  const { error: uploadError } = await supabase.storage
    .from(RENDER_BUCKET)
    .upload(renderPath, outputBuffer, { contentType: "video/mp4", upsert: true });
  if (uploadError) {
    throw new Error(uploadError.message);
  }

  const {
    data: { publicUrl },
  } = supabase.storage.from(RENDER_BUCKET).getPublicUrl(renderPath);
  return publicUrl;
}

// ffmpeg reporta por stderr "time=HH:MM:SS.ss" a medida que codifica --
// `onTime` recibe esos segundos, para convertirlos en progreso del Job en
// las pasadas largas (encode final del video entero).
const FFMPEG_TIME_RE = /time=(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/g;
// Solo se conserva la cola del stderr (para el mensaje de error): en una
// pasada de varios minutos ffmpeg escribe MB de lineas de progreso.
const STDERR_TAIL_CHARS = 8000;

function runFfmpeg(args: string[], onTime?: (seconds: number) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!ffmpegPath) {
      reject(new Error("ffmpeg-static no resolvio el binario de ffmpeg"));
      return;
    }
    const proc = spawn(ffmpegPath, args);
    let stderr = "";
    proc.stderr.on("data", (chunk) => {
      const text = chunk.toString();
      stderr = (stderr + text).slice(-STDERR_TAIL_CHARS);
      if (onTime) {
        let last: RegExpExecArray | null = null;
        for (const match of text.matchAll(FFMPEG_TIME_RE)) last = match;
        if (last) onTime(Number(last[1]) * 3600 + Number(last[2]) * 60 + Number(last[3]));
      }
    });
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg salio con codigo ${code}: ${stderr.slice(-2000)}`));
    });
  });
}

// Como runFfmpeg pero devuelve lo que importa del stderr para el QC: las
// lineas de blackdetect/freezedetect (pueden ser muchas) y el resumen final.
function runFfmpegCapture(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!ffmpegPath) {
      reject(new Error("ffmpeg-static no resolvio el binario de ffmpeg"));
      return;
    }
    const proc = spawn(ffmpegPath, ["-hide_banner", ...args]);
    const events: string[] = [];
    let tail = "";
    proc.stderr.on("data", (chunk) => {
      const text = chunk.toString();
      for (const line of text.split("\n")) if (/black_start|freeze_/.test(line)) events.push(line);
      tail = (tail + text).slice(-STDERR_TAIL_CHARS);
    });
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code === 0) resolve(`${events.join("\n")}\n${tail}`);
      else reject(new Error(`ffmpeg salio con codigo ${code}: ${tail.slice(-1000)}`));
    });
  });
}

// Musica del formato documental: una pista al azar del animo pedido en la
// tabla music_library (cargada con scripts/seed-music.ts). Sin pistas o sin
// la tabla, el video sale sin musica (con efectos igual).
export interface MusicCredit {
  title: string;
  author: string | null;
  license: string;
  source_page: string | null;
}

// Pista estable por proyecto y animo (MaV: "un mismo proyecto siempre recibe
// la misma pista"), sin repetir una pista ya usada para otro animo.
function stableIndex(seed: string, n: number): number {
  let h = 0;
  for (const ch of seed) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return n ? h % n : 0;
}

async function downloadMusic(mood: string, workDir: string, seed = "", exclude: Set<string> = new Set()): Promise<{ path: string; credit: MusicCredit } | null> {
  const columns = "url, title, author, license, source_page";
  const { data, error } = await supabase.from("music_library").select(columns).eq("mood", mood).order("title").limit(50);
  let rows = (data ?? []).filter((r) => !exclude.has(r.url as string));
  if (!error && rows.length === 0) {
    const fallback = await supabase.from("music_library").select(columns).eq("mood", "documental").order("title").limit(50);
    rows = (fallback.data ?? []).filter((r) => !exclude.has(r.url as string));
  }
  if (error || rows.length === 0) return null;
  const pick = rows[seed ? stableIndex(`${seed}:${mood}`, rows.length) : Math.floor(Math.random() * rows.length)]!;
  exclude.add(pick.url as string);
  const musicPath = path.join(workDir, `music-${mood}-${exclude.size}${path.extname(new URL(pick.url as string).pathname) || ".mp3"}`);
  try {
    await downloadTo(pick.url as string, musicPath);
    return {
      path: musicPath,
      credit: {
        title: pick.title as string,
        author: (pick.author as string | null) ?? null,
        license: pick.license as string,
        source_page: (pick.source_page as string | null) ?? null,
      },
    };
  } catch (err) {
    console.warn("[render_video] no se pudo bajar la musica:", err);
    return null;
  }
}

// Tramos de musica por capitulo (MaV): cada capitulo del plan del montajista
// tiene un animo; tramos de menos de 20 s no cambian la musica y los
// capitulos seguidos con el mismo animo comparten pista.
const MUSIC_MOODS = ["documental", "tension", "triste", "epico", "misterio", "esperanza"];
// Graficos que ya escriben la frase en pantalla: ahi no van subtitulos (MaV, SILENCIAN).
const CAPTION_HIDING_TYPES = ["kinetic_quote", "phrase_swap", "pivot_question", "title_card", "list", "myth_fact"];
async function chapterMusicPlan(projectId: string, total: number, fallbackMood: string): Promise<{ mood: string; start: number; end: number }[]> {
  try {
    const [{ data: project }, { data: script }] = await Promise.all([
      supabase.from("video_projects").select("documental_plan").eq("id", projectId).single(),
      supabase.from("scripts").select("id").eq("video_project_id", projectId).single(),
    ]);
    const chapters = (project?.documental_plan as { chapters?: { animo?: string }[] } | null)?.chapters ?? [];
    const { data: scenes } = script ? await supabase.from("scenes").select("content").eq("script_id", script.id) : { data: [] };
    const starts = (scenes ?? [])
      .map((s) => s.content as { shot?: { capitulo?: number }; startSeconds?: number })
      .filter((c) => c.shot?.capitulo)
      .map((c) => ({ mood: chapters[c.shot!.capitulo! - 1]?.animo ?? fallbackMood, start: c.startSeconds ?? 0 }))
      .sort((a, b) => a.start - b.start);
    const plan: { mood: string; start: number; end: number }[] = [];
    for (const s of starts) {
      const mood = MUSIC_MOODS.includes(s.mood) ? s.mood : fallbackMood;
      const last = plan[plan.length - 1];
      if (!last) {
        plan.push({ mood, start: 0, end: total });
        continue;
      }
      if (last.mood === mood || s.start - last.start < 20 || total - s.start < 20) continue;
      last.end = s.start;
      plan.push({ mood, start: s.start, end: total });
    }
    return plan.length ? plan : [{ mood: fallbackMood, start: 0, end: total }];
  } catch {
    return [{ mood: fallbackMood, start: 0, end: total }];
  }
}

// Borra archivos intermedios apenas dejan de hacer falta en vez de esperar
// al cleanup final del workDir -- con 190+ escenas, tener los clips
// descargados + las 60+ tandas codificadas + assembled.mp4 + final.mp4 todos
// coexistiendo en disco al mismo tiempo se va facil arriba de 1-2GB, y en
// hosting con /tmp efimero y limitado (ej: Render, tope de 2GB) eso tira la
// instancia entera ("Size of temporary storage volume /tmp exceeded the
// limit", visto en produccion). Best-effort: si el borrado falla no vale la
// pena tirar el render por eso, mismo criterio que el cleanup del workDir.
async function cleanupFiles(paths: string[]): Promise<void> {
  await Promise.all(
    paths.map(async (p) => {
      try {
        await unlink(p);
      } catch (cleanupError) {
        console.warn(`[render_video] no se pudo borrar ${p}:`, cleanupError);
      }
    })
  );
}

const OUTPUT_FPS = 30;
// Ken Burns escalaba 2x antes para no perder nitidez al hacer zoom-in --
// bajado a 1.4x: el filtro `zoompan` de ffmpeg es conocido por consumir
// memoria de forma desproporcionada al tamaño del frame que procesa, y esa
// resolucion extra sumaba bastante sin aportar demasiado a la nitidez
// percibida en un output final de 1280x720.
const KEN_BURNS_UPSCALE = 1.4;
// Cuanto acerca el Ken Burns al final de la escena (1.08 = 8%). Antes era
// 1.3 a velocidad fija y anclado en la esquina superior izquierda: en
// escenas largas llegaba al tope enseguida y el personaje (casi siempre al
// centro o a un costado) quedaba fuera de cuadro. Ahora es centrado y el
// zoom se reparte en toda la duracion de la escena.
const KEN_BURNS_MAX_ZOOM = 1.08;

// Cuantos segmentos entran en CADA ffmpeg individual antes de armar el
// video final. Procesar TODOS los segmentos en un solo ffmpeg (como se
// hacia antes) hace que la memoria necesaria crezca con la cantidad de
// segmentos SIN TECHO -- confirmado en produccion: 22-26 segmentos se
// quedaron sin memoria tanto en un plan de 512MB como en uno de 4GB. Con
// tandas chicas, la memoria de cada ffmpeg queda acotada al tamaño de la
// tanda, sin importar cuantos segmentos tenga el video en total.
// Configurable (RENDER_BATCH_SIZE): el default 4 es para el plan de 4GB de
// Render; en el servidor del worker (64GB) se puede subir -- menos tandas =
// menos archivos intermedios y menos fusiones.
const BATCH_SIZE = envInt("RENDER_BATCH_SIZE", 4);

// Cloudinary rechaza subidas de mas de 100MB en la cuenta actual (visto en
// produccion: "File size too large. Got 107751893. Maximum is 104857600").
// Con CRF por defecto el peso final depende del contenido y puede pasarse
// (paso con un video de 12:44 -> 107.75MB). Para no depender de eso, se
// calcula un bitrate de video objetivo segun la duracion total, apuntando a
// un poco menos de 100MB (SAFETY_MARGIN) para dejar margen al overhead del
// contenedor y a que la estimacion de audio no sea exacta al byte.
const CLOUDINARY_MAX_BYTES = 100 * 1024 * 1024;
const CLOUDINARY_SAFETY_MARGIN = 0.92;
const AUDIO_BITRATE_BPS = 128_000;
// Piso de calidad: por debajo de esto el video queda visiblemente pixelado.
// Un video tan largo que necesitaria menos que esto para entrar en 100MB va
// a pasarse igual (se prioriza que se vea aceptable antes que cumplir el
// limite a cualquier costo) -- ver log de warning cuando esto pasa.
const MIN_VIDEO_BITRATE_BPS = 400_000;

// Devuelve null si no hace falta acotar el bitrate (destino sin limite de
// tamano, ej. Supabase Storage) -- en ese caso se deja el CRF por defecto de
// libx264, que da mejor calidad que fijar un bitrate a mano.
function computeTargetVideoBitrateBps(durationSeconds: number, capToCloudinaryLimit: boolean): number | null {
  if (!capToCloudinaryLimit || durationSeconds <= 0) return null;
  const budgetBits = CLOUDINARY_MAX_BYTES * 8 * CLOUDINARY_SAFETY_MARGIN;
  const videoBudgetBps = budgetBits / durationSeconds - AUDIO_BITRATE_BPS;
  return Math.max(MIN_VIDEO_BITRATE_BPS, Math.floor(videoBudgetBps));
}

// Duracion de un fundido cuando `transitions_enabled` esta prendido en el
// proyecto (video_projects.transitions_enabled) -- fija por ahora (sin UI
// para elegir tipo/duracion, ver conversacion de alcance), un valor
// perceptible pero corto que no come demasiado de cada escena.
const TRANSITION_DURATION_SECONDS = 0.5;

// Arma los argumentos de ffmpeg (inputs + filter_complex) para UNA tanda de
// segmentos -- misma logica de siempre (loop+zoompan para imagenes,
// stream_loop+scale para video), generalizada para operar sobre un
// subconjunto en vez de la lista completa. Con `transitionsEnabled`, en vez
// de pegar los segmentos con un corte directo (`concat`) los encadena con
// `xfade` (fundido) -- cada fundido "roba" TRANSITION_DURATION_SECONDS del
// total (los streams se superponen en vez de sumarse), asi que la tanda sale
// un poco mas corta que la suma de sus segmentos; ver batchDuration() y
// assignSegmentDurations, que estira cada segmento para compensarlo.
export function buildFfmpegArgsForBatch(
  batchSegments: RenderSegment[],
  batchClipPaths: string[],
  transitionsEnabled: boolean,
  { width: OUTPUT_WIDTH, height: OUTPUT_HEIGHT }: OutputSize,
  // Formato documental: look del estilo, movimientos sin repetir y cortes de
  // zoom (lib/documentalRender.ts). `firstIndex` = posicion global del primer
  // segmento de la tanda (destello cada N planos, movimiento anterior).
  documental: { style: DocumentalStyle; firstIndex: number } | null = null,
  // Duracion REAL de cada clip descargado (null si no se pudo medir). En el
  // documental un clip mas corto que su plano NUNCA hace loop (se veia el
  // clip volver a empezar): camara lenta hasta x1,35 y, si igual falta, se
  // sostiene el ultimo cuadro.
  clipDurations: (number | null)[] = []
): { inputArgs: string[]; filterComplex: string } {
  let previousMotion: Motion | null = documental && documental.firstIndex > 0 ? motionFor(documental.firstIndex - 1, null) : null;
  const inputArgs: string[] = [];
  const filterParts: string[] = [];
  const durations: number[] = [];
  batchSegments.forEach((segment, i) => {
    const duration = segment.duration;
    durations.push(duration);
    if (segment.isImage) {
      const totalFrames = Math.max(1, Math.round(duration * OUTPUT_FPS));
      const upscaledWidth = Math.round(OUTPUT_WIDTH * KEN_BURNS_UPSCALE);
      const upscaledHeight = Math.round(OUTPUT_HEIGHT * KEN_BURNS_UPSCALE);
      // SIN `-loop 1`: zoompan genera `d` frames POR CADA frame de entrada.
      // Con la imagen como UN solo frame, la rama sale exactamente con d
      // frames (la duracion de la escena). Con `-loop 1` la entrada es
      // infinita y zoompan emite d frames por cada una, para siempre: el
      // ffmpeg de la tanda no terminaba nunca (reproducido: "time=00:05:27"
      // y subiendo para una tanda de 12s) hasta llenar el disco o la RAM.
      // Mismo motivo por el que `-framerate`/`-t` en el input MULTIPLICAN la
      // duracion (con -t 3 a 30fps son 90 frames de input x d=90 = 8100
      // frames = 4:30 en vez de 3s).
      inputArgs.push("-i", batchClipPaths[i]!);
      // `zoompan` hace su PROPIO reescalado interno cuadro a cuadro (recorta
      // la region con zoom y la agranda al tamaño de `s`) y ese reescalado
      // NO tiene forma de pedirle lanczos -- usa siempre su algoritmo
      // default, mas blando. Antes `s` apuntaba directo a OUTPUT_WIDTH x
      // OUTPUT_HEIGHT, asi que TODO el efecto Ken Burns (los 100% de los
      // frames de una escena de imagen) quedaba pasado por ese resize de
      // baja calidad. Ahora `s` se deja en la resolucion ya escalada con
      // lanczos (upscaledWidth x upscaledHeight) -- zoompan sigue haciendo
      // su reescalado interno, pero a mayor resolucion (menos perdida
      // relativa), y el downscale real al tamaño final de salida se hace
      // aparte con lanczos justo despues (ver `scale=...lanczos` mas abajo).
      // Encuadre SIN recortar: la imagen entra entera (scale ...decrease) sobre
      // un fondo con la misma imagen agrandada y desenfocada. Antes se
      // recortaba para llenar el 16:9 (scale ...increase + crop) y en una
      // imagen cuadrada o vertical el personaje podia quedar afuera antes
      // incluso del zoom. Con una imagen 16:9 (las de Flow) el resultado es
      // el mismo de siempre: el fondo queda totalmente tapado.
      // Zoom: lineal de 1 a KEN_BURNS_MAX_ZOOM a lo largo de TODA la escena
      // (on = numero de frame de salida) y centrado (x/y fijan la esquina de
      // la ventana para que el centro quede siempre en el centro).
      const zoomStep = (KEN_BURNS_MAX_ZOOM - 1) / Math.max(1, totalFrames - 1);
      let zoomExpr = { z: `1+${zoomStep.toFixed(8)}*on`, x: "iw/2-(iw/zoom/2)", y: "ih/2-(ih/zoom/2)" };
      if (documental) {
        // Un recorte trae su propio movimiento (distinto al del uso original).
        const motion = segment.crop?.motion ?? motionFor(documental.firstIndex + i, previousMotion);
        previousMotion = motion;
        zoomExpr = zoompanExpr(motion, totalFrames);
      }
      const look = documental ? `,${lookFilter(documental.style.look, documental.firstIndex + i)}` : "";
      // Recorte: se queda con otra zona de la imagen ANTES de encuadrarla.
      const crop = segment.crop ? `${cropFilter(segment.crop)},` : "";
      const blur = segment.crop?.blur ? ",boxblur=18:2" : "";
      filterParts.push(
        `[${i}:v]${crop}split=2[kbsrc${i}][kbfit${i}];` +
          `[kbsrc${i}]scale=${upscaledWidth}:${upscaledHeight}:force_original_aspect_ratio=increase:flags=bilinear,` +
          `crop=${upscaledWidth}:${upscaledHeight},boxblur=24:2[kbbg${i}];` +
          `[kbfit${i}]scale=${upscaledWidth}:${upscaledHeight}:force_original_aspect_ratio=decrease:flags=lanczos[kbfg${i}];` +
          `[kbbg${i}][kbfg${i}]overlay=(W-w)/2:(H-h)/2,` +
          `zoompan=z='${zoomExpr.z}':x='${zoomExpr.x}':y='${zoomExpr.y}'` +
          `:d=${totalFrames}:s=${upscaledWidth}x${upscaledHeight}:fps=${OUTPUT_FPS},` +
          `scale=${OUTPUT_WIDTH}:${OUTPUT_HEIGHT}:flags=lanczos,setsar=1${blur}${look}[v${i}]`
      );
    } else {
      // Recorte de un clip: arranca en otro momento del archivo (crop.t).
      const startAt = segment.crop?.t ?? 0;
      const measured = clipDurations[i] ?? null;
      const clipSeconds = measured !== null ? Math.max(0, measured - startAt) : null;
      const short = documental !== null && clipSeconds !== null && clipSeconds > 0.2 && clipSeconds < duration - 0.05;
      // Sin loop en el documental: el clip entra una sola vez.
      if (documental) inputArgs.push(...(startAt > 0 ? ["-ss", startAt.toFixed(3)] : []), "-t", duration.toFixed(3), "-i", batchClipPaths[i]!);
      else inputArgs.push("-stream_loop", "-1", "-t", duration.toFixed(3), "-i", batchClipPaths[i]!);
      const slow = short ? Math.min(MAX_SLOW_MOTION, duration / clipSeconds!) : 1;
      // Camara lenta (antes de fps, que rellena cuadros) y, al final, el
      // ultimo cuadro sostenido + recorte exacto al largo del plano.
      const stretch = documental
        ? {
            pre: slow > 1.001 ? `setpts=${slow.toFixed(4)}*PTS,` : "",
            post: `,tpad=stop_mode=clone:stop_duration=${duration.toFixed(3)},trim=duration=${duration.toFixed(3)},setpts=PTS-STARTPTS`,
          }
        : { pre: "", post: "" };
      if (short) {
        const frozen = Math.max(0, duration - clipSeconds! * slow);
        console.log(
          `[render_video] segmento ${(documental?.firstIndex ?? 0) + i}: clip de ${clipSeconds!.toFixed(2)} s para ${duration.toFixed(2)} s -> camara lenta x${slow.toFixed(2)}${frozen > 0.05 ? ` y ${frozen.toFixed(2)} s del ultimo cuadro` : ""} (sin loop)`
        );
      }
      // flags=lanczos (en vez del default bilineal de ffmpeg): sin esto, un
      // clip de stock con resolucion nativa menor a la de salida sale
      // notoriamente mas blando que sus escenas vecinas al escalarlo hacia
      // arriba -- confirmado como la causa de la inconsistencia de nitidez
      // entre escenas de un mismo video (algunas vienen de clips de menor
      // resolucion que otras).
      let docChain = "";
      if (documental) {
        previousMotion = null;
        const every = documental.style.look.zoomCutEvery;
        const cuts = every > 0 && duration > every * 1.5 ? `,${zoomCutFilter(every, { width: OUTPUT_WIDTH, height: OUTPUT_HEIGHT })}` : "";
        docChain = `${cuts},${lookFilter(documental.style.look, documental.firstIndex + i)}`;
      }
      filterParts.push(
        `[${i}:v]${stretch.pre}${segment.crop ? `${cropFilter(segment.crop)},` : ""}scale=${OUTPUT_WIDTH}:${OUTPUT_HEIGHT}:force_original_aspect_ratio=increase:flags=lanczos,` +
          `crop=${OUTPUT_WIDTH}:${OUTPUT_HEIGHT},setsar=1,fps=${OUTPUT_FPS}${segment.crop?.blur ? ",boxblur=18:2" : ""}${docChain}${stretch.post}[v${i}]`
      );
    }
  });

  if (!transitionsEnabled || batchSegments.length === 1) {
    const concatInputs = batchSegments.map((_, i) => `[v${i}]`).join("");
    filterParts.push(`${concatInputs}concat=n=${batchSegments.length}:v=1:a=0[outv]`);
    return { inputArgs, filterComplex: filterParts.join(";") };
  }

  let currentLabel = "v0";
  let running = durations[0]!;
  for (let i = 1; i < batchSegments.length; i++) {
    const isLast = i === batchSegments.length - 1;
    const outLabel = isLast ? "outv" : `bt${i}`;
    const offset = Math.max(0, running - TRANSITION_DURATION_SECONDS);
    filterParts.push(
      `[${currentLabel}][v${i}]xfade=transition=fade:duration=${TRANSITION_DURATION_SECONDS.toFixed(2)}:offset=${offset.toFixed(3)}[${outLabel}]`
    );
    currentLabel = outLabel;
    running = running + durations[i]! - TRANSITION_DURATION_SECONDS;
  }
  return { inputArgs, filterComplex: filterParts.join(";") };
}

// Duracion real de una tanda ya armada -- con transiciones, cada fundido
// interno le resta TRANSITION_DURATION_SECONDS a la suma de sus segmentos
// (ver comentario de buildFfmpegArgsForBatch).
function batchDuration(batchSegments: RenderSegment[], transitionsEnabled: boolean): number {
  const sum = batchSegments.reduce((total, s) => total + s.duration, 0);
  if (!transitionsEnabled || batchSegments.length <= 1) return sum;
  return sum - (batchSegments.length - 1) * TRANSITION_DURATION_SECONDS;
}

// Fusiona un GRUPO de tandas ya codificadas encadenandolas con fundidos
// (misma cadena de xfade que buildFfmpegArgsForBatch usa dentro de una
// tanda) -- bloque que usa assembleBatchesWithTransitions para armar el
// arbol de abajo. Devuelve la duracion del resultado.
async function mergeGroupWithTransitions(
  paths: string[],
  durations: number[],
  targetVideoBitrateBps: number | null,
  outputPath: string,
  quality: "intermediate" | "final"
): Promise<number> {
  const inputArgs = paths.flatMap((p) => ["-i", p]);
  const filterParts: string[] = [];
  let currentLabel = "0:v";
  let running = durations[0]!;
  for (let i = 1; i < paths.length; i++) {
    const outLabel = i === paths.length - 1 ? "outv" : `mx${i}`;
    const offset = Math.max(0, running - TRANSITION_DURATION_SECONDS);
    filterParts.push(
      `[${currentLabel}][${i}:v]xfade=transition=fade:duration=${TRANSITION_DURATION_SECONDS.toFixed(2)}:offset=${offset.toFixed(3)}[${outLabel}]`
    );
    currentLabel = outLabel;
    running = running + durations[i]! - TRANSITION_DURATION_SECONDS;
  }
  await runFfmpeg([
    ...inputArgs,
    "-filter_complex",
    filterParts.join(";"),
    "-map",
    "[outv]",
    ...videoCodecArgs(targetVideoBitrateBps, quality),
    "-y",
    outputPath,
  ]);
  return running;
}

// Cuantas tandas se fusionan por comando en cada nivel del arbol de
// transiciones. 2 (default) es el arbol binario original, pensado para el
// plan de 4GB de Render: cada input abierto reserva su propio decoder y
// buffers (ver comentario de abajo). En el servidor del worker (64GB) se
// puede subir (RENDER_MERGE_FANIN=8): con ~60 tandas pasa de 6 niveles de
// re-encode del video completo a 2, que es de lo mas caro del render.
const MERGE_FANIN = envInt("RENDER_MERGE_FANIN", 2, 2);

// Encadena las tandas ya codificadas (batch-*.mp4) con fundidos -- necesario
// solo cuando hay mas de una tanda Y transitions_enabled esta prendido.
// Fusiona de a GRUPOS de MERGE_FANIN en niveles (con fan-in 2: 49 tandas ->
// 25 -> 13 -> 7 -> 4 -> 2 -> 1) en vez de un unico comando ffmpeg con las 49
// tandas abiertas a la vez -- cada input abierto en ffmpeg reserva su
// propio decoder + buffers de frames de referencia AUNQUE todavia no le
// toque el turno en la cadena de xfade, asi que un solo comando con N
// inputs mantiene ese costo residente en memoria las N tandas juntas, no
// una por vez (visto en produccion: "Ran out of memory (used over 4GB)" con
// 49 tandas). Con el arbol, cada comando individual tiene como maximo
// MERGE_FANIN inputs abiertos -- el pico de esta etapa deja de crecer con la
// cantidad de tandas.
// Todos los niveles se codifican casi sin perdida (CRF de "intermediate"):
// la pasada siguiente (audio + tpad, y subtitulos si hay) vuelve a
// codificar igual, y es esa la que determina la calidad final.
async function assembleBatchesWithTransitions(
  batchOutputPaths: string[],
  batchDurations: number[],
  targetVideoBitrateBps: number | null,
  workDir: string,
  assembledPath: string,
  quality: "intermediate" | "final"
): Promise<void> {
  let paths = batchOutputPaths;
  let durations = batchDurations;
  let level = 0;

  while (paths.length > 1) {
    const isLastLevel = paths.length <= MERGE_FANIN;
    const nextPaths: string[] = [];
    const nextDurations: number[] = [];

    for (let i = 0; i < paths.length; i += MERGE_FANIN) {
      const groupPaths = paths.slice(i, i + MERGE_FANIN);
      const groupDurations = durations.slice(i, i + MERGE_FANIN);
      if (groupPaths.length === 1) {
        // Resto que no llego a formar grupo en este nivel -- pasa solo al
        // siguiente nivel, no hay con quien fusionarlo todavia.
        nextPaths.push(groupPaths[0]!);
        nextDurations.push(groupDurations[0]!);
        continue;
      }

      const outPath = isLastLevel ? assembledPath : path.join(workDir, `merge-L${level}-${i / MERGE_FANIN}.mp4`);
      const mergedDuration = await mergeGroupWithTransitions(
        groupPaths,
        groupDurations,
        targetVideoBitrateBps,
        outPath,
        isLastLevel ? quality : "intermediate"
      );
      // Ya estan fusionadas en outPath -- las tandas de origen de este
      // grupo no hacen mas falta.
      await cleanupFiles(groupPaths);

      nextPaths.push(outPath);
      nextDurations.push(mergedDuration);
    }

    paths = nextPaths;
    durations = nextDurations;
    level++;
  }
}

// Tags de espacio de color explicitos -- sin esto, el mp4 no lleva
// metadata de colorspace y cada reproductor "adivina" como interpretarlo:
// los navegadores suelen asumir BT.709 (el estandar para HD) pero un
// reproductor de escritorio (VLC, Windows Media Player) puede asumir
// BT.601 para el mismo archivo, dando colores/contraste visiblemente
// distintos entre el preview de la pagina y el archivo descargado aunque
// sean bytes identicos. `-pix_fmt yuv420p` tambien se fija a mano por las
// dudas -- el filtro zoompan/scale a veces no lo deja en el formato mas
// compatible por default segun el build de ffmpeg.
const COLOR_ARGS = [
  "-pix_fmt",
  "yuv420p",
  "-colorspace",
  "bt709",
  "-color_primaries",
  "bt709",
  "-color_trc",
  "bt709",
  "-color_range",
  "tv",
];

// CRF para las pasadas que NO son la ultima (batches cuando hay
// transiciones y/o subtitulos, y el ensamblado con transiciones cuando hay
// subtitulos despues). Cada reencode de H.264 vuelve a comprimir
// macrobloques que ya vienen comprimidos de la pasada anterior (perdida
// generacional) -- confirmado como la causa de que "algunos" videos
// (los que tienen transitions_enabled y/o subtitles_enabled, que suman 2 o
// 3 pasadas en vez de 1) se vean visiblemente peor que uno simple con la
// misma fuente. Un CRF bajo en las pasadas intermedias las deja
// practicamente sin perdida, asi que solo la ULTIMA pasada real determina
// la calidad/tamano percibido, igual que en el caso sin transiciones ni
// subtitulos (una sola pasada).
const INTERMEDIATE_CRF = 17;

// Preset de x264 de la pasada FINAL (ver videoCodecArgs). "medium" es el
// default historico; en el servidor del worker se recomienda "fast"
// (RENDER_FINAL_PRESET=fast): el encode final tarda ~la mitad y a 720p la
// diferencia no se nota a simple vista. Un valor desconocido cae a medium.
const X264_PRESETS = new Set([
  "ultrafast", "superfast", "veryfast", "faster", "fast", "medium", "slow", "slower", "veryslow",
]);
const FINAL_PRESET = (() => {
  const raw = process.env.RENDER_FINAL_PRESET?.trim().toLowerCase();
  if (!raw) return "medium";
  if (X264_PRESETS.has(raw)) return raw;
  console.warn(`[render_video] RENDER_FINAL_PRESET="${raw}" invalido, usando medium`);
  return "medium";
})();

// Args de codec de video para pasarle a ffmpeg en cada tanda. `quality:
// "intermediate"` fuerza el CRF casi-sin-perdida de arriba e ignora
// targetVideoBitrateBps (se aplica recien en la pasada final). En modo
// "final" (default): sin bitrate objetivo (null) se deja el CRF por
// defecto de libx264 -- mejor calidad, usado cuando el destino final no
// tiene limite de tamano (Supabase Storage/R2). Con bitrate objetivo, se
// fuerza para que la suma de tandas de como resultado un archivo final de
// un tamano predecible.
function videoCodecArgs(
  targetVideoBitrateBps: number | null,
  quality: "intermediate" | "final" = "final"
): string[] {
  if (quality === "intermediate") {
    return ["-c:v", "libx264", "-preset", "veryfast", "-crf", `${INTERMEDIATE_CRF}`, ...COLOR_ARGS];
  }
  // Pasada final: ahora es la UNICA que determina la calidad percibida (las
  // intermedias ya salen casi sin perdida, ver INTERMEDIATE_CRF), asi que se
  // justifica pagar un preset mas lento aca -- "veryfast" simplifica
  // bastante la estimacion de movimiento/particion de x264, lo que se nota
  // como falta de detalle en escenas con movimiento incluso a un CRF bajo.
  // "medium" (default de x264) da bastante mas nitidez a cambio de un
  // encode mas lento, y esto corre UNA sola vez por render (no por tanda).
  if (targetVideoBitrateBps === null) {
    // CRF por defecto de libx264 es 23 -- bajado a 20 (mas nitido) ya que
    // R2/Supabase Storage no tienen limite de tamano que cuidar aca.
    return ["-c:v", "libx264", "-preset", FINAL_PRESET, "-crf", "20", ...COLOR_ARGS];
  }
  return [
    "-c:v",
    "libx264",
    "-preset",
    FINAL_PRESET,
    "-b:v",
    `${targetVideoBitrateBps}`,
    "-maxrate",
    `${Math.round(targetVideoBitrateBps * 1.2)}`,
    "-bufsize",
    `${Math.round(targetVideoBitrateBps * 2)}`,
    ...COLOR_ARGS,
  ];
}

function pad(n: number, len: number): string {
  return String(n).padStart(len, "0");
}

function formatSrtTimestamp(totalSeconds: number): string {
  const ms = Math.round(Math.max(0, totalSeconds) * 1000);
  const hours = Math.floor(ms / 3_600_000);
  const minutes = Math.floor((ms % 3_600_000) / 60_000);
  const seconds = Math.floor((ms % 60_000) / 1000);
  const millis = ms % 1000;
  return `${pad(hours, 2)}:${pad(minutes, 2)}:${pad(seconds, 2)},${pad(millis, 3)}`;
}

function buildSrt(segments: TimelineSegmentEntry[]): string {
  return segments
    .map(
      (segment, i) =>
        `${i + 1}\n${formatSrtTimestamp(segment.start)} --> ${formatSrtTimestamp(segment.end)}\n${segment.text.trim()}\n`
    )
    .join("\n");
}

// El filtergraph de ffmpeg (no una shell -- spawn() no pasa por una, asi
// que espacios no son problema) usa `:` como separador de opciones y `'`
// para values literales -- una ruta de Windows como "C:\Users\...\sub.srt"
// rompe el parseo si no se escapa el `:` del drive letter. Se normaliza a
// forward slashes (ffmpeg los acepta en cualquier plataforma) y se envuelve
// en comillas simples.
function escapeForSubtitlesFilter(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/");
  const escaped = normalized.replace(/:/g, "\\:").replace(/'/g, "\\'");
  return `'${escaped}'`;
}

// Subtitulos quemados (segment-level, ver TimelineSegmentEntry) sobre el
// render ya compuesto -- pasada aparte en vez de meterlos en el
// filter_complex de cada tanda/transicion: opera sobre el archivo final ya
// chico (no sobre los clips originales de cada tanda), asi que el costo de
// memoria es bajo, y no hace falta tocar la logica ya delicada de
// buildFfmpegArgsForBatch/assembleBatchesWithTransitions.
function subtitlesFilter(srtPath: string): string {
  // El .ass (palabra por palabra) trae su propio estilo.
  if (srtPath.endsWith(".ass")) return `subtitles=${escapeForSubtitlesFilter(srtPath)}`;
  const style =
    "FontName=Arial,FontSize=22,PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000," +
    "BorderStyle=1,Outline=2,Shadow=0,Alignment=2,MarginV=60";
  return `subtitles=${escapeForSubtitlesFilter(srtPath)}:force_style='${style}'`;
}

// Graficos animados (clips de motion/) debajo y subtitulos arriba, en el
// mismo filtergraph: una sola pasada de encode para los dos. Termina en
// [vout]; los clips entran como inputs a partir de `firstInputIndex`.
function burnGraph(
  sourceLabel: string,
  clips: MotionClip[],
  firstInputIndex: number,
  srtPath: string | null
): { inputArgs: string[]; filter: string } {
  const overlays = motionOverlayGraph(clips, sourceLabel, firstInputIndex);
  const parts = overlays.filter ? [overlays.filter] : [];
  parts.push(`[${overlays.outLabel}]${srtPath ? subtitlesFilter(srtPath) : "null"}[vout]`);
  return { inputArgs: overlays.inputArgs, filter: parts.join(";") };
}

async function burnSubtitles(
  inputPath: string,
  clips: MotionClip[],
  srtPath: string | null,
  targetVideoBitrateBps: number | null,
  outputPath: string,
  onTime?: (seconds: number) => void
): Promise<void> {
  const graph = burnGraph("0:v", clips, 1, srtPath);
  await runFfmpeg(
    [
      "-i",
      inputPath,
      ...graph.inputArgs,
      "-filter_complex",
      graph.filter,
      "-map",
      "[vout]",
      "-map",
      "0:a",
      ...videoCodecArgs(targetVideoBitrateBps),
      "-c:a",
      "copy",
      "-y",
      outputPath,
    ],
    onTime
  );
}

// Composicion real: descarga cada clip de stock y el audio narrado, procesa
// los segmentos EN TANDAS chicas (ver BATCH_SIZE) para mantener acotada la
// memoria de cada ffmpeg sin importar cuantos segmentos tenga el video, y
// al final pega las tandas ya codificadas sin recomprimir (`-c copy`, cero
// perdida de calidad) junto con el audio narrado completo.
// Reparto del progreso del Job durante el render (runRenderPipeline ya lo
// dejo en 10): la mayor parte es el procesamiento por tandas, despues la
// union/encode final (con progreso real de ffmpeg) y la subida.
const PROGRESS_BATCHES_START = 12;
const PROGRESS_BATCHES_END = 75;
const PROGRESS_FINAL_START = 78;
const PROGRESS_FINAL_END = 94;
const PROGRESS_UPLOAD = 96;

async function realRender(
  videoProjectId: string,
  timelineId: string,
  jobId: string | undefined,
  // Graficos animados: solo para admins mientras estan en prueba.
  overlaysAllowed: boolean,
  // Formato documental: estilo del preset (look, subtitulos, sonido).
  documentalStyle: DocumentalStyle | null = null
): Promise<RenderVideoOutput> {
  const progress = (value: number, message: string, force = false) =>
    reportJobProgress(jobId, value, message, { force });
  // Progreso continuo de una pasada de ffmpeg sobre el video entero,
  // repartido entre `from` y `to`.
  const encodeProgress = (from: number, to: number, message: string) => (seconds: number) => {
    const fraction = totalDuration > 0 ? Math.min(1, seconds / totalDuration) : 0;
    void progress(from + fraction * (to - from), `${message} (${Math.round(fraction * 100)}%)`);
  };
  const { data: timeline, error } = await supabase
    .from("timelines")
    .select("content")
    .eq("id", timelineId)
    .single();
  if (error || !timeline) {
    throw new Error("Timeline not found");
  }

  const content = timeline.content as TimelineContent;
  const scenes = (content.scenes ?? []).sort((a, b) => a.order - b.order);
  const segments = flattenSegments(scenes);
  closeGapsBetweenSegments(segments);

  if (segments.length === 0) {
    throw new Error(
      "El timeline no tiene escenas con clips de video asignados todavia (si el proyecto es solo Flow, cargá las imágenes desde la extensión antes de renderizar)"
    );
  }
  if (!content.audio?.storage_key) {
    throw new Error("El timeline no tiene audio narrado todavia");
  }

  const { data: project, error: projectError } = await supabase
    .from("video_projects")
    .select("transitions_enabled, subtitles_enabled, render_quality")
    .eq("id", videoProjectId)
    .single();
  if (projectError) {
    // No se tira el render por esto (transiciones/subtitulos son un extra,
    // no algo bloqueante) pero sin este log el fallo mas comun -- alguna de
    // las migraciones 20260916000000_video_transitions.sql /
    // 20260917000000_video_subtitles.sql no corrida, columna inexistente --
    // queda invisible: el video se genera igual, siempre sin ese extra, sin
    // ningun error visible en la UI.
    console.warn(`[render_video] no se pudo leer transitions_enabled/subtitles_enabled (¿se corrieron las migraciones?): ${projectError.message}`);
  }
  // Documental: corte seco como regla (MaV); el ritmo lo dan los destellos y
  // los cortes de zoom.
  const transitionsEnabled = !documentalStyle && Boolean(project?.transitions_enabled) && segments.length > 1;
  const subtitlesEnabled = Boolean(project?.subtitles_enabled) && (content.segments?.length ?? 0) > 0;

  // Consulta aparte: si la migracion de overlays no se corrio, falla solo
  // esto y el resto de las opciones (transiciones/subtitulos) sigue igual.
  const { data: overlayOptions, error: overlayOptionsError } = await supabase
    .from("video_projects")
    .select("overlays_enabled, overlay_theme")
    .eq("id", videoProjectId)
    .single();
  if (overlayOptionsError) {
    console.warn(`[render_video] no se pudo leer overlays_enabled (¿se corrio la migracion 20261028000000_video_overlays.sql?): ${overlayOptionsError.message}`);
  }
  // En el documental los graficos son parte del formato: siempre prendidos.
  const overlaysOn = documentalStyle ? true : overlaysAllowed && Boolean(overlayOptions?.overlays_enabled);
  if (overlaysOn && !motionCatalog()) {
    console.warn("[render_video] overlays_enabled pero el paquete motion/ no esta instalado -- el video sale sin graficos");
  }
  const contentOverlays =
    overlaysOn && motionCatalog() ? placeOverlays(scenes, supportedOverlayTypes(), documentalStyle ? DOCUMENTAL_DENSITY : undefined) : [];
  // La capa fija de arriba va despues, para que quede encima de los demas.
  // Documental: sin capa fija (igual que la preview).
  const placedOverlays =
    overlaysOn && motionCatalog()
      ? documentalStyle
        ? contentOverlays
        : [
            ...contentOverlays,
            ...placeNavHeaders(contentOverlays, Math.max(0, ...scenes.map((s) => s.end_seconds ?? 0)), {
              ...(await navHeaderContext(videoProjectId)),
              locale: (await getChannelSettingsForProject(videoProjectId)).channel_language,
            }),
          ]
      : [];
  // Planificado: si despues falla el render de los graficos, el video sale
  // igual sin ellos (ver motionClips).
  const burnEnabled = subtitlesEnabled || placedOverlays.length > 0;
  const { quality: renderQuality, size: outputSize } = resolveOutputSize(project?.render_quality);
  assignSegmentDurations(segments, transitionsEnabled);

  const totalDuration = segments[segments.length - 1]!.end;

  // Orden de prioridad de destino: R2 > Cloudinary > Supabase Storage. Solo
  // Cloudinary tiene el limite de 100MB (ver CLOUDINARY_MAX_BYTES) -- R2 y
  // Supabase Storage no, asi que en esos casos se prioriza calidad (CRF por
  // defecto) en vez de forzar un bitrate a mano.
  const r2 = await resolveR2Target();
  const usingR2 = Boolean(r2);

  const cloudinaryProvider = usingR2 ? null : await getActiveProvider("cloudinary");
  const cloudName = cloudinaryProvider?.configuration?.cloud_name as string | undefined;
  const cloudinaryApiKey = cloudinaryProvider?.configuration?.api_key as string | undefined;
  const usingCloudinary = Boolean(cloudinaryProvider?.api_key && cloudName && cloudinaryApiKey);

  const targetVideoBitrateBps = computeTargetVideoBitrateBps(totalDuration, usingCloudinary);
  if (targetVideoBitrateBps !== null) {
    console.log(
      `[render_video] ajustando bitrate de video a ~${Math.round(targetVideoBitrateBps / 1000)}kbps ` +
        `para que el final (${Math.round(totalDuration)}s) entre en el limite de 100MB de Cloudinary`
    );
    if (targetVideoBitrateBps === MIN_VIDEO_BITRATE_BPS) {
      console.warn(
        `[render_video] video muy largo (${Math.round(totalDuration)}s): no entra en 100MB sin bajar del piso de calidad minimo, va a pesar mas de 100MB igual`
      );
    }
  }

  console.log(`[render_video] starting render for project ${videoProjectId} (${segments.length} segmentos, ${renderQuality})`);
  const workDir = await makeWorkDir("skaler-render-");
  try {
    let audioPath = path.join(workDir, "narration.mp3");
    let musicCredit: MusicCredit | undefined;
    let musicCredits: MusicCredit[] = [];
    await progress(PROGRESS_BATCHES_START - 1, "Descargando el audio narrado...", true);
    await downloadTo(content.audio.storage_key, audioPath);
    if (documentalStyle) {
      // Voz + musica con ducking + efectos en la entrada de cada grafico, a -14 LUFS.
      await progress(PROGRESS_BATCHES_START - 1, "Mezclando la voz con la música y los efectos...", true);
      // Una pista por capitulo segun su animo (la misma para el mismo proyecto).
      const plan = await chapterMusicPlan(videoProjectId, totalDuration + 1, documentalStyle.sound.mood);
      const usedTracks = new Set<string>();
      const trackByMood = new Map<string, { path: string; credit: MusicCredit } | null>();
      const musicSegments: MusicSegment[] = [];
      for (const seg of plan) {
        if (!trackByMood.has(seg.mood)) trackByMood.set(seg.mood, await downloadMusic(seg.mood, workDir, videoProjectId, usedTracks));
        const track = trackByMood.get(seg.mood);
        if (track) musicSegments.push({ path: track.path, start: seg.start, end: seg.end });
      }
      musicCredits = [...trackByMood.values()].filter((t): t is { path: string; credit: MusicCredit } => !!t).map((t) => t.credit);
      musicCredit = musicCredits[0];
      const overlayMarks = placedOverlays.map((o) => ({ start: o.start, type: o.spec.type }));
      const serious = isSeriousTopic(content.segments?.map((s) => s.text).join(" ") ?? "");
      const mixPath = path.join(workDir, "mix.flac");
      try {
        await runFfmpeg(
          audioMixArgs({
            voicePath: audioPath,
            music: musicSegments,
            duration: totalDuration + 1,
            sound: documentalStyle.sound,
            sfx: sfxCues(overlayMarks, { serious }),
            stops: musicStops(overlayMarks),
            serious,
            outPath: mixPath,
          })
        );
        audioPath = mixPath;
      } catch (mixError) {
        console.warn("[render_video] no se pudo mezclar musica/efectos, sigo con la voz sola:", mixError);
      }
    }

    // Si hay transiciones y/o subtitulos, esta tanda NO es la ultima pasada
    // de codificacion real (se vuelve a reencodear al unir con xfade y/o al
    // quemar subtitulos) -- se codifica casi sin perdida para no sumar
    // artefactos de compresion que despues la pasada final no puede
    // recuperar (ver INTERMEDIATE_CRF).
    const batchQuality = !transitionsEnabled && !burnEnabled ? "final" : "intermediate";
    const totalBatches = Math.ceil(segments.length / BATCH_SIZE);
    const batchOutputPaths: string[] = [];
    const batchDurations: number[] = [];
    for (let b = 0; b < totalBatches; b++) {
      const batchStart = b * BATCH_SIZE;
      const batchSegments = segments.slice(batchStart, batchStart + BATCH_SIZE);
      await progress(
        PROGRESS_BATCHES_START + (b / totalBatches) * (PROGRESS_BATCHES_END - PROGRESS_BATCHES_START),
        `Procesando escenas: tanda ${b + 1} de ${totalBatches}...`,
        b === 0
      );

      // Descarga solo los clips de ESTA tanda (no todos los del video de
      // entrada) -- con 190+ escenas, bajar todos los clips de una antes de
      // codificar el primer frame es el pico real de uso de disco (peor
      // incluso que las tandas ya codificadas), y en hosting con /tmp chico
      // (ver cleanupFiles arriba) alcanza solo para tirar la instancia.
      // Si falla una descarga, se espera a que terminen las demas de la
      // tanda antes de tirar el error: mapWithConcurrency rechaza con el
      // primer error y las descargas restantes seguian escribiendo en el
      // workDir mientras el `finally` de abajo lo borraba (ENOTEMPTY y
      // archivos huerfanos en disco).
      let downloadError: unknown = null;
      const batchClipPaths = await mapWithConcurrency(batchSegments, DOWNLOAD_CONCURRENCY, async (segment, j) => {
        const i = batchStart + j;
        // La extension real importa: el demuxer "image2" (usado con -loop 1
        // para las imagenes generadas) espera un patron de secuencia tipo
        // %03d cuando el archivo no tiene extension, y falla con "does not
        // contain an image sequence pattern" -- .png/.mp4 alcanza para que
        // ffmpeg detecte el formato solo, sin forzar -f explicito.
        const clipPath = path.join(workDir, segment.isImage ? `segment-${i}.png` : `segment-${i}.mp4`);
        try {
          await downloadTo(segment.storageKey, clipPath);
        } catch (clipError) {
          downloadError ??= clipError;
        }
        return clipPath;
      });
      if (downloadError) throw downloadError;
      // Duracion real de cada clip (documental): para no hacer loop nunca.
      const clipDurations = documentalStyle
        ? await Promise.all(batchSegments.map((segment, j) => (segment.isImage ? Promise.resolve(null) : getAudioDurationSeconds(batchClipPaths[j]!))))
        : [];

      const { inputArgs, filterComplex } = buildFfmpegArgsForBatch(
        batchSegments,
        batchClipPaths,
        transitionsEnabled,
        outputSize,
        documentalStyle ? { style: documentalStyle, firstIndex: batchStart } : null,
        clipDurations
      );
      const batchOutputPath = path.join(workDir, `batch-${b}.mp4`);

      console.log(`[render_video] corriendo ffmpeg (tanda ${b + 1}/${totalBatches}, ${batchSegments.length} segmentos)...`);
      await runFfmpeg([
        ...inputArgs,
        "-filter_complex",
        filterComplex,
        "-map",
        "[outv]",
        ...videoCodecArgs(targetVideoBitrateBps, batchQuality),
        "-y",
        batchOutputPath,
      ]);
      batchOutputPaths.push(batchOutputPath);
      batchDurations.push(batchDuration(batchSegments, transitionsEnabled));

      // Los clips de origen de esta tanda ya quedaron adentro de
      // batchOutputPath -- no hace falta conservarlos en disco.
      await cleanupFiles(batchClipPaths);
    }

    const outputPath = path.join(workDir, "final.mp4");
    // Graficos animados: Remotion en un proceso aparte, todos de una (un
    // solo navegador). Un fallo no tira el video -- sale sin graficos.
    let motionClips: MotionClip[] = [];
    if (placedOverlays.length > 0) {
      console.log(`[render_video] animando ${placedOverlays.length} graficos...`);
      await progress(PROGRESS_BATCHES_END, "Animando los gráficos...", true);
      try {
        motionClips = await renderMotionClips(placedOverlays, {
          width: outputSize.width,
          height: outputSize.height,
          // Paleta del video > del canal > del nicho (lib/niches.ts); sin
          // niches.json, el tema viejo del proyecto.
          theme: (await resolveProjectStyle(videoProjectId))?.theme ?? (overlayOptions?.overlay_theme as string | null | undefined) ?? null,
          locale: numberLocale((await getChannelSettingsForProject(videoProjectId)).channel_language),
          workDir,
          onProgress: (done, total) =>
            void progress(
              PROGRESS_BATCHES_END + (done / total) * (PROGRESS_FINAL_START - PROGRESS_BATCHES_END - 1),
              `Animando los gráficos (${done}/${total})...`
            ),
        });
      } catch (motionError) {
        console.warn("[render_video] no se pudieron animar los graficos, el video sale sin ellos:", motionError);
      }
    }

    // Con graficos animados (formato stock con graficos, solo admins) los
    // subtitulos van palabra por palabra en el acento del canal; si no, los
    // de siempre.
    const wordCaptions = overlaysOn;
    const srtPath = path.join(workDir, wordCaptions ? "subtitles.ass" : "subtitles.srt");
    const writeSrt = async (): Promise<string | null> => {
      if (!subtitlesEnabled) return null;
      const subtitles = wordCaptions
        ? buildWordAss(content.segments!, {
            width: outputSize.width,
            height: outputSize.height,
            accent: (await resolveProjectStyle(videoProjectId))?.theme.accent ?? "#E8B65A",
            ...(documentalStyle ? { documental: documentalStyle.captions } : {}),
            // Bajo graficos que ya escriben la frase no van subtitulos (MaV).
            hideRanges: placedOverlays.filter((o) => CAPTION_HIDING_TYPES.includes(o.spec.type)).map((o) => ({ start: o.start, end: o.end })),
          })
        : buildSrt(content.segments!);
      await writeFile(srtPath, subtitles, "utf-8");
      return srtPath;
    };
    // burnEnabled se decidio antes de animar (calidad de las tandas); si
    // Remotion fallo y no hay subtitulos, no queda nada que quemar y se
    // evita una pasada de encode que no agrega nada.
    const burnNeeded = subtitlesEnabled || motionClips.length > 0;
    const burnFiles = [...(subtitlesEnabled ? [srtPath] : []), ...motionClips.map((c) => c.path)];
    const burnLabel =
      motionClips.length > 0 && subtitlesEnabled ? "gráficos y subtitulos" : motionClips.length > 0 ? "gráficos animados" : "subtitulos";
    // true si los subtitulos ya se quemaron en la pasada de audio (caso con
    // transiciones), para no hacer una pasada extra al final.
    let subtitlesBurned = false;

    if (!transitionsEnabled) {
      // Union final (sin transiciones): las tandas ya estan codificadas con
      // el mismo codec/resolucion/fps, asi que pegarlas con el demuxer
      // "concat" + `-c:v copy` no vuelve a comprimir nada (cero perdida de
      // calidad) -- mucho mas liviano en memoria que un unico ffmpeg
      // gigante. El audio narrado completo se mezcla en este mismo paso.
      const concatListPath = path.join(workDir, "concat-list.txt");
      const concatListContent = batchOutputPaths.map((p) => `file '${p.replace(/\\/g, "/")}'`).join("\n");
      await writeFile(concatListPath, concatListContent);

      console.log(`[render_video] uniendo ${totalBatches} tandas + audio...`);
      await progress(PROGRESS_FINAL_START, "Uniendo las escenas con el audio...", true);
      await runFfmpeg([
        "-f",
        "concat",
        "-safe",
        "0",
        "-i",
        concatListPath,
        "-i",
        audioPath,
        "-map",
        "0:v",
        "-map",
        "1:a",
        "-c:v",
        "copy",
        "-c:a",
        "aac",
        "-b:a",
        `${AUDIO_BITRATE_BPS}`,
        "-shortest",
        "-y",
        outputPath,
      ]);
      await cleanupFiles([...batchOutputPaths, concatListPath]);
    } else {
      // Union final CON transiciones: las tandas se encadenan con fundidos
      // en vez de un corte directo (assembleBatchesWithTransitions) cuando
      // hay mas de una -- si es una sola tanda, ya viene armada con sus
      // fundidos internos (ver buildFfmpegArgsForBatch). Los segmentos ya
      // vienen estirados lo que les come cada fundido (ver
      // assignSegmentDurations), asi que el video dura lo mismo que el
      // audio; el tpad es solo un margen por redondeos de frames, para que
      // `-shortest` nunca corte la narracion.
      // La union con audio (tpad) reencodea igual el video entero, asi que
      // ES la pasada final: si hay subtitulos se queman aca mismo (mismo
      // timeline, despues del tpad) en vez de en una pasada extra aparte
      // -- un re-encode completo menos. Las fusiones del arbol quedan todas
      // como "intermediate" (casi sin perdida).
      const assembledPath =
        totalBatches === 1 ? batchOutputPaths[0]! : path.join(workDir, "assembled.mp4");
      if (totalBatches > 1) {
        console.log(`[render_video] uniendo ${totalBatches} tandas con transiciones (arbol, fan-in ${MERGE_FANIN})...`);
        await progress(PROGRESS_BATCHES_END, "Uniendo las escenas con transiciones...", true);
        await assembleBatchesWithTransitions(batchOutputPaths, batchDurations, targetVideoBitrateBps, workDir, assembledPath, "intermediate");
      }

      const safetyPadSeconds = 1;
      const srt = burnNeeded ? await writeSrt() : null;
      subtitlesBurned = burnNeeded;
      const finalMessage = subtitlesBurned ? `Codificando el video final con ${burnLabel}` : "Codificando el video final";
      const finalPass = (clips: MotionClip[]) => {
        let graph = { inputArgs: [] as string[], filter: `[0:v]tpad=stop_mode=clone:stop_duration=${safetyPadSeconds}[vout]` };
        if (burnNeeded) {
          const burn = burnGraph("padded", clips, 2, srt);
          graph = {
            inputArgs: burn.inputArgs,
            filter: `[0:v]tpad=stop_mode=clone:stop_duration=${safetyPadSeconds}[padded];${burn.filter}`,
          };
        }
        return runFfmpeg([
          "-i",
          assembledPath,
          "-i",
          audioPath,
          ...graph.inputArgs,
          "-filter_complex",
          graph.filter,
          "-map",
          "[vout]",
          "-map",
          "1:a",
          ...videoCodecArgs(targetVideoBitrateBps, "final"),
          "-c:a",
          "aac",
          "-b:a",
          `${AUDIO_BITRATE_BPS}`,
          "-shortest",
          "-y",
          outputPath,
        ], encodeProgress(PROGRESS_FINAL_START, PROGRESS_FINAL_END, finalMessage));
      };

      console.log(`[render_video] agregando audio${subtitlesBurned ? ` + ${burnLabel}` : ""}...`);
      await progress(PROGRESS_FINAL_START, `${finalMessage}...`, true);
      try {
        await finalPass(motionClips);
      } catch (finalError) {
        // Plan B: los clips de motion/ (ProRes con alfa, uno por grafico)
        // son lo unico nuevo en esta pasada -- si algo de eso rompe ffmpeg,
        // se repite sin ellos y el video sale igual, sin graficos.
        if (motionClips.length === 0) throw finalError;
        console.warn("[render_video] la pasada final con graficos fallo, se repite sin ellos:", finalError);
        await finalPass([]);
      }
      // assembledPath ya esta mezclado con audio en outputPath -- no hace
      // falta conservarlo (incluye el caso totalBatches===1, donde
      // assembledPath era la unica tanda).
      await cleanupFiles(subtitlesBurned ? [assembledPath, ...burnFiles] : [assembledPath]);
    }

    let finalOutputPath = outputPath;
    if (burnNeeded && !subtitlesBurned) {
      console.log(
        `[render_video] quemando ${burnLabel} (${motionClips.length} graficos, ${subtitlesEnabled ? content.segments!.length : 0} subtitulos)...`
      );
      const srt = await writeSrt();
      const burnedPath = path.join(workDir, "final-subtitled.mp4");
      await progress(PROGRESS_FINAL_START + 2, `Agregando ${burnLabel}...`, true);
      const burn = (clips: MotionClip[]) =>
        burnSubtitles(
          outputPath,
          clips,
          srt,
          targetVideoBitrateBps,
          burnedPath,
          encodeProgress(PROGRESS_FINAL_START + 2, PROGRESS_FINAL_END, `Agregando ${burnLabel}`)
        );
      let burned = true;
      try {
        await burn(motionClips);
      } catch (burnError) {
        // Plan B (mismo criterio que la pasada con transiciones): sin los
        // graficos; si tampoco hay subtitulos, outputPath ya es el video final.
        if (motionClips.length === 0) throw burnError;
        console.warn("[render_video] no se pudieron superponer los graficos, el video sale sin ellos:", burnError);
        if (srt) await burn([]);
        else burned = false;
      }
      if (burned) {
        finalOutputPath = burnedPath;
        // outputPath (sin overlays/subtitulos) ya quedo quemado en finalOutputPath.
        await cleanupFiles([outputPath, ...burnFiles]);
      } else {
        await cleanupFiles(burnFiles);
      }
    }

    let qc: RenderQc | undefined;
    if (documentalStyle) {
      await progress(PROGRESS_UPLOAD - 1, "Revisando el video final (negro, congelado, volumen)...", true);
      try {
        qc = parseQc(await runFfmpegCapture(["-i", finalOutputPath, ...QC_FILTER_ARGS]));
        if (qc.warnings.length) console.warn(`[render_video] QC: ${qc.warnings.join("; ")}`);
      } catch (qcError) {
        console.warn("[render_video] no se pudo revisar el video final:", qcError);
      }
    }

    console.log(`[render_video] ffmpeg listo, subiendo...`);
    await progress(PROGRESS_UPLOAD, "Subiendo el video...", true);
    let publicUrl: string;
    const version = renderVersion();
    if (r2) {
      publicUrl = await uploadFileToR2(
        finalOutputPath,
        renderKey(videoProjectId, version),
        "video/mp4",
        r2.config,
        r2.secretAccessKey
      );
    } else if (usingCloudinary && cloudName && cloudinaryApiKey && cloudinaryProvider?.api_key) {
      publicUrl = await uploadRenderToCloudinary(videoProjectId, finalOutputPath, cloudName, cloudinaryApiKey, cloudinaryProvider.api_key, version);
    } else {
      const outputBuffer = await readFile(finalOutputPath);
      publicUrl = await uploadRenderToSupabase(videoProjectId, outputBuffer, version);
    }
    console.log(`[render_video] listo: ${publicUrl}`);

    return {
      storage_key: publicUrl,
      duration_seconds: Math.round(totalDuration),
      ...(qc ? { qc } : {}),
      ...(musicCredit ? { music: musicCredit } : {}),
      ...(musicCredits.length > 1 ? { music_tracks: musicCredits } : {}),
    };
  } finally {
    // En Windows, rm() a veces tira ENOTEMPTY porque el OS todavia no
    // solto un archivo que uso ffmpeg (visto en produccion) -- si esto
    // pasa DESPUES de un render+upload exitoso, tirar el error ac aca
    // pisaba el resultado bueno y hacia parecer que todo el render fallo.
    // Es solo limpieza de un temp dir, no vale la pena que tumbe un
    // resultado que ya se genero bien.
    try {
      await rm(workDir, { recursive: true, force: true });
    } catch (cleanupError) {
      console.warn(`[render_video] no se pudo limpiar ${workDir}:`, cleanupError);
    }
  }
}

// Formato todo animado: no hay clips que unir, Remotion dibuja cada cuadro del
// video desde el plan del director de escenas, con la voz adentro.
async function renderAnimated(videoProjectId: string, timelineId: string, jobId: string | undefined): Promise<RenderVideoOutput> {
  const [{ data: project, error: projectError }, { data: timeline, error: timelineError }] = await Promise.all([
    supabase.from("video_projects").select("animated_plan, render_quality").eq("id", videoProjectId).single(),
    supabase.from("timelines").select("content").eq("id", timelineId).single(),
  ]);
  if (projectError || timelineError) throw new Error((projectError ?? timelineError)!.message);
  const plan = project.animated_plan as { scenes: unknown[]; nav: unknown[]; components?: unknown; captions?: unknown; durationSeconds: number } | null;
  if (!plan) throw new Error("El proyecto no tiene plan de escenas: generá el video de nuevo.");
  const audioSrc = (timeline.content as TimelineContent | null)?.audio?.storage_key;
  if (!audioSrc) throw new Error("El timeline no tiene audio narrado");

  const { size } = resolveOutputSize(project.render_quality);
  const style = await resolveProjectStyle(videoProjectId);
  const channelLanguage = (await getChannelSettingsForProject(videoProjectId)).channel_language;
  const r2 = await resolveR2Target();
  const workDir = await makeWorkDir("skaler-animated-");
  try {
    const outPath = path.join(workDir, "animated.mp4");
    let lastReported = -1;
    await renderAnimatedVideo(
      {
        scenes: plan.scenes,
        components: plan.components,
        nav: plan.nav,
        // Formato documental: subtitulos palabra por palabra dentro del video.
        ...(plan.captions ? { captions: plan.captions } : {}),
        durationSeconds: plan.durationSeconds,
        ...(style ? { theme: style.theme } : {}),
        locale: numberLocale(channelLanguage),
        audioSrc,
      },
      {
        outPath,
        scale: size.height / 1080,
        workDir,
        onProgress: (percent) => {
          if (!jobId || percent === lastReported) return;
          lastReported = percent;
          reportJobProgress(jobId, 10 + Math.round(percent * 0.8), `Dibujando el video (${percent}%)...`);
        },
      }
    );
    if (jobId) await reportJobProgress(jobId, 92, "Subiendo el video...", { force: true });
    const version = renderVersion();
    const publicUrl = r2
      ? await uploadFileToR2(outPath, renderKey(videoProjectId, version), "video/mp4", r2.config, r2.secretAccessKey)
      : await uploadRenderToSupabase(videoProjectId, await readFile(outPath), version);
    return { storage_key: publicUrl, duration_seconds: Math.round(plan.durationSeconds) };
  } finally {
    try {
      await rm(workDir, { recursive: true, force: true });
    } catch (cleanupError) {
      console.warn(`[render_video] no se pudo limpiar ${workDir}:`, cleanupError);
    }
  }
}

// Composicion final (FFmpeg): une clips + audio + overlays ya renderizados
// segun el Timeline. Es el ultimo paso del pipeline (Etapa 12).
// Audio de la PREVIEW del documental: la misma mezcla que el render (voz +
// musica por capitulo con ducking + efectos + silencios en cifras), sin la
// imagen. Se guarda como asset AUDIO kind "preview_mix" y el reproductor de
// la revision lo pasa en vez de la voz sola. No toca el timeline ni el audio
// narrado (el render sigue mezclando desde la narracion).
export async function buildPreviewMix(videoProjectId: string): Promise<string | null> {
  const [{ data: project }, { data: timeline }] = await Promise.all([
    supabase.from("video_projects").select("video_style").eq("id", videoProjectId).single(),
    supabase.from("timelines").select("content").eq("video_project_id", videoProjectId).order("created_at", { ascending: false }).limit(1).maybeSingle(),
  ]);
  const content = timeline?.content as TimelineContent | undefined;
  if (!content?.audio?.storage_key) return null;
  const style = getDocumentalStyle((project as { video_style?: string | null } | null)?.video_style ?? null);
  const scenes = (content.scenes ?? []).sort((a, b) => a.order - b.order);
  const total = Math.max(0, ...scenes.map((s) => s.end_seconds ?? 0));
  if (!total) return null;
  const placed = placeOverlays(scenes, undefined, DOCUMENTAL_DENSITY);
  const marks = placed.map((o) => ({ start: o.start, type: o.spec.type }));
  const workDir = await makeWorkDir("skaler-preview-mix-");
  try {
    const voicePath = path.join(workDir, "narration.mp3");
    await downloadTo(content.audio.storage_key, voicePath);
    const plan = await chapterMusicPlan(videoProjectId, total + 1, style.sound.mood);
    const usedTracks = new Set<string>();
    const trackByMood = new Map<string, { path: string; credit: MusicCredit } | null>();
    const music: MusicSegment[] = [];
    for (const seg of plan) {
      if (!trackByMood.has(seg.mood)) trackByMood.set(seg.mood, await downloadMusic(seg.mood, workDir, videoProjectId, usedTracks));
      const track = trackByMood.get(seg.mood);
      if (track) music.push({ path: track.path, start: seg.start, end: seg.end });
    }
    const serious = isSeriousTopic(content.segments?.map((s) => s.text).join(" ") ?? "");
    const flac = path.join(workDir, "mix.flac");
    await runFfmpeg(audioMixArgs({ voicePath, music, duration: total + 1, sound: style.sound, sfx: sfxCues(marks, { serious }), stops: musicStops(marks), serious, outPath: flac }));
    const mp3 = path.join(workDir, "preview-mix.mp3");
    await runFfmpeg(["-y", "-i", flac, "-c:a", "libmp3lame", "-b:a", "160k", mp3]);
    const url = await uploadPublicFile({ bucket: "scene-uploads", r2Prefix: "skaler-media", path: `${videoProjectId}/preview-mix-${Date.now()}.mp3`, contentType: "audio/mpeg", body: mp3 });
    await supabase.from("assets").delete().eq("video_project_id", videoProjectId).eq("type", "AUDIO").contains("metadata", { kind: "preview_mix" });
    const { error } = await supabase.from("assets").insert({
      video_project_id: videoProjectId,
      scene_id: null,
      type: "AUDIO",
      storage_key: url,
      metadata: { kind: "preview_mix", duration_seconds: total, music: [...trackByMood.values()].filter(Boolean).map((t) => t!.credit) },
    });
    if (error) throw new Error(error.message);
    return url;
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export const renderVideoTool: ToolDefinition<RenderVideoInput, RenderVideoOutput> = {
  name: "render_video",
  description:
    "Compone el video final (clips + audio + overlays + subtitulos opcionales) a partir del Timeline resuelto.",
  parameters: {
    type: "object",
    properties: {
      video_project_id: { type: "string", description: "UUID del proyecto" },
      timeline_id: { type: "string", description: "UUID del timeline resuelto" },
    },
    required: ["video_project_id", "timeline_id"],
  },
  async execute({ video_project_id, timeline_id }, ctx) {
    const project = await getOwnedProject(video_project_id, ctx.userId);
    if (!project) {
      throw new Error("Project not found");
    }

    const provider = await getActiveProvider("ffmpeg");
    if (!provider?.is_active) {
      if (isMockMode()) {
        return mockRender(video_project_id, timeline_id);
      }
      throw new ProviderNotConfiguredError("render_video");
    }
    const { data: formatRow } = await supabase
      .from("video_projects")
      .select("video_format")
      .eq("id", video_project_id)
      .maybeSingle();
    if (effectiveFormat(formatRow?.video_format, ctx.userId) === "animated") {
      return renderAnimated(video_project_id, timeline_id, ctx.jobId);
    }
    const format = effectiveFormat(formatRow?.video_format, ctx.userId);
    if (format === "documental") {
      const { data: styleRow } = await supabase.from("video_projects").select("video_style").eq("id", video_project_id).maybeSingle();
      return realRender(video_project_id, timeline_id, ctx.jobId, true, getDocumentalStyle(styleRow?.video_style));
    }
    return realRender(video_project_id, timeline_id, ctx.jobId, isAdmin(ctx.userId));
  },
};
