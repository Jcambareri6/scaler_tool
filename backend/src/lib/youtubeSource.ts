import { spawn } from "node:child_process";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import tls from "node:tls";
import { copyFile, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { uploadPublicFile } from "./storage.js";
import type { VisualCandidate } from "./documentalSources.js";
import { ffmpegForNetwork } from "./ffmpegBin.js";
import { fetchWithTimeout } from "./http.js";
import { anotarTramo, frenoYoutube, limpiar, sheetSlots, ytdlpSlots } from "./youtubeGuard.js";
import { cachedSearch, storeSearch } from "./documentalCache.js";
import { apifyEnabled, apifyFileIfCached, apifyLink, apifyVideoFile, forgetApifyLink } from "./apifyYoutube.js";

// METRAJE DE YOUTUBE (como MaV, youtubePlano.js): busqueda con yt-dlp, el
// juez elige por miniatura + titulo, y recien ahi se baja SOLO un tramo del
// video (sin audio), se revisa con cuadros reales y se sube a R2.
//
// RIESGO LEGAL: es material con copyright y sin licencia verificada. Queda
// APAGADO salvo DOCUMENTAL_YOUTUBE=on (local, para probar). No habilitar en
// produccion sin resolver el tema de derechos.

// ffmpeg que puede leer de la red (en el worker, el de Debian: ver lib/ffmpegBin.ts).
const ffmpegPath = ffmpegForNetwork;

const YTDLP = process.env.YTDLP_PATH?.trim() || "yt-dlp";
const GOOGLEVIDEO_IDLE_MS = 10_000;
// YouTube bloquea las IPs de datacenter (el worker de Hetzner): con un proxy
// residencial (ej: http://usuario:clave@pr.oxylabs.io:7777) la busqueda y la
// descarga salen por IPs de hogares. Sin la variable, conexion directa.
// Una SESION es una IP fija del proxy residencial durante unos minutos:
// `{session}` en YTDLP_PROXY se reemplaza por un id nuevo (Oxylabs:
// customer-USER-cc-US-sessid-{session}-sesstime-10). Sin `{session}`, la URL
// tal cual (rotativa o de una sola IP).
export function proxyForSession(session = newSession()): string | null {
  const proxy = process.env.YTDLP_PROXY?.trim();
  if (!proxy) return null;
  return proxy.replace(/\{session\}/g, session);
}

function newSession(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

function proxyArgs(): string[] {
  const proxy = proxyForSession();
  return proxy ? ["--proxy", proxy] : [];
}

// ---------- Rele local: ffmpeg no puede salir por el proxy ----------
// ffmpeg no logra bajar https a traves de un proxy (prueba en el worker: "End
// of file" con -http_proxy o la variable de entorno, mientras curl por el
// mismo proxy da 200). Entonces ffmpeg lee de un servidor local que baja por
// el proxy SOLO los bytes que ffmpeg pide (Range): se baja el tramo, no el
// video entero. La URL de googlevideo esta atada a la IP que la pidio, asi que
// el rele usa la MISMA sesion que yt-dlp.

function tunnel(proxyUrl: string, host: string): Promise<tls.TLSSocket> {
  const p = new URL(proxyUrl);
  const auth = p.username ? `Basic ${Buffer.from(`${decodeURIComponent(p.username)}:${decodeURIComponent(p.password)}`).toString("base64")}` : undefined;
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: p.hostname,
      port: Number(p.port || 80),
      method: "CONNECT",
      path: `${host}:443`,
      headers: { Host: `${host}:443`, ...(auth ? { "Proxy-Authorization": auth } : {}) },
      timeout: 30_000,
    });
    req.on("connect", (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`proxy CONNECT ${res.statusCode}`));
        return;
      }
      const secure = tls.connect({ socket, servername: host }, () => resolve(secure));
      secure.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error("proxy CONNECT sin respuesta")));
    req.on("error", reject);
    req.end();
  });
}

// Levanta el rele en 127.0.0.1 (puerto libre) para una URL directa. Cada pedido
// de ffmpeg abre su tunel y reenvia el Range. Devuelve la URL local y el cierre.
export async function startRelay(directUrl: string, proxyUrl: string): Promise<{ url: string; close: () => Promise<void> }> {
  const target = new URL(directUrl);
  const server = http.createServer((req, res) => {
    tunnel(proxyUrl, target.hostname)
      .then((socket) => {
        const upstream = https.request(
          {
            host: target.hostname,
            path: target.pathname + target.search,
            method: req.method === "HEAD" ? "HEAD" : "GET",
            headers: { ...(req.headers.range ? { Range: req.headers.range } : {}), "User-Agent": "Mozilla/5.0" },
            createConnection: () => socket,
            // Sin bytes 10 s: se corta (MaV: 8 s). Antes 60 s por IP lenta.
            timeout: GOOGLEVIDEO_IDLE_MS,
          },
          (up) => {
            res.writeHead(up.statusCode ?? 502, {
              ...(up.headers["content-type"] ? { "Content-Type": up.headers["content-type"] } : {}),
              ...(up.headers["content-length"] ? { "Content-Length": up.headers["content-length"] } : {}),
              ...(up.headers["content-range"] ? { "Content-Range": up.headers["content-range"] } : {}),
              "Accept-Ranges": "bytes",
            });
            up.pipe(res);
          }
        );
        upstream.on("timeout", () => upstream.destroy(new Error("googlevideo sin respuesta")));
        upstream.on("error", () => res.destroy());
        res.on("close", () => upstream.destroy());
        upstream.end();
      })
      .catch(() => {
        res.writeHead(502);
        res.end();
      });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/video.mp4`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

// Tramo por el proxy: hasta 3 sesiones (IPs). En cada una, yt-dlp pide la URL
// directa del formato (si YouTube pide confirmar que no es un bot, otra IP) y
// ffmpeg corta el tramo leyendo del rele.
async function downloadSectionViaRelay(url: string, start: number, length: number, out: string): Promise<void> {
  if (!ffmpegPath) throw new Error("ffmpeg no resolvio el binario");
  let lastError: Error | null = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const proxy = proxyForSession()!;
    let direct: string;
    try {
      const got = await run(YTDLP, [url, "-g", "-f", "bv*[height<=720][ext=mp4][protocol=https]/bv*[height<=720][protocol=https]", "--no-warnings", "--no-playlist", "--proxy", proxy], 90_000);
      direct = got.trim().split(/\r?\n/)[0] ?? "";
      if (!/^https:\/\//.test(direct)) throw new Error("yt-dlp no devolvio la URL directa");
    } catch (err) {
      lastError = err as Error;
      // Bot check o error de red: otra IP. Otro error (video privado...): no insistir.
      if (/Sign in to confirm|HTTP Error|timed out|tardo mas|Unable to download|proxy/i.test(lastError.message)) continue;
      throw lastError;
    }
    const relay = await startRelay(direct, proxy);
    try {
      await run(ffmpegPath, ["-y", "-hide_banner", "-loglevel", "error", "-ss", start.toFixed(2), "-i", relay.url, "-t", length.toFixed(2), "-an", "-c", "copy", "-movflags", "+faststart", out], 90_000);
      const info = await stat(out);
      if (info.size >= 50_000) return;
      lastError = new Error("el tramo bajado esta vacio");
    } catch (err) {
      lastError = err as Error;
    } finally {
      await relay.close();
    }
  }
  throw lastError ?? new Error("no se pudo bajar el tramo por el proxy");
}

// ---------- Hoja de cuadros (MaV: youtube_plano_escaneo, 16 cuadros) ----------
// El juez elegia YouTube por la MINIATURA (la tapa, con titulos y montajes
// que el video no tiene) y rechazaba videos utiles por "texto quemado". Ahora
// ve 16 cuadros REALES repartidos en el video, en una hoja de 4x4, y dice cual
// muestra lo que dice la voz: el tramo se baja desde ese cuadro.
export const SHEET_FRAMES = 16;
export function sheetTimes(total: number): number[] {
  const from = total < 60 ? 1 : Math.min(30, Math.max(10, total * 0.06));
  const to = Math.max(from + 1, total * 0.95);
  return Array.from({ length: SHEET_FRAMES }, (_, i) => from + ((to - from) * i) / (SHEET_FRAMES - 1));
}

// URL directa de un video chico (360p) para leer cuadros sueltos con ffmpeg.
// Con proxy: por el rele (ffmpeg no sale por el proxy), hasta 3 IPs.
async function lowResSource(url: string): Promise<{ url: string; close: () => Promise<void> }> {
  const format = "bv*[height<=360][ext=mp4][protocol=https]/bv*[height<=480][protocol=https]/worst[protocol=https]";
  const proxyOn = !!process.env.YTDLP_PROXY?.trim();
  let lastError: Error | null = null;
  for (let attempt = 0; attempt < (proxyOn ? 3 : 1); attempt++) {
    const proxy = proxyOn ? proxyForSession()! : null;
    try {
      const got = await run(YTDLP, [url, "-g", "-f", format, "--no-warnings", "--no-playlist", ...(proxy ? ["--proxy", proxy] : [])], 90_000);
      const direct = got.trim().split(/\r?\n/)[0] ?? "";
      if (!/^https:\/\//.test(direct)) throw new Error("yt-dlp no devolvio la URL directa");
      if (!proxy) return { url: direct, close: async () => undefined };
      const relay = await startRelay(direct, proxy);
      return { url: relay.url, close: () => relay.close() };
    } catch (err) {
      lastError = err as Error;
      if (!/Sign in to confirm|HTTP Error|timed out|tardo mas|Unable to download|proxy/i.test(lastError.message)) break;
    }
  }
  throw lastError ?? new Error("sin URL directa");
}

// ---------- Hoja rapida (sin bajar el video) ----------
// El juez de cada plano miraba los videos de YouTube con la hoja de 16
// cuadros, y para eso Apify bajaba el video ENTERO (50-600 MB) de cada
// candidato, de a 4: un documental de 29 min iba a 1,7 planos por minuto y
// los planos se quedaban sin tiempo esperando la fila (20/11/2026). YouTube
// publica 3 cuadros reales de cada video (hq1/hq2/hq3.jpg, al ~25/50/75 %):
// se bajan en el acto, sin Apify ni bloqueo de bot. Solo el video ELEGIDO se
// baja (el tramo), y ese tramo lo vuelve a revisar el juez con cuadros reales.
// La biblioteca sigue con la hoja completa (pocos videos, una sola vez).
const QUICK_FRACTIONS = [0.25, 0.5, 0.75];

export async function youtubeQuickSheet(candidate: VisualCandidate, workDir: string, key: string): Promise<{ path: string; times: number[] } | null> {
  if (!ffmpegPath) return null;
  const total = candidate.video_seconds ?? candidate.duration_seconds;
  if (!total || total < 8 || !/^[\w-]{11}$/.test(candidate.external_id)) return null;
  const frames = await Promise.all(
    QUICK_FRACTIONS.map(async (fraction, k) => {
      const file = path.join(workDir, `${key}-q${k + 1}.jpg`);
      try {
        const res = await fetchWithTimeout(`https://i.ytimg.com/vi/${candidate.external_id}/hq${k + 1}.jpg`, {}, 15_000);
        if (!res.ok) return null;
        const body = Buffer.from(await res.arrayBuffer());
        if (body.length < 1500) return null;
        await writeFile(file, body);
        return { file, t: total * fraction };
      } catch {
        return null;
      }
    })
  );
  const ok = frames.filter((f): f is { file: string; t: number } => f !== null);
  if (ok.length < 2) return null;
  const out = path.join(workDir, `${key}-hoja.jpg`);
  // Los hq1-3 vienen en 4:3 con franjas negras (video 16:9 adentro): se recortan.
  const scaled = ok.map((_, i) => `[${i}:v]crop=iw:trunc(iw*9/32)*2,scale=480:270[v${i}]`).join(";");
  const filter = `${scaled};${ok.map((_, i) => `[v${i}]`).join("")}hstack=inputs=${ok.length}`;
  try {
    await run(ffmpegPath, ["-y", "-hide_banner", "-loglevel", "error", ...ok.flatMap((f) => ["-i", f.file]), "-filter_complex", filter, "-frames:v", "1", "-q:v", "4", out], 30_000);
  } finally {
    await Promise.all(ok.map((f) => rm(f.file, { force: true }))).catch(() => undefined);
  }
  return { path: out, times: ok.map((f) => f.t) };
}

// ---------- Hoja por pedazos (storyboard) ----------
// YouTube publica la tira de miniaturas del reproductor ("storyboard"): un
// cuadro real cada 1-10 s, en hojas de 5x5 o 10x10 que pesan unos KB. Con 16 de
// esos cuadros se arma la misma hoja de 4x4 de la biblioteca SIN bajar el video
// (San Juan, 30/11/2026: 61 de los 130 minutos fueron bajar videos enteros).
// Los cuadros son chicos (160x90): no se lee un texto; el tramo elegido se
// vuelve a juzgar con cuadros reales.
interface Storyboard {
  width: number;
  height: number;
  rows: number;
  columns: number;
  fps: number;
  fragments: { url: string; duration?: number }[];
}

// En que hoja y en que celda esta el segundo `t`.
export function storyboardCell(sb: Pick<Storyboard, "rows" | "columns" | "fps">, t: number): { fragment: number; row: number; col: number } {
  const index = Math.max(0, Math.floor(t * sb.fps));
  const per = sb.rows * sb.columns;
  const cell = index % per;
  return { fragment: Math.floor(index / per), row: Math.floor(cell / sb.columns), col: cell % sb.columns };
}

export async function youtubeStoryboardSheet(candidate: VisualCandidate, workDir: string, key: string): Promise<{ path: string; times: number[] } | null> {
  if (!ffmpegPath) return null;
  const total = candidate.video_seconds ?? candidate.duration_seconds;
  if (!total || total < 8) return null;
  const raw = await frenoYoutube.correr(() => run(YTDLP, [candidate.url, "-J", "--no-warnings", "--no-playlist", ...proxyArgs()], 60_000));
  const formats = (JSON.parse(raw) as { formats?: (Storyboard & { format_id?: string })[] }).formats ?? [];
  const sb = formats
    .filter((f) => /^sb\d/.test(f.format_id ?? "") && f.fragments?.length && f.rows && f.columns && f.fps && f.width >= 80)
    .sort((a, b) => b.width - a.width)[0];
  if (!sb) return null;
  const cells = sheetTimes(total).map((t) => ({ t, ...storyboardCell(sb, t) })).filter((c) => c.fragment < sb.fragments.length);
  const files = new Map<number, string>();
  await Promise.all(
    [...new Set(cells.map((c) => c.fragment))].map(async (n) => {
      const res = await fetchWithTimeout(sb.fragments[n]!.url, {}, 20_000).catch(() => null);
      if (!res?.ok) return;
      const file = path.join(workDir, `${key}-sb${n}.jpg`);
      await writeFile(file, Buffer.from(await res.arrayBuffer()));
      files.set(n, file);
    })
  );
  const frames: { file: string; t: number }[] = [];
  try {
    for (const c of cells) {
      const src = files.get(c.fragment);
      if (!src) continue;
      const file = path.join(workDir, `${key}-f${String(frames.length + 1).padStart(2, "0")}.jpg`);
      const ok = await run(ffmpegPath, ["-y", "-hide_banner", "-loglevel", "error", "-i", src, "-vf", `crop=${sb.width}:${sb.height}:${c.col * sb.width}:${c.row * sb.height},scale=320:180:flags=lanczos`, "-frames:v", "1", "-q:v", "4", file], 20_000)
        .then(() => stat(file))
        .then((i) => i.size > 700)
        .catch(() => false);
      // La ultima hoja puede tener celdas vacias: el recorte falla y se saltea.
      if (ok) frames.push({ file, t: c.t });
    }
    if (frames.length < SHEET_FRAMES / 2) return null;
    const out = path.join(workDir, `${key}-hoja.jpg`);
    await run(ffmpegPath, ["-y", "-hide_banner", "-loglevel", "error", "-start_number", "1", "-i", path.join(workDir, `${key}-f%02d.jpg`), "-vf", "tile=4x4", "-frames:v", "1", "-q:v", "4", out], 60_000);
    return { path: out, times: frames.map((f) => f.t) };
  } finally {
    await Promise.all([...files.values(), ...frames.map((f) => f.file)].map((f) => rm(f, { force: true }).catch(() => undefined)));
  }
}

// Fuente de la hoja: el video entero bajado por Apify (lib/apifyYoutube.ts) o,
// si no esta o falla, la URL directa de 360p por yt-dlp (proxy o directo).
// La hoja NO lee por pedazos del enlace de Apify: son 16 momentos (16
// aperturas) y el enlace se abre hasta 3 veces; ademas el archivo entero
// despues sirve para los tramos de ese video sin pedir nada mas.
async function sheetSource(candidate: VisualCandidate, total: number): Promise<{ url: string; close: () => Promise<void> }> {
  if (await apifyEnabled()) {
    try {
      const file = await apifyVideoFile(candidate.url, total);
      return { url: file, close: async () => undefined };
    } catch (err) {
      console.warn(`[youtube] apify fallo en la hoja de ${candidate.external_id}: ${(err as Error).message}; sigue por yt-dlp`);
    }
  }
  return frenoYoutube.correr(() => lowResSource(candidate.url));
}

export async function youtubeContactSheet(candidate: VisualCandidate, workDir: string, key: string): Promise<{ path: string; times: number[] } | null> {
  if (!ffmpegPath) return null;
  const total = candidate.video_seconds ?? candidate.duration_seconds;
  if (!total || total < 8) return null;
  const times = sheetTimes(total);
  const source = await sheetSource(candidate, total);
  try {
    const frames = await Promise.all(
      times.map(async (t, k) => {
        const file = path.join(workDir, `${key}-c${String(k).padStart(2, "0")}.jpg`);
        try {
          await sheetSlots.con(() => run(
            ffmpegPath,
            ["-y", "-hide_banner", "-loglevel", "error", "-ss", t.toFixed(2), "-i", source.url, "-frames:v", "1",
              "-vf", "scale=320:180:force_original_aspect_ratio=decrease,pad=320:180:(ow-iw)/2:(oh-ih)/2", "-q:v", "5", file],
            45_000
          ));
          return (await stat(file)).size > 1500 ? { file, t } : null;
        } catch {
          return null;
        }
      })
    );
    const ok = frames.filter((f): f is { file: string; t: number } => f !== null);
    if (ok.length < SHEET_FRAMES / 2) return null;
    // Renombrados en orden para el patron de ffmpeg (los que fallaron no dejan hueco).
    const seq = path.join(workDir, `${key}-s%02d.jpg`);
    await Promise.all(ok.map((f, i) => copyFile(f.file, seq.replace("%02d", String(i + 1).padStart(2, "0")))));
    const out = path.join(workDir, `${key}-hoja.jpg`);
    await run(ffmpegPath, ["-y", "-hide_banner", "-loglevel", "error", "-start_number", "1", "-i", seq, "-vf", "tile=4x4", "-frames:v", "1", "-q:v", "4", out], 60_000);
    await Promise.all(ok.flatMap((f, i) => [rm(f.file, { force: true }), rm(seq.replace("%02d", String(i + 1).padStart(2, "0")), { force: true })])).catch(() => undefined);
    return { path: out, times: ok.map((f) => f.t) };
  } finally {
    await source.close().catch(() => undefined);
  }
}

const SEARCH_RESULTS = 8;
const MAX_VIDEO_SECONDS = 3 * 60 * 60;
// MaV: 60 s a 3 h (menos de un minuto: shorts, clips sueltos).
const MIN_VIDEO_SECONDS = 60;
// Canales de charla (MaV: CANAL_CHARLA): podcasts, programas de plato, vlogs.
export const BLOCKED_CHANNEL = /\b(podcast|clips|highlights|show|talks?|radio|interviews?|entrevistas?|v?logs?|vlogger|live|studio|tertulia|charlas?|reacts?|reacciones)\b/i;

// Lo que MaV descarta por titulo: reacciones, recopilaciones, podcasts,
// shorts, directos, gameplay, memes, "stock footage" y videos hechos con IA.
// Mas peliculas, ficcion, simulaciones y videos de fans: en la prueba del
// Titanic entraron escenas de la pelicula de 1997 y un simulador.
export const BLOCKED_TITLE =
  /\b(react(ion|s|ing)?|reaccion|compilation|recopilaci[oó]n|podcast|#?shorts?|live|en vivo|directo|stream|gameplay|let'?s play|meme|stock footage|ai generated|generad[oa] con ia|midjourney|sora|tiktok|movie|film scene|scene|escena|trailer|tr[aá]iler|1997|cameron|dicaprio|winslet|hollywood|pel[ií]cula|series|episode|cgi|3d|animation|animated|animaci[oó]n|cartoon|simulat\w*|simulador|sandbox|game|juego|roblox|minecraft|remix|music video|amv|edit|fan ?made|tribute|lyrics|legend goes on|v?logs?|vlogger|vlogging|selfie|storytime|q ?& ?a|preguntas y respuestas|unboxing|my trip|our trip|mi viaje|nuestro viaje|day in the life|un d[ií]a (en|conmigo)|ven conmigo|come with me|conmigo|mysteries|misterios?|hidden|shutterstock|getty ?images|alamy|pond5|storyblocks|istock|dreamstime|watermark|marca de agua)\b/i;
// Videos de vloggers y con marca de agua NUNCA entran (regla del cliente,
// 17/11/2026): por titulo antes del juez, y despues el juez y el QA contestan
// "camara" y "marca" por separado y el codigo descarta (visualJudge, qaFinal).

// yt-dlp al dia (MaV lo actualiza a diario): YouTube cambia sus controles y
// una version vieja queda bloqueada. Al arrancar el worker y cada 24 h.
export async function updateYtDlp(): Promise<void> {
  try {
    const out = await runNow(YTDLP, ["-U"], 120_000);
    console.log(`[youtube] yt-dlp: ${out.trim().split(/\r?\n/).pop() ?? "ok"}`);
  } catch (err) {
    console.warn(`[youtube] no se pudo actualizar yt-dlp: ${limpiar((err as Error).message).slice(0, 200)}`);
  }
}

export function youtubeEnabled(): boolean {
  return process.env.DOCUMENTAL_YOUTUBE?.trim().toLowerCase() === "on";
}

function run(cmd: string, args: string[], timeoutMs: number): Promise<string> {
  // yt-dlp: de a YT_PARALELO a la vez en todo el proceso.
  // Con --socket-timeout: una conexion colgada no se lleva todo el timeout.
  if (cmd === YTDLP) {
    const net = args.includes("-U") ? [] : ["--socket-timeout", "15", "--retries", "2"];
    return ytdlpSlots.con(() => runNow(cmd, [...args, ...net], timeoutMs));
  }
  return runNow(cmd, args, timeoutMs);
}

function runNow(cmd: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { windowsHide: true });
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      proc.kill("SIGKILL");
      reject(new Error(`${path.basename(cmd)} tardo mas de ${Math.round(timeoutMs / 1000)} s`));
    }, timeoutMs);
    proc.stdout.on("data", (c) => (out += c.toString()));
    proc.stderr.on("data", (c) => (err += c.toString()));
    proc.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    proc.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      // Sin la clave del proxy: el mensaje termina en los logs y en la base.
      else reject(new Error(limpiar(`${path.basename(cmd)} ${code}: ${err.slice(-300)}`)));
    });
  });
}

interface FlatEntry {
  id?: string;
  title?: string;
  duration?: number;
  channel?: string;
  uploader?: string;
  live_status?: string;
}

// Puntaje de un resultado (MaV: puntuarCandidato), SIN el premio a noticieros
// y canales oficiales (son los que reclaman con Content ID):
// - el titulo nombra lo que se busca (el lugar, el sujeto): la senal mas fuerte
//   de que el video es de ahi y no de otro lugar parecido;
// - toma aerea, drone, 4K, footage, recorrido: material limpio sin gente a camara;
// - 2 a 30 min (reportajes y vuelos); listas y recopilaciones abajo.
const CLEAN_FOOTAGE = /\b(drone|dron|a[eé]reo|aerial|4k|footage|imagenes|im[aá]genes|recorrido|descenso|bajada|vuelo|timelapse|archivo|archive|hist[oó]ric[oa]s?|1[89]\d0s)\b/i;
const LIST_TITLE = /\b(top ?\d+|los \d+|best of|lo mejor de|ranking|curiosidades|datos curiosos|you won'?t believe|no creer[aá]s)\b/i;
export function rankYouTube<T extends { title?: string; duration?: number }>(entries: T[], query: string): T[] {
  const plain = (s: string) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
  const terms = [...new Set(plain(query).split(/[^a-z0-9]+/).filter((w) => w.length >= 4))];
  const score = (e: T) => {
    const title = plain(e.title ?? "");
    const named = terms.filter((w) => title.includes(w)).length;
    const d = e.duration ?? 0;
    return Math.min(named, 3) * 0.7 + (CLEAN_FOOTAGE.test(e.title ?? "") ? 0.5 : 0) + (d >= 120 && d <= 1800 ? 0.6 : 0) - (LIST_TITLE.test(e.title ?? "") ? 1 : 0);
  };
  return entries
    .map((e, i) => ({ e, i, s: score(e) }))
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .map((x) => x.e);
}

// Busquedas en curso: si dos planos (o la busqueda adelantada) piden la misma
// a la vez, comparten un solo yt-dlp.
const inflight = new Map<string, Promise<VisualCandidate[]>>();

export function searchYouTubeVideos(query: string): Promise<VisualCandidate[]> {
  const running = inflight.get(query);
  if (running) return running;
  const p = (async () => {
    // Cache de 6 h (MaV): la misma busqueda no vuelve a pasar por el proxy.
    const cached = await cachedSearch(query);
    if (cached) return cached;
    const results = await searchYouTubeVideosNow(query);
    await storeSearch(query, results);
    return results;
  })().finally(() => inflight.delete(query));
  inflight.set(query, p);
  return p;
}

// Busquedas ADELANTADAS (MaV): todas las del video al empezar, en segundo
// plano. Cuando cada plano llega a buscar, ya esta en cache o en curso.
export function prewarmYouTubeSearches(queries: string[]): void {
  for (const q of [...new Set(queries.map((x) => x.trim()).filter(Boolean))]) {
    if (frenoYoutube.abierto()) return;
    void searchYouTubeVideos(q).catch(() => undefined);
  }
}

async function searchYouTubeVideosNow(query: string): Promise<VisualCandidate[]> {
  const raw = await frenoYoutube.correr(() => run(YTDLP, [`ytsearch${SEARCH_RESULTS}:${query}`, "--flat-playlist", "-J", "--no-warnings", ...proxyArgs()], 45_000));
  const entries = ((JSON.parse(raw) as { entries?: FlatEntry[] }).entries ?? []).filter(
    (e) =>
      e.id &&
      e.title &&
      !BLOCKED_TITLE.test(e.title) &&
      !BLOCKED_CHANNEL.test(e.channel ?? e.uploader ?? "") &&
      (e.live_status ?? "not_live") === "not_live" &&
      (e.duration ?? 0) >= MIN_VIDEO_SECONDS &&
      (e.duration ?? 0) <= MAX_VIDEO_SECONDS
  );
  const ranked = rankYouTube(entries, query);
  return ranked.slice(0, 4).map((e) => ({
    provider: "youtube",
    external_id: e.id!,
    type: "VIDEO" as const,
    url: `https://www.youtube.com/watch?v=${e.id}`,
    thumb_url: `https://i.ytimg.com/vi/${e.id}/hqdefault.jpg`,
    duration_seconds: e.duration!,
    video_seconds: e.duration!,
    title: e.title!,
    ...(e.channel || e.uploader ? { author: (e.channel ?? e.uploader)!.slice(0, 120) } : {}),
    license: "YouTube (sin licencia verificada)",
    source_page: `https://www.youtube.com/watch?v=${e.id}`,
    query,
  }));
}

// Baja un tramo del video (sin audio, <=720p) a workDir. Por defecto arranca
// pasado el 30% para saltear presentaciones y cortinas de apertura; el
// rescate pide otros momentos del mismo video (startFraction).
export async function downloadYouTubeSegment(candidate: VisualCandidate, seconds: number, workDir: string, startFraction = 0.3, startSeconds?: number): Promise<string> {
  const total = candidate.video_seconds ?? candidate.duration_seconds ?? 120;
  const needed = Math.min(Math.max(seconds, 2.5), 12);
  // Ventana mas larga que el plano (MaV: plano + 25% + 6 s) para encontrar
  // adentro un tramo sin cortes de plano.
  const length = Math.min(needed * 1.25 + 6, 24);
  // Nunca el principio del video (intro, logos): 6% con minimo 10 s y maximo 30 s.
  const intro = Math.min(30, Math.max(10, total * 0.06));
  // Momento de los subtitulos (subtitleMoments) o una fraccion del video.
  const wanted = startSeconds !== undefined ? startSeconds - 2 : total * startFraction;
  const start = Math.max(intro, Math.min(wanted, total - length - 2));
  const raw = path.join(workDir, `yt-${candidate.external_id}-${Math.round(start)}-raw.mp4`);
  const out = path.join(workDir, `yt-${candidate.external_id}-${Math.round(start)}.mp4`);
  // Apify primero; un fallo de Apify no toca el freno de YouTube. Orden:
  // 1) el video ya bajado entero por la hoja de cuadros (archivo local);
  // 2) SOLO hasta el tramo, leido de corrido desde el enlace de Apify
  //    (cutRemoteApify): nunca lo que viene despues del tramo;
  // 3) si la lectura por pedazos falla, el video entero (camino de antes);
  // 4) si Apify falla, yt-dlp (proxy o directo).
  // Cada tramo anota por donde salio y cuanto tardo (medicion del rescate).
  let viaApify = false;
  if (await apifyEnabled()) {
    const t0 = Date.now();
    const cached = apifyFileIfCached(candidate.url);
    try {
      if (cached) {
        await cutLocal(await cached, start, length, raw);
        anotarTramo("archivo", Date.now() - t0);
      } else {
        try {
          await cutRemoteApify(candidate.url, start, length, raw, total);
          anotarTramo("pedazos", Date.now() - t0);
        } catch (err) {
          console.warn(`[youtube] tramo por pedazos de ${candidate.external_id} fallo: ${limpiar((err as Error).message).slice(0, 160)}; baja el video entero`);
          const t1 = Date.now();
          await cutLocal(await apifyVideoFile(candidate.url, total), start, length, raw);
          anotarTramo("entero", Date.now() - t1);
        }
      }
      viaApify = true;
    } catch (err) {
      console.warn(`[youtube] apify fallo en el tramo de ${candidate.external_id}: ${(err as Error).message}; sigue por yt-dlp`);
    }
  }
  if (!viaApify) {
    const t0 = Date.now();
    await frenoYoutube.correr(() => downloadSection(candidate.url, start, length, raw));
    anotarTramo("yt-dlp", Date.now() - t0);
  }
  const limpio = await cleanSegment(raw, needed, out, candidate.logo_corner);
  await rm(raw, { force: true }).catch(() => undefined);
  return limpio;
}

// Tramo de un video ya bajado (Apify): corte sin recodificar; cleanSegment
// despues busca el tramo sin cortes de plano y lo recodifica.
async function cutLocal(file: string, start: number, length: number, out: string): Promise<void> {
  if (!ffmpegPath) throw new Error("ffmpeg no resolvio el binario");
  await run(ffmpegPath, ["-y", "-hide_banner", "-loglevel", "error", "-ss", start.toFixed(2), "-i", file, "-t", length.toFixed(2), "-an", "-c", "copy", "-movflags", "+faststart", out], 90_000);
  if ((await stat(out)).size < 50_000) throw new Error("el tramo cortado esta vacio");
}

// SOLO el tramo desde el enlace de Apify ("pedazos"): el enlace no acepta
// pedidos por rango, asi que ffmpeg lo lee de corrido (-seekable 0, sin Range)
// y corta apenas termina el tramo: baja lo anterior al tramo, nunca el resto
// del video. Si el enlace reusado falla (vencido, ya abierto 3 veces), uno
// nuevo una sola vez; si tambien falla, el que llama baja el video entero.
async function cutRemoteApify(url: string, start: number, length: number, out: string, durationSeconds: number): Promise<void> {
  if (!ffmpegPath) throw new Error("ffmpeg no resolvio el binario");
  // Tope: 2 min + 0,6 s por segundo de video a recorrer, como mucho 15 min.
  const timeoutMs = Math.min(15 * 60_000, 120_000 + start * 600);
  const read = async (link: string) => {
    await rm(out, { force: true }).catch(() => undefined);
    // -rw_timeout: corta si el servidor no manda nada en 30 s (microsegundos).
    await run(ffmpegPath, ["-y", "-hide_banner", "-loglevel", "error", "-seekable", "0", "-rw_timeout", "30000000", "-ss", start.toFixed(2), "-i", link, "-t", length.toFixed(2), "-an", "-c", "copy", "-movflags", "+faststart", out], timeoutMs);
    if ((await stat(out)).size < 50_000) throw new Error("el tramo leido del enlace esta vacio");
  };
  const first = await apifyLink(url, { durationSeconds });
  try {
    await read(first.link);
  } catch (err) {
    forgetApifyLink(url);
    if (!first.reused) throw err;
    await read((await apifyLink(url, { fresh: true, durationSeconds })).link).catch((again) => {
      forgetApifyLink(url);
      throw again;
    });
  }
}

// Tramo limpio (MaV, youtubePlano.tramoLimpio): cortes de plano con
// select='gt(scene,0.22)' y fundidos a negro con blackdetect; se usa el tramo
// sin cortes que contiene el centro de la ventana (o el mas largo). Si queda
// corto se ralentiza hasta 0,5x; nunca se repite ni se congela.
// Recorte del logo chico de esquina (MaV: crop=iw*0.84:ih*0.84 lejos de esa
// esquina). El render despues lo lleva a 1080p.
export function cornerCrop(corner: "tl" | "tr" | "bl" | "br" | undefined): string | null {
  if (!corner) return null;
  const x = corner === "tl" || corner === "bl" ? "iw*0.16" : "0";
  const y = corner === "tl" || corner === "tr" ? "ih*0.16" : "0";
  return `crop=trunc(iw*0.84/2)*2:trunc(ih*0.84/2)*2:${x}:${y}`;
}

// Devuelve el clip limpio (.mp4) o, si el tramo es una imagen quieta, un
// cuadro (.jpg): los videos hechos con fotos de archivo (las de 1943 de "Dos
// pueblos SEPULTADOS") eran justo lo mejor y se descartaban. Placas, negro y
// texto los descartan despues el brillo y el juez.
export async function cleanSegment(raw: string, needed: number, out: string, logoCorner?: "tl" | "tr" | "bl" | "br"): Promise<string> {
  if (!ffmpegPath) throw new Error("ffmpeg-static no resolvio el binario");
  const probe = await runCapture(ffmpegPath, ["-hide_banner", "-i", raw, "-an", "-vf", "blackdetect=d=0.03:pix_th=0.10,select='gt(scene,0.22)',showinfo", "-f", "null", "-"], 90_000);
  // Imagen quieta (MaV: freezedetect) y barras negras (cropdetect), en otra pasada.
  const still = await runCapture(ffmpegPath, ["-hide_banner", "-i", raw, "-an", "-vf", "freezedetect=n=0.003:d=0.5,cropdetect=limit=40:round=2:reset=1", "-f", "null", "-"], 90_000).catch(() => "");
  const dur = Number(probe.match(/Duration:\s*(\d+):(\d+):([\d.]+)/)?.slice(1).reduce((acc, v, i) => acc + Number(v) * [3600, 60, 1][i]!, 0) ?? 0);
  if (!dur) throw new Error("no se pudo leer la duracion del tramo");
  const cuts = [...probe.matchAll(/pts_time:([\d.]+)/g)].map((m) => Number(m[1]));
  const blacks = [...probe.matchAll(/black_start:([\d.]+)\s+black_end:([\d.]+)/g)].map((m) => [Number(m[1]), Number(m[2])] as const);
  const MARGIN = 0.15;
  // Limites: inicio, cortes, bordes de los negros, fin.
  const bounds = [0, ...cuts, ...blacks.flat(), dur].sort((a, b) => a - b);
  const pieces: { a: number; b: number }[] = [];
  for (let i = 0; i < bounds.length - 1; i++) {
    const a = bounds[i]! + (i === 0 ? 0 : MARGIN);
    const b = bounds[i + 1]! - (i + 1 === bounds.length - 1 ? 0 : MARGIN);
    const inBlack = blacks.some(([s, e]) => a >= s - 0.01 && b <= e + 0.01);
    if (b - a > 0.5 && !inBlack) pieces.push({ a, b });
  }
  const center = dur / 2;
  const usable = pieces.filter((p) => p.b - p.a >= needed * 0.5);
  const pick = usable.find((p) => p.a <= center && center <= p.b && p.b - p.a >= needed) ?? usable.sort((x, y) => y.b - y.a - (x.b - x.a))[0];
  if (!pick) throw new Error("sin tramo limpio (demasiados cortes de plano)");
  const len = pick.b - pick.a;
  const take = Math.min(len, needed);
  const from = len > needed ? Math.max(pick.a, Math.min(center - needed / 2, pick.b - needed)) : pick.a;
  const slow = take < needed ? Math.min(2, needed / take) : 1; // 0,5x como minimo
  const crop = barsCrop(still);
  const logo = cornerCrop(logoCorner);
  if (frozenShare(still, from, from + take, dur) > 0.8) {
    const jpg = out.replace(/\.mp4$/i, ".jpg");
    const vf = [...(crop ? [crop] : []), ...(logo ? [logo] : [])];
    await runCapture(ffmpegPath, ["-y", "-hide_banner", "-loglevel", "error", "-ss", (from + take / 2).toFixed(2), "-i", raw, "-frames:v", "1", ...(vf.length ? ["-vf", vf.join(",")] : []), "-q:v", "2", jpg], 60_000);
    // Negro, placas y texto los descartan despues el brillo y el juez.
    if ((await stat(jpg)).size < 1_500) throw new Error("la foto del tramo quieto quedo vacia");
    return jpg;
  }
  const filters = [...(crop ? [crop] : []), ...(logo ? [logo] : []), ...(slow > 1 ? [`setpts=${slow.toFixed(3)}*PTS`] : [])];
  await runCapture(
    ffmpegPath,
    ["-y", "-hide_banner", "-loglevel", "error", "-ss", from.toFixed(2), "-i", raw, "-t", take.toFixed(2), "-an",
      ...(filters.length ? ["-vf", filters.join(",")] : []),
      "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p", "-movflags", "+faststart", out],
    120_000
  );
  const info = await stat(out);
  if (info.size < 30_000) throw new Error("el tramo limpio quedo vacio");
  return out;
}

// ---------- Momento guiado por subtitulos (MaV: youtubePlano, yt:281-308) ----------

export interface Cue {
  start: number;
  text: string;
}

const STOPWORDS = new Set(["para", "como", "pero", "este", "esta", "esto", "estos", "estas", "desde", "entre", "sobre", "donde", "cuando", "with", "from", "that", "this", "their", "there", "which", "about", "into", "the", "and"]);

function normWords(text: string): string[] {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 4 && !STOPWORDS.has(w));
}

// Palabras clave del plano para buscar en los subtitulos.
export function subtitleKeywords(parts: (string | undefined)[]): string[] {
  return [...new Set(parts.flatMap((p) => (p ? normWords(p) : [])))].slice(0, 12);
}

// Lee un .vtt: tiempo de inicio y texto de cada cue (sin etiquetas).
export function parseVtt(vtt: string): Cue[] {
  const cues: Cue[] = [];
  const blocks = vtt.split(/\r?\n\r?\n/);
  for (const block of blocks) {
    const m = /(\d{2}):(\d{2}):(\d{2})[.,](\d{3})\s+-->/.exec(block);
    if (!m) continue;
    const start = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 1000;
    const text = block
      .split(/\r?\n/)
      .filter((l) => !l.includes("-->") && !/^\d+$/.test(l.trim()))
      .join(" ")
      .replace(/<[^>]+>/g, "")
      .trim();
    if (text) cues.push({ start, text });
  }
  return cues;
}

// Ventanas de 12 s que abre cada palabra clave, puntuadas por cuantas caen
// adentro; separadas al menos 20 s, nada antes de los 8 s, como mucho 2.
export function momentsFromCues(cues: Cue[], keywords: string[]): number[] {
  if (keywords.length === 0) return [];
  const hits = cues.filter((c) => normWords(c.text).some((w) => keywords.includes(w))).map((c) => c.start);
  const windows = hits
    .filter((t) => t >= 8)
    .map((t) => ({ t, score: hits.filter((h) => h >= t && h <= t + 12).length }))
    .sort((a, b) => b.score - a.score || a.t - b.t);
  const out: number[] = [];
  for (const w of windows) {
    if (out.every((t) => Math.abs(t - w.t) >= 20)) out.push(w.t);
    if (out.length === 2) break;
  }
  return out;
}

// Subtitulos del video (manuales o automaticos, es/en) sin bajar el video.
// hasSubs = false si no hay: el que llama usa una fraccion del video.
export async function subtitleMoments(candidate: VisualCandidate, keywords: string[], workDir: string): Promise<{ hasSubs: boolean; moments: number[] }> {
  // Con el freno abierto no se piden subtitulos (se cuelgan 60 s).
  if (frenoYoutube.abierto()) return { hasSubs: false, moments: [] };
  const base = path.join(workDir, `subs-${candidate.external_id}`);
  // Los originales primero: la traduccion automatica ("es" de un video en
  // ingles) es la que mas 429 da. Con --ignore-errors sigue si falla uno, y
  // aunque yt-dlp termine con error se lee lo que haya bajado.
  await run(
    YTDLP,
    [candidate.url, "--skip-download", "--write-subs", "--write-auto-subs", "--sub-langs", "en-orig,es-orig,en,es", "--sub-format", "vtt", "--ignore-errors", "--no-warnings", "--no-playlist", ...proxyArgs(), "-o", `${base}.%(ext)s`],
    15_000 // subtitulos: 15 s (antes 60)
  ).catch(() => undefined);
  const files = (await readdir(workDir)).filter((f) => f.startsWith(path.basename(base)) && f.endsWith(".vtt"));
  if (files.length === 0) return { hasSubs: false, moments: [] };
  const cues = (await Promise.all(files.map((f) => readFile(path.join(workDir, f), "utf-8").catch(() => "")))).flatMap(parseVtt);
  await Promise.all(files.map((f) => rm(path.join(workDir, f), { force: true }).catch(() => undefined)));
  return { hasSubs: cues.length > 0, moments: momentsFromCues(cues, keywords) };
}

// Fraccion de [a, b] con la imagen quieta (lineas lavfi.freezedetect).
export function frozenShare(log: string, a: number, b: number, dur: number): number {
  const starts = [...log.matchAll(/freeze_start: ([\d.]+)/g)].map((m) => Number(m[1]));
  const ends = [...log.matchAll(/freeze_end: ([\d.]+)/g)].map((m) => Number(m[1]));
  let frozen = 0;
  starts.forEach((s, i) => {
    const e = ends[i] ?? dur;
    frozen += Math.max(0, Math.min(b, e) - Math.max(a, s));
  });
  return b > a ? frozen / (b - a) : 0;
}

// Recorte de barras negras (MaV): el crop=w:h:x:y que mas se repite, solo si
// aparece en >= 60 % de los cuadros, recorta >= 3 % y deja >= 40 % de ancho y alto.
export function barsCrop(log: string): string | null {
  const size = /, (\d{2,5})x(\d{2,5})[, ]/.exec(log);
  const crops = [...log.matchAll(/crop=(\d+):(\d+):(\d+):(\d+)/g)].map((m) => m.slice(1, 5).map(Number) as [number, number, number, number]);
  if (!size || crops.length < 5) return null;
  const W = Number(size[1]);
  const H = Number(size[2]);
  const counts = new Map<string, number>();
  for (const c of crops) counts.set(c.join(":"), (counts.get(c.join(":")) ?? 0) + 1);
  const [best, n] = [...counts.entries()].sort((x, y) => y[1] - x[1])[0]!;
  if (n / crops.length < 0.6) return null;
  const [w, h] = best.split(":").map(Number) as [number, number];
  const removed = 1 - (w * h) / (W * H);
  if (removed < 0.03 || w < W * 0.4 || h < H * 0.4) return null;
  return `crop=${best}`;
}

function runCapture(cmd: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { windowsHide: true });
    let err = "";
    const timer = setTimeout(() => {
      proc.kill("SIGKILL");
      reject(new Error(`${path.basename(cmd)} tardo mas de ${Math.round(timeoutMs / 1000)} s`));
    }, timeoutMs);
    proc.stderr.on("data", (c) => (err += c.toString()));
    proc.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    proc.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(err);
      else reject(new Error(`${path.basename(cmd)} ${code}: ${err.slice(-300)}`));
    });
  });
}

// YouTube corta a veces una descarga con 403/429 cuando se bajan muchos tramos
// seguidos desde la misma IP: un reintento despues de una pausa suele pasar.
async function downloadSection(url: string, start: number, length: number, out: string): Promise<void> {
  // Con proxy, por el rele (ffmpeg no sale por el proxy).
  if (process.env.YTDLP_PROXY?.trim()) return downloadSectionViaRelay(url, start, length, out);
  for (let attempt = 0; ; attempt++) {
    try {
      await downloadSectionOnce(url, start, length, out);
      return;
    } catch (err) {
      if (attempt >= 1 || !/\b(403|429)\b/.test((err as Error).message)) throw err;
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
  }
}

async function downloadSectionOnce(url: string, start: number, length: number, out: string): Promise<void> {
  await run(
    YTDLP,
    [
      url,
      "-f",
      "bv*[height<=720][ext=mp4]/bv*[height<=720]",
      "--download-sections",
      `*${start.toFixed(1)}-${(start + length).toFixed(1)}`,
      "--force-keyframes-at-cuts",
      "--remux-video",
      "mp4",
      ...(ffmpegPath ? ["--ffmpeg-location", ffmpegPath] : []),
      "--no-warnings",
      "--no-playlist",
      ...proxyArgs(),
      "-o",
      out,
    ],
    90_000
  );
  const info = await stat(out);
  if (info.size < 50_000) throw new Error("el tramo bajado esta vacio");
}

export async function uploadYouTubeSegment(localPath: string, candidate: VisualCandidate, projectId: string): Promise<string> {
  const foto = /\.jpe?g$/i.test(localPath);
  return uploadPublicFile({
    bucket: "scene-uploads",
    r2Prefix: "skaler-media",
    path: `${projectId}/youtube-${candidate.external_id}-${Date.now()}.${foto ? "jpg" : "mp4"}`,
    contentType: foto ? "image/jpeg" : "video/mp4",
    body: localPath,
  });
}
