import { spawn } from "node:child_process";
import { copyFile, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { fetchWithTimeout } from "../lib/http.js";
import { withRetry } from "../lib/retry.js";
import { WIKIMEDIA_UA, type VisualCandidate } from "../lib/documentalSources.js";
import type { ShotClass } from "../lib/documentalStyles.js";
import { epochLine, type ShotEpoch } from "../lib/epoca.js";
import { aprobados, cajaDe, type Caja, type Certeza, type EscenaPlan, type Especificidad, type TipoImagen } from "../pipeline/escenas.js";
import { ffmpegForNetwork } from "../lib/ffmpegBin.js";
import { youtubeContactSheet, youtubeQuickSheet } from "../lib/youtubeSource.js";

// JUEZ VISUAL del formato documental: mismo criterio que el Revisor de
// sceneReview.ts (vision + JSON), pero sobre MATERIAL REAL: mira una
// miniatura de cada candidato de un plano y elige el que muestra lo que dice
// la voz, o los rechaza a todos con un codigo (como el QA de MaV). El que
// llama prueba la siguiente fuente si no hay ninguno aprobado.
// Modelo: provider "anthropic", configuration.juez_model.

// ffmpeg que puede leer de la red (en el worker, el de Debian: ver lib/ffmpegBin.ts).
const ffmpegPath = ffmpegForNetwork;

// COSTO (19/11/2026): el juez con Sonnet era el 85 % del costo (~1 USD por
// minuto de video). El trabajo de VOLUMEN (biblioteca, elegir entre
// candidatos, revisar el tramo) va con Haiku 5.5 (20 veces mas barato); la
// ULTIMA palabra (QA final de todo el video y de lo rescatado) sigue en
// Sonnet. Los controles duros (vloggers, marcas, pais, epoca) estan en el codigo.
export const JUDGE_MODEL = "claude-haiku-5-5";
export const QA_MODEL = "claude-sonnet-5-5";
// Reserva del juez y del QA (MaV: el 429 pasa a otro modelo, el 404 al alias):
// si Sonnet esta saturado, limitado o retirado, Opus. Solo Claude. Sin esto,
// con Sonnet caido no entraba ningun YouTube y el QA dejaba pasar todo.
export const JUDGE_FALLBACK_MODEL = process.env.DOCUMENTAL_JUDGE_FALLBACK?.trim() || "claude-opus-5-5";
// Reserva de cada modelo: Haiku -> Sonnet, Sonnet -> Opus.
function fallbackFor(model: string): string {
  return /haiku/.test(model) ? QA_MODEL : JUDGE_FALLBACK_MODEL;
}

function retriable(err: unknown): boolean {
  const status = (err as { status?: number }).status;
  return status === 429 || status === 404 || status === 500 || status === 503 || status === 529 || /overloaded|rate limit|not_found/i.test(String((err as Error).message));
}

export async function claudeJudge(client: Anthropic, params: Anthropic.MessageCreateParamsNonStreaming): Promise<Anthropic.Message> {
  try {
    return await client.messages.stream(params).finalMessage();
  } catch (err) {
    const fallback = fallbackFor(params.model);
    if (!retriable(err) || params.model === fallback) throw err;
    console.warn(`[juez] ${params.model} fallo (${(err as { status?: number }).status ?? "?"}): pasa a ${fallback}`);
    return await client.messages.stream({ ...params, model: fallback }).finalMessage();
  }
}

export type QaCode = "ok" | "generico" | "equivocado" | "persona" | "epoca" | "texto" | "oscuro" | "marca_agua" | "ficcion" | "sin_ver";

export interface JudgeShot {
  frase: string;
  clase: ShotClass;
  sujeto: string;
  anio?: number;
  // Para las transiciones: sirve una imagen del tema de la frase anterior.
  fraseAnterior?: string;
  // Contexto como el QA de MaV (textoPlano): la frase siguiente, el titulo
  // del video, lo que TIENE que verse, el rotulo de lugar y la epoca.
  fraseSiguiente?: string;
  titulo?: string;
  obligatorio?: string[];
  lugarRotulo?: string;
  epoca?: ShotEpoch;
  // Donde pasa la historia del video ("Baja California, México"), una vez por
  // video (documentalPipeline.ts::storyPlace). Sin esto el juez aceptaba
  // Alabama Hills o una roca de Islandia como "ambiente" de un video de México.
  lugarHistoria?: string;
  // Escena (unidad de trabajo): su narracion COMPLETA va en `frase`.
  tituloVisual?: string;
  especificidad?: Especificidad;
  lugarEscena?: string;
}

export type LogoCorner = "tl" | "tr" | "bl" | "br";

export interface CandidateVerdict {
  index: number;
  code: QaCode;
  reason: string;
  // YouTube con hoja de cuadros: el cuadro (1-16) que mejor muestra la frase.
  frame?: number;
  // Logo CHICO de canal en una esquina: se recorta (MaV, crop al 84 %).
  logoCorner?: LogoCorner;
  // Todos los cuadros de la hoja que muestran lo de la frase (MaV: nota por
  // cuadro). Si el primero no da un tramo limpio se prueba el siguiente, y el
  // rescate saca de aca "otro momento" en vez de probar a ciegas.
  goodFrames?: number[];
}

// Veredicto de un candidato de una escena.
export interface SceneVerdict extends CandidateVerdict {
  puntaje: number;
  // "no_se" pierde contra cualquier seguro o probable.
  certeza: Certeza;
  texto: boolean;
  tipoImagen: TipoImagen;
  // Hoja de YouTube: cuadros con gente a camara (no se usan).
  camaraCuadros?: number[];
  // Donde esta el sujeto (recortes por posicion).
  caja?: Caja;
}

export interface SceneJudgeResult {
  // Aprobados, el mejor primero (indices de los candidatos).
  aprobados: SceneVerdict[];
  verdicts: SceneVerdict[];
  // El que prefirio el juez (solo para la auditoria).
  elegido: number | null;
  justification?: string;
}

const CODES: QaCode[] = ["ok", "generico", "equivocado", "persona", "epoca", "texto", "oscuro", "marca_agua", "ficcion"];

// JUEZ DE ESCENA (reglas de GoMotion, guide/05-pictures.md): mira hasta 10
// candidatos de fuentes mezcladas contra la narracion COMPLETA de la escena.
const SYSTEM = `Sos el JUEZ VISUAL de un documental. Te paso candidatos (fotos o cuadros de video) de varias fuentes para UNA ESCENA: una sola idea, con su narracion completa, su titulo visual (lo que tiene que verse), su lugar, su epoca y su ESPECIFICIDAD.

La pregunta: ¿el sujeto narrado se VE en la imagen, con la identidad, la epoca y la accion correctas?

Exigencia:
- Escena ESPECIFICA (un sujeto reconocible del que existen fotos o videos: una persona, un edificio, un lugar, un objeto, un hecho con registro): tiene que ser ESE sujeto. Otra cosa parecida es "equivocado"; una imagen del tema que podria ir en cualquier video es "generico" y en una escena especifica es una falla, por linda que sea.
- Escena GENERICA (algo que nadie fotografio con nombre y apellido: unos temblores, un sendero, un aserradero, una asamblea, un incendio, un campo): como dice GoMotion, si la frase dice "una capsula", sirve cualquier capsula. Sirve (ok) una imagen que muestre el TIPO de cosa, lugar o accion de la escena (un aserradero, un vivero de pinos, un incendio forestal, una reunion de vecinos, un campo seco, una procesion), aunque no se pueda saber donde se saco. NO le pidas rasgos del lugar: el puntaje mide que tan bien se ve ese tipo de cosa y que tan limpia esta la imagen, no si se reconoce el lugar. Tambien sirve una imagen del mismo lugar de la escena aunque no muestre la accion exacta. Solo la veta una contradiccion VISIBLE: un lugar RECONOCIBLE de otro pais (un monumento, carteles en otro idioma, nieve en una escena de tierra caliente) o algo claramente de otra epoca (autos, celulares, ropa o edificios modernos en una escena historica). Un paisaje, un bosque o una roca sin nada moderno no contradicen la epoca.

Reglas:
- El TITULO del archivo es evidencia, no prueba: decidi por lo que se ve. Apoya una identidad que la imagen no contradice; no hace visible lo que no esta en el cuadro. Si nombra otro lugar u otro hecho, es "equivocado".
- UNA contradiccion veta: persona, epoca, lugar, pais o accion equivocados. El significado le gana a la belleza.
- Lugares con el mismo nombre son DISTINTOS: un pueblo viejo (sepultado, abandonado, en ruinas) y el pueblo nuevo que lo reemplazo no son el mismo lugar. Mostrar el del pueblo nuevo (su iglesia, su altar, sus calles) en una escena del viejo, o al reves, es una contradiccion de lugar y de epoca.
- "certeza", en tres niveles: "seguro" si lo que se ve alcanza para afirmar que es ese sujeto; "probable" si lo que se ve es compatible y el TITULO o la FUENTE del archivo respaldan la identidad (Commons "Paricutin 1943" y se ve un volcan en erupcion), sin ninguna contradiccion; "no_se" si no hay como saberlo. "no se" es una respuesta honesta.
- Metaforas y comparaciones: se muestra el sujeto real, nunca el objeto de la comparacion ("el doble que Paris" no es Paris; "la riqueza se siembra" no es una siembra).
- Un video se juzga por sus cuadros: si ninguno muestra al sujeto, el video tampoco.
- "Era" y "TODAY": usalos para el codigo epoca. Sin linea Era, no marques epoca.

Codigos por candidato:
- ok: se ve el sujeto (especifica) o el tipo de cosa o accion de la escena (generica).
- generico: relleno que no muestra ni el sujeto ni el tipo de cosa de la escena (en una especifica: del tema, pero no es ESE sujeto).
- equivocado: otra cosa, otro hecho, o un lugar u otro pais RECONOCIBLE (por un monumento, un cartel, un paisaje que no puede ser). Que no se pueda saber el lugar NO es "equivocado".
- persona: es otra persona, o hay gente hablando o posando a camara.
- epoca: escena historica con algo VISIBLE claramente moderno (autos, ropa, carteles, edificios, color digital de hoy en una escena con gente u objetos), o al reves. Un paisaje, un bosque, una roca o lava sin nada moderno no tienen epoca: no los marques.
- oscuro: muy oscuro, borroso, o una placa o pantalla de titulo.
- marca_agua: marca de agua o logo grande.
- ficcion: pelicula, actores, recreacion, animacion, CGI, videojuego o imagen hecha con IA. Solo material real.

En CADA candidato contesta tambien, mirando todos sus cuadros:
- "puntaje": 0 a 100, que tan bien muestra al sujeto de ESTA escena (100 = exactamente eso, claro y limpio).
- "contradice": null, o cual de estas contradice: "persona", "epoca", "lugar", "pais", "accion".
- "camara": true si alguien mira, posa o habla a camara HOY (vlogger, selfie, presentador, entrevistado, turista posando). Un retrato o una foto de grupo de ARCHIVO (gente de 1940 posando para el fotografo) no es "camara". En una HOJA de varios cuadros, pone en "cuadros_camara" los cuadros donde pasa, nunca los incluyas en "cuadro" ni en "cuadros_ok", y marca "camara": true solo si pasa en TODOS los cuadros utiles.
- "marca": true si hay una MARCA DE AGUA de verdad: de agencia, un logo o texto semitransparente encima, un logo grande o en el centro, o el nombre de un canal escrito sobre la imagen.
- "logo_esquina": si lo UNICO que hay es un logo CHICO (menos de un sexto del ancho) en UNA esquina: "tl", "tr", "bl" o "br"; si no, null. No lo cuentes como marca.
- "texto": true si tiene texto, subtitulos o graficos quemados encima (un cartel que es parte de la escena no cuenta).
- "tipo": "foto", "mapa", "diagrama", "satelite", "collage" o "captura" (un cuadro de video real es "foto").
- "caja": donde esta el sujeto, normalizada de 0 a 1 desde arriba a la izquierda: {"x": , "y": , "ancho": , "alto": }. En una hoja de varios cuadros o si no se ve, null.

Antes de los veredictos escribi "justificacion": 1 o 2 frases con el POR QUE (por que ese frente a los otros, o por que ninguno y que tendria que verse). Queda guardada para la auditoria.

Responde SOLO con JSON: {"justificacion": "...", "elegido": numero|null, "veredictos": [{"i": numero, "codigo": "...", "puntaje": numero, "certeza": "seguro"|"probable"|"no_se", "contradice": null|"...", "motivo": "corto", "camara": true|false, "marca": true|false, "logo_esquina": null|"tl"|"tr"|"bl"|"br", "texto": true|false, "tipo": "...", "caja": {...}|null, "cuadro": numero, "cuadros_ok": [numeros], "cuadros_camara": [numeros] (estos tres solo en hojas de cuadros de YouTube)}]}`;

// Ilustracion de la serie (ultimo recurso): no es material real y no se juzga
// como tal, pero tiene que ser de la escena, sin anacronismos y sin texto.
const SYSTEM_ILUSTRACION = `Sos el JUEZ VISUAL de un documental. Este candidato es una ILUSTRACION generada porque no existe material real de la escena. No la rechaces por no ser una foto. Rechazala si:
- no muestra el sujeto de la escena (titulo visual y narracion): "equivocado";
- tiene algo de otra epoca (nada moderno en una escena historica) o de otro lugar: "epoca" o "equivocado";
- tiene CUALQUIER texto, letrero, rotulo, firma o logo: "texto";
- muestra un rostro reconocible de una persona real, o se presenta como su retrato: "persona";
- tiene deformaciones evidentes (manos, caras u objetos imposibles): "oscuro".
Si no, "ok". Contesta con el mismo JSON que siempre, un veredicto: {"justificacion": "...", "elegido": 1|null, "veredictos": [{"i": 1, "codigo": "...", "puntaje": 0-100, "certeza": "seguro"|"probable"|"no_se", "contradice": null, "motivo": "corto", "camara": false, "marca": false, "logo_esquina": null, "texto": true|false, "tipo": "foto", "caja": {"x": , "y": , "ancho": , "alto": }|null}]}`;

// Tope por ffmpeg: leyendo un clip remoto, si el CDN deja de responder
// (paso con cdn.pixabay.com) ffmpeg espera para siempre y traba el plano.
const FFMPEG_TIMEOUT_MS = 45_000;

function runFfmpeg(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!ffmpegPath) return reject(new Error("ffmpeg-static no resolvio el binario"));
    const proc = spawn(ffmpegPath, args, { windowsHide: true });
    let stderr = "";
    const timer = setTimeout(() => {
      proc.kill("SIGKILL");
      reject(new Error(`ffmpeg tardo mas de ${FFMPEG_TIMEOUT_MS / 1000} s`));
    }, FFMPEG_TIMEOUT_MS);
    proc.stderr.on("data", (c) => (stderr += c.toString()));
    proc.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    proc.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg ${code}: ${stderr.slice(-400)}`));
    });
  });
}

// Duracion de un video local (linea "Duration" de ffmpeg).
function localDuration(file: string): Promise<number | null> {
  return new Promise((resolve) => {
    if (!ffmpegPath) return resolve(null);
    const proc = spawn(ffmpegPath, ["-hide_banner", "-i", file], { windowsHide: true });
    let err = "";
    proc.stderr.on("data", (c) => (err += c.toString()));
    proc.on("error", () => resolve(null));
    proc.on("close", () => {
      const m = err.match(/Duration:\s*(\d+):(\d+):([\d.]+)/);
      resolve(m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : null);
    });
  });
}

// Miniatura JPEG de 480 px de ancho: la del proveedor si hay, si no tres
// cuadros del video (20/50/80% de los primeros segundos) en una tira.
export async function candidateThumbnail(candidate: VisualCandidate, workDir: string, key: string): Promise<string | null> {
  const out = path.join(workDir, `${key}.jpg`);
  // Cuadro ya armado en disco (recorte del rescate): se mira ese.
  if (candidate.thumb_path) {
    const copied = await copyFile(candidate.thumb_path, out).then(() => true).catch(() => false);
    if (copied) return out;
  }
  // YouTube: 16 cuadros reales del video (no la tapa). Si no se puede (bot
  // check, video sin formato chico), la miniatura de siempre.
  // Video de la biblioteca: la hoja ya esta armada (no se vuelve a escanear).
  if (candidate.sheet_path && candidate.sheet_times?.length) {
    const copied = await copyFile(candidate.sheet_path, out).then(() => true).catch(() => false);
    if (copied) return out;
  }
  if (candidate.provider === "youtube" && /youtube.com|youtu.be/.test(candidate.url)) {
    // Hoja rapida de 3 cuadros (sin bajar el video, ver youtubeQuickSheet);
    // DOCUMENTAL_YT_HOJA=completa vuelve a la de 16 (baja el video entero).
    const sheetOf = process.env.DOCUMENTAL_YT_HOJA === "completa" ? youtubeContactSheet : youtubeQuickSheet;
    const sheet = await sheetOf(candidate, workDir, key).catch((err) => {
      console.warn(`[juez] sin hoja de cuadros para youtube:${candidate.external_id}: ${(err as Error).message.slice(0, 160)}`);
      return null;
    });
    if (sheet) {
      candidate.sheet_times = sheet.times;
      return sheet.path;
    }
    delete candidate.sheet_times;
  }
  try {
    // Foto LOCAL (foto de archivo sacada de un tramo de YouTube): se achica
    // directo, no hay nada que bajar.
    if (candidate.type === "IMAGE" && !/^https?:\/\//.test(candidate.url)) {
      await runFfmpeg(["-y", "-i", candidate.url, "-vf", "scale=480:-2", "-frames:v", "1", "-q:v", "4", out]);
      return out;
    }
    const primary = candidate.thumb_url ?? (candidate.type === "IMAGE" ? candidate.url : null);
    if (primary) {
      const download = (src: string) =>
        withRetry(
          async () => {
            const res = await fetchWithTimeout(src, { headers: { "User-Agent": WIKIMEDIA_UA } }, 20_000);
            if (!res.ok) throw new Error(`miniatura (${res.status})`);
            return Buffer.from(await res.arrayBuffer());
          },
          { retries: 3, baseDelayMs: 2000 }
        );
      // Si la miniatura del proveedor falla (p. ej. Openverse 424), la imagen original.
      const fallback = candidate.type === "IMAGE" && candidate.url !== primary ? candidate.url : null;
      const body = await download(primary).catch((err) => (fallback ? download(fallback) : Promise.reject(err)));
      const raw = path.join(workDir, `${key}.src`);
      await writeFile(raw, body);
      await runFfmpeg(["-y", "-i", raw, "-vf", "scale=480:-2", "-frames:v", "1", "-q:v", "4", out]);
      await rm(raw, { force: true });
      return out;
    }
    const remote = /^https?:\/\//.test(candidate.url);
    // Clip LOCAL ya cortado (tramo de YouTube, 2da revision): 4 cuadros al 3,
    // 35, 65 y 97 % del clip ENTERO (MaV). Antes miraba solo los primeros 8 s
    // y en un tramo de 12 s no veia el final.
    if (!remote) {
      const dur = await localDuration(candidate.url);
      if (dur && dur > 0.5) {
        const parts: string[] = [];
        for (const [k, f] of [0.03, 0.35, 0.65, 0.97].entries()) {
          const part = path.join(workDir, `${key}-v${k}.jpg`);
          await runFfmpeg(["-y", "-ss", (dur * f).toFixed(2), "-i", candidate.url, "-frames:v", "1", "-vf", "scale=320:180:force_original_aspect_ratio=decrease,pad=320:180:(ow-iw)/2:(oh-ih)/2", "-q:v", "4", part]).catch(() => undefined);
          if (await stat(part).then((s) => s.size > 500).catch(() => false)) parts.push(part);
        }
        if (parts.length >= 2) {
          await runFfmpeg(["-y", ...parts.flatMap((p) => ["-i", p]), "-filter_complex", `${parts.map((_, i) => `[${i}:v]`).join("")}hstack=inputs=${parts.length}`, "-frames:v", "1", "-q:v", "4", out]);
          await Promise.all(parts.map((p) => rm(p, { force: true })));
          return out;
        }
        await Promise.all(parts.map((p) => rm(p, { force: true })));
      }
    }
    // Video remoto sin miniatura: cuadros a 1, 3 y 6 s (o repartidos en la duracion).
    const span = Math.min(candidate.duration_seconds ?? 8, 8);
    await runFfmpeg([
      "-y",
      // Corta la lectura si el servidor no manda nada en 15 s (microsegundos).
      ...(remote ? ["-rw_timeout", "15000000"] : []),
      "-t",
      String(span),
      "-i",
      candidate.url,
      "-vf",
      `fps=${(3 / span).toFixed(3)},scale=320:-2,tile=3x1`,
      "-frames:v",
      "1",
      "-q:v",
      "4",
      out,
    ]);
    return out;
  } catch (err) {
    console.warn(`[juez] sin miniatura para ${candidate.provider}:${candidate.external_id}:`, (err as Error).message);
    return null;
  }
}

// El primer objeto JSON balanceado: a veces el juez manda dos bloques
// ("Unexpected non-whitespace character after JSON").
function parseJson(text: string): Record<string, unknown> {
  const start = text.indexOf("{");
  if (start < 0) throw new Error("el juez no devolvio JSON");
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") i++;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) return JSON.parse(text.slice(start, i + 1)) as Record<string, unknown>;
  }
  throw new Error("el juez no devolvio JSON completo");
}

const CERTEZAS: Certeza[] = ["seguro", "probable", "no_se"];
const TIPOS: TipoImagen[] = ["foto", "mapa", "diagrama", "satelite", "collage", "captura"];
const CONTRADICE: Record<string, QaCode> = { persona: "persona", epoca: "epoca", lugar: "equivocado", pais: "equivocado", accion: "equivocado" };

// Lo que el codigo hace cumplir aunque el modelo elija otra cosa: gente a
// camara, marca de agua y contradicciones VETAN.
export function parseSceneVerdicts(raw: Record<string, unknown>, count: number, seen: Set<number>): SceneVerdict[] {
  const out: SceneVerdict[] = [];
  for (const v of (raw.veredictos as Record<string, unknown>[] | undefined) ?? []) {
    const index = Number(v.i) - 1;
    if (!Number.isInteger(index) || index < 0 || index >= count || !seen.has(index) || out.some((o) => o.index === index)) continue;
    let code = (CODES as string[]).includes(String(v.codigo)) ? (String(v.codigo) as QaCode) : "generico";
    let reason = String(v.motivo ?? "").slice(0, 200);
    const contra = CONTRADICE[String(v.contradice ?? "")];
    // "texto" resta puntos, no veta (decision del cliente).
    const texto = v.texto === true || code === "texto";
    if (code === "texto") code = "ok";
    if (contra && code === "ok") {
      code = contra;
      reason = `contradice (${String(v.contradice)}): ${reason}`.slice(0, 200);
    }
    const camaraCuadros = Array.isArray(v.cuadros_camara) ? (v.cuadros_camara as unknown[]).map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= 16) : [];
    if (v.camara === true) {
      code = "persona";
      reason = `alguien a camara (vlogger/selfie/presentador): ${reason}`.slice(0, 200);
    } else if (v.marca === true) {
      code = "marca_agua";
      reason = `marca de agua o logo de canal: ${reason}`.slice(0, 200);
    }
    const corner = ["tl", "tr", "bl", "br"].includes(String(v.logo_esquina)) ? (String(v.logo_esquina) as LogoCorner) : undefined;
    const frame = Number(v.cuadro);
    // Gente a camara en ALGUNOS cuadros de una hoja: se descartan esos cuadros, no el video.
    const goodFrames = Array.isArray(v.cuadros_ok) ? [...new Set((v.cuadros_ok as unknown[]).map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= 16 && !camaraCuadros.includes(n)))] : [];
    const puntaje = Number(v.puntaje);
    const caja = cajaDe(v.caja);
    out.push({
      index,
      code,
      reason,
      puntaje: Number.isFinite(puntaje) ? Math.max(0, Math.min(100, puntaje)) : 0,
      // Compatibilidad: "seguro: true" de un juez viejo cuenta como seguro.
      certeza: CERTEZAS.includes(v.certeza as Certeza) ? (v.certeza as Certeza) : v.seguro === true ? "seguro" : "no_se",
      ...(camaraCuadros.length ? { camaraCuadros } : {}),
      texto,
      tipoImagen: TIPOS.includes(v.tipo as TipoImagen) ? (v.tipo as TipoImagen) : "foto",
      ...(caja ? { caja } : {}),
      ...(Number.isInteger(frame) && frame >= 1 && frame <= 16 && !camaraCuadros.includes(frame) ? { frame } : goodFrames[0] !== undefined ? { frame: goodFrames[0] } : {}),
      ...(goodFrames.length ? { goodFrames } : {}),
      ...(corner ? { logoCorner: corner } : {}),
    });
  }
  return out;
}

function clip(text: string, max: number): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

// Bloque de texto de un plano para el juez (como textoPlano de MaV): lo arma
// el codigo con lo que ya tiene el plano, sin otra llamada al modelo. Lo usa
// tambien el QA final (qaFinal.ts).
export function shotContext(shot: JudgeShot): string {
  const lines: string[] = [];
  if (shot.titulo) lines.push(`Documental: "${clip(shot.titulo, 120)}".`);
  if (shot.lugarHistoria) {
    lines.push(
      `La historia pasa en: ${clip(shot.lugarHistoria, 120)}. Una imagen de OTRO pais o region (paisaje, ciudad, gente, carteles de otro lado) es "equivocado", aunque se parezca, salvo que la frase hable justamente de ese otro lugar.`
    );
  }
  if (shot.tituloVisual) {
    lines.push(`Escena ${shot.especificidad === "generica" ? "GENERICA" : "ESPECIFICA"}. Titulo visual (lo que tiene que verse): "${shot.tituloVisual}".${shot.lugarEscena ? ` Lugar de la escena: ${clip(shot.lugarEscena, 120)}.` : ""}`);
  } else {
    lines.push(`Plano: clase ${shot.clase}. Sujeto: ${shot.sujeto || "(sin sujeto)"}.`);
  }
  if (shot.obligatorio?.length) lines.push(`Tiene que verse: ${shot.obligatorio.join(", ")}.`);
  if (shot.lugarRotulo) lines.push(`Rotulo de lugar en pantalla: "${shot.lugarRotulo}".`);
  lines.push(`La voz dice: "${clip(shot.frase, shot.tituloVisual ? 1200 : 260)}"`);
  if (shot.fraseAnterior || shot.fraseSiguiente) {
    lines.push(`Alrededor: antes: «${clip(shot.fraseAnterior ?? "", 140)}» despues: «${clip(shot.fraseSiguiente ?? "", 140)}»`);
  }
  const era = shot.epoca ? epochLine(shot.epoca) : shot.anio ? `Era: ${shot.anio}.` : null;
  if (era) lines.push(era);
  return lines.join("\n");
}

// Una llamada: todos los candidatos de la escena, mezclados.
export async function judgeScene(
  client: Anthropic,
  model: string,
  shot: JudgeShot,
  escena: Pick<EscenaPlan, "especificidad" | "tituloVisual" | "tipoPreferido">,
  candidates: VisualCandidate[],
  workDir: string,
  usage: Record<string, number>,
  opts: { ilustracion?: boolean } = {}
): Promise<SceneJudgeResult> {
  const thumbs = await Promise.all(candidates.map((c, i) => candidateThumbnail(c, workDir, `${Date.now()}-${Math.random().toString(36).slice(2)}-${i}`)));
  const seen = new Set(thumbs.flatMap((t, i) => (t ? [i] : [])));
  const sinVer = (index: number): SceneVerdict => ({ index, code: "sin_ver", reason: "no se pudo ver", puntaje: 0, certeza: "no_se", texto: false, tipoImagen: "foto" });
  if (seen.size === 0) return { aprobados: [], elegido: null, verdicts: candidates.map((_, i) => sinVer(i)) };
  const content: Anthropic.ContentBlockParam[] = [];
  for (const [i, thumb] of thumbs.entries()) {
    if (!thumb) continue;
    const c = candidates[i]!;
    const youtubeNote =
      c.provider !== "youtube" || !/youtube.com|youtu.be/.test(c.url)
        ? ""
        : c.sheet_times?.length
          ? `. Es una HOJA de ${c.sheet_times.length} cuadros REALES del video, en orden de tiempo (de izquierda a derecha y de arriba abajo). Si sirve, pone en "cuadro" el numero del cuadro que mejor muestra al sujeto (el clip arranca ahi) y en "cuadros_ok" TODOS los que tambien lo muestran, sin gente a camara ni marcas`
          : ". Es la MINIATURA (la tapa) del video: puede tener titulos, flechas o montajes que el video no tiene; no le cuentes el texto de la tapa, juzga si el video muestra al sujeto";
    content.push({ type: "text", text: `Candidato ${i + 1} (${c.type === "VIDEO" ? "video" : "foto"}, ${c.provider}${c.title && !opts.ilustracion ? `, "${c.title.slice(0, 80)}"` : ""}${youtubeNote}):` });
    content.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: (await readFile(thumb)).toString("base64") } });
  }
  content.push({ type: "text", text: shotContext(shot) });
  // Un titulo cortado a la mitad de un emoji deja un surrogate suelto y la API
  // rechaza el pedido entero ("not valid JSON"): la escena perdia candidatos.
  for (const b of content) if (b.type === "text") b.text = b.text.toWellFormed();
  try {
    const message = await claudeJudge(client, { model, max_tokens: 10000, system: opts.ilustracion ? SYSTEM_ILUSTRACION : SYSTEM, messages: [{ role: "user", content }] });
    usage.input = (usage.input ?? 0) + message.usage.input_tokens;
    usage.output = (usage.output ?? 0) + message.usage.output_tokens;
    const raw = parseJson(message.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join(""));
    const verdicts = parseSceneVerdicts(raw, candidates.length, seen);
    for (const v of verdicts) {
      const c = candidates[v.index]!;
      // El logo de esquina solo se puede recortar en un video de YouTube que
      // todavia no se bajo; en lo demas es una marca y veta.
      if (v.logoCorner && !(c.provider === "youtube" && /youtube.com|youtu.be/.test(c.url))) {
        v.code = "marca_agua";
        v.reason = `logo en la esquina: ${v.reason}`.slice(0, 200);
      }
      // En una ilustracion el texto SI veta (nunca lleva letras).
      if (opts.ilustracion && v.texto) v.code = "texto";
      // Sin caja en una hoja de cuadros: no vale para un recorte.
      if (c.sheet_times?.length) delete v.caja;
    }
    const elegidoN = raw.elegido === null || raw.elegido === undefined ? NaN : Number(raw.elegido) - 1;
    const justification = typeof raw.justificacion === "string" ? raw.justificacion.trim().slice(0, 400) : "";
    const pasan = aprobados(verdicts, escena, (i) => candidates[i]!.type);
    for (const i of candidates.keys()) if (!seen.has(i)) verdicts.push(sinVer(i));
    return { aprobados: pasan, verdicts, elegido: Number.isInteger(elegidoN) ? elegidoN : null, ...(justification ? { justification } : {}) };
  } finally {
    await Promise.all(thumbs.map((t) => (t ? rm(t, { force: true }) : undefined)));
  }
}
