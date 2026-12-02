import { spawn } from "node:child_process";
import { rm } from "node:fs/promises";
import path from "node:path";
import { supabase } from "../lib/supabase.js";
import { envInt } from "../lib/env.js";
import { mapWithConcurrency } from "../lib/concurrency.js";
import { ffmpegForNetwork } from "../lib/ffmpegBin.js";
import { shotEpochs } from "../lib/epoca.js";
import { HuellaRegistry, fingerprint } from "../lib/huella.js";
import { nivelLicencia } from "../lib/creditos.js";
import { buscarEscena } from "../lib/fuentesEscena.js";
import { generarIlustracion, ilustracionDisponible, promptIlustracion, type EstiloSerie } from "../lib/ilustracion.js";
import { WIKIMEDIA_UA, type VisualCandidate } from "../lib/documentalSources.js";
import { downloadYouTubeSegment, uploadYouTubeSegment } from "../lib/youtubeSource.js";
import { clasificar, esperaSlots, frenoYoutube, type EsperaSlots } from "../lib/youtubeGuard.js";
import { leadOf } from "../director/montajista.js";
import { judgeScene, type JudgeShot, type SceneVerdict } from "../director/visualJudge.js";
import { frameStats, grabFrame, qaCode } from "./documentalQa.js";
import { runQaFinal, type QaDecision, type QaItem } from "./qaFinal.js";
import {
  Descartes,
  RECHAZO_PROPIO,
  claveTitulo,
  consultaSinNombres,
  encuadreDeReuso,
  escenasAfectadas,
  porcionesDe,
  puntajeFinal,
  recorteDeSujeto,
  repartirTomas,
  type EscenaPlan,
  type Intervalo,
  type UsoMaterial,
} from "./escenas.js";
import type { DocumentalContext, Judge, ShotRow } from "./documentalPipeline.js";

// RESOLUCION POR ESCENA (pedido del cliente, 30/11/2026 y 02/12/2026: que
// fallen los menos planos posibles y la IA sea la ULTIMA opcion, pocas):
//   1. todas las fuentes en paralelo con el titulo visual; hasta 10 candidatos
//      mezclados y UN juicio con la narracion completa;
//   2. si no alcanza, las alternativas (mismos nombres, fechas y lugares);
//   3. reserva SIN nombres ("forestry company Mexico"), con stock, juzgada
//      como generica (GoMotion: "una capsula" -> cualquier capsula);
//   -- cuando todas pasaron por 1-3 (ya se sabe todo lo aprobado) --
//   4. recorte de un material aprobado del mismo lugar, en otra escena no
//      vecina: otra zona, otro movimiento; el juez lo mira;
//   5. ILUSTRACION con el estilo de la serie, con tope por video
//      (DOCUMENTAL_MAX_ILUSTRACIONES, 6): primero las especificas y las largas;
//   6. rotulo sobre una imagen aprobada del lugar, desenfocada (falla);
//   7. niebla solo si no hay ninguna imagen aprobada en todo el video.
// Las tomas reparten el material aprobado; no buscan nada.

const ESCENAS_A_LA_VEZ = envInt("DOCUMENTAL_SCENE_CONCURRENCY", 8);
const BUSQUEDA_MS = envInt("DOCUMENTAL_SEARCH_BUDGET_MS", 14 * 60_000);
const BUSQUEDA_MS_POR_ESCENA = 75_000;
const QA_REINTENTOS = envInt("DOCUMENTAL_QA_RETRIES", 2);
const MAX_MATERIALES = 3;
// Un mismo video de YouTube: en pocas escenas y nunca en dos seguidas.
const YT_MAX_ESCENAS = envInt("DOCUMENTAL_YT_MAX_USES", 3);
const YT_CORTO_SEGUNDOS = 90;
const MOMENTO_SEPARACION = 20;
const MAX_ILUSTRACIONES = envInt("DOCUMENTAL_MAX_ILUSTRACIONES", 6);
// Un material aprobado se recorta para otra escena una sola vez, lejos (3+).
const REUSO_DISTANCIA = 3;
const REUSO_MAX_CANDIDATOS = 6;

// Material real ya aprobado y en pantalla: la fuente de los recortes y del
// fondo desenfocado del rotulo.
export interface Aprobada {
  escena: number;
  lugar?: string;
  orden: number;
  m: Material;
}

export interface Material {
  cand: VisualCandidate;
  // Duracion real del archivo (solo video).
  segundos?: number;
  veredicto: Pick<SceneVerdict, "reason" | "puntaje" | "certeza" | "tipoImagen" | "caja">;
  consulta: string;
}

// Lo que se guarda de cada escena para la auditoria.
export interface EscenaAudit {
  numero: number;
  titulo_visual: string;
  alternativas: string[];
  especificidad: string;
  tipo_preferido: string;
  epoca?: number;
  lugar?: string;
  narracion: string;
  inicio: number;
  fin: number;
  tomas: number[];
  candidatos_por_fuente: Record<string, number>;
  rondas: { consulta: string; por_fuente: Record<string, number>; al_juez: number; aprobados: number; justificacion?: string }[];
  // Cada candidato rechazado, con el titulo de su archivo y la certeza del juez.
  rechazos: { fuente: string; id: string; titulo?: string; codigo: string; certeza?: string; motivo: string; puntaje: number }[];
  elegidos: { fuente: string; id: string; tipo: string; url: string; titulo?: string; puntaje: number; certeza: string; tipo_imagen: string; por_que: string; consulta: string }[];
  resultado: "real" | "recorte" | "ilustracion" | "rotulo" | "niebla" | "mapa" | "pendiente";
  ilustracion: boolean;
  intentos_ilustracion: string[];
  qa: string[];
  registro: string[];
}

export interface EscenaEstado {
  plan: EscenaPlan;
  // Tomas que necesitan imagen (las de mapa van con su mapa).
  tomas: ShotRow[];
  texto: string;
  materiales: Material[];
  intervalos: Intervalo[];
  audit: EscenaAudit;
}

export interface Resolucion {
  ctx: DocumentalContext;
  judge: Judge | null;
  descartes: Descartes;
  huellas: HuellaRegistry;
  usados: Set<string>;
  videoEscenas: Map<string, number[]>;
  contextos: Map<number, Omit<JudgeShot, "frase" | "clase" | "sujeto">>;
  estilo: EstiloSerie | null;
  idioma: "es" | "en";
  limite: number;
  ilustraciones: { generadas: number; aprobadas: number; enCurso?: number };
  aprobadas?: Aprobada[];
  reusos?: Map<string, number>;
  // Guarda el detalle de las escenas apenas se resuelve cada una.
  guardarParcial?: () => Promise<void>;
}

export function contextosDeEscenas(estados: EscenaEstado[], titulo: string | undefined, lugarHistoria: string | undefined): Resolucion["contextos"] {
  const epocas = shotEpochs(estados.map((e) => e.texto), estados.map((e) => e.plan.epoca));
  return new Map(
    estados.map((e, i) => {
      const ep = epocas[i]!;
      return [
        e.plan.numero,
        {
          epoca: ep,
          ...(ep.historico && ep.anio !== undefined ? { anio: ep.anio } : {}),
          ...(estados[i - 1] ? { fraseAnterior: estados[i - 1]!.texto.slice(-200) } : {}),
          ...(estados[i + 1] ? { fraseSiguiente: estados[i + 1]!.texto.slice(0, 200) } : {}),
          ...(titulo ? { titulo } : {}),
          ...(lugarHistoria ? { lugarHistoria } : {}),
          ...(e.plan.lugar ? { lugarEscena: e.plan.lugar } : {}),
          tituloVisual: e.plan.tituloVisual,
          especificidad: e.plan.especificidad,
        },
      ];
    })
  );
}

export function nuevoEstado(plan: EscenaPlan, todas: ShotRow[], tomas: ShotRow[]): EscenaEstado {
  const texto = todas.map((r) => r.text).join(" ");
  return {
    plan,
    tomas,
    texto,
    materiales: [],
    intervalos: [],
    audit: {
      numero: plan.numero,
      titulo_visual: plan.tituloVisual,
      alternativas: plan.alternativas,
      especificidad: plan.especificidad,
      tipo_preferido: plan.tipoPreferido,
      ...(plan.epoca !== undefined ? { epoca: plan.epoca } : {}),
      ...(plan.lugar ? { lugar: plan.lugar } : {}),
      narracion: texto,
      inicio: todas[0]?.start ?? 0,
      fin: todas[todas.length - 1]?.end ?? 0,
      tomas: todas.map((r) => r.order),
      candidatos_por_fuente: {},
      rondas: [],
      rechazos: [],
      elegidos: [],
      resultado: tomas.length ? "pendiente" : "mapa",
      ilustracion: false,
      intentos_ilustracion: [],
      qa: [],
      registro: [],
    },
  };
}

const juicioDe = (r: Resolucion, e: EscenaEstado): JudgeShot => ({ frase: e.texto, clase: "metraje", sujeto: e.plan.sujeto, ...(r.contextos.get(e.plan.numero) ?? {}) });

// Duracion en pantalla de cada toma: la imagen entra antes que su palabra
// (leadSeconds), asi que la toma empieza y termina un poco antes.
export function duracionesEnPantalla(todas: ShotRow[], tomas: ShotRow[]): number[] {
  const inicio = (i: number) => (i === 0 ? 0 : Math.max(0, todas[i]!.start - leadOf(todas[i]!.shot)));
  return tomas.map((t) => {
    const i = todas.findIndex((r) => r.id === t.id);
    // La ultima sigue hasta el final del audio (un poco mas que la ultima palabra).
    const fin = todas[i + 1] ? inicio(i + 1) : todas[i]!.end + 1.5;
    return Math.max(0.5, fin - inicio(i));
  });
}

// Tomas cuyo material es SOLO de ellas (ahi puede ir la foto sobre papel sin
// cortar un movimiento continuo).
export function tomasDeUnaImagen(e: EscenaEstado, todas: ShotRow[]): string[] {
  const porciones = porcionesDe(duracionesEnPantalla(todas, e.tomas), e.intervalos);
  return e.tomas.flatMap((t, i) => {
    const suyas = porciones.filter((p) => p.toma === i);
    const sola = suyas.length === 1 && porciones.filter((p) => p.material === suyas[0]!.material).length === 1;
    return sola ? [t.id] : [];
  });
}

// ---------- Archivos ----------

export function probeSeconds(url: string): Promise<number | null> {
  return new Promise((resolve) => {
    if (!ffmpegForNetwork) return resolve(null);
    const net = /^https?:/.test(url) ? ["-user_agent", WIKIMEDIA_UA, "-rw_timeout", "15000000"] : [];
    const proc = spawn(ffmpegForNetwork, ["-hide_banner", ...net, "-i", url], { windowsHide: true });
    let err = "";
    const timer = setTimeout(() => proc.kill("SIGKILL"), 30_000);
    proc.stderr.on("data", (c) => (err += c.toString()));
    proc.on("error", () => resolve(null));
    proc.on("close", () => {
      clearTimeout(timer);
      const m = err.match(/Duration: (\d+):(\d+):([\d.]+)/);
      resolve(m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : null);
    });
  });
}

// Brillo del cuadro (QA sin modelo): una placa negra o una imagen vacia no entra.
async function oscuroOVacio(c: VisualCandidate, workDir: string): Promise<string | null> {
  const out = path.join(workDir, `brillo-${Date.now()}-${Math.random().toString(36).slice(2)}.jpg`);
  try {
    const frame = await grabFrame(c.url, c.type, out).catch(() => null);
    return frame ? qaCode(await frameStats(frame)) : null;
  } catch {
    return null;
  } finally {
    await rm(out, { force: true }).catch(() => undefined);
  }
}

// ---------- YouTube ----------

function anotarBajada(ctx: DocumentalContext, medida: EsperaSlots, totalMs: number): void {
  const acc = (ctx.bajadas ??= { esperaMs: 0, bajandoMs: 0, porVia: {} });
  acc.esperaMs += medida.ms;
  acc.bajandoMs += Math.max(0, totalMs - medida.ms);
  for (const t of medida.tramos ?? []) {
    const v = (acc.porVia[t.via] ??= { n: 0, ms: 0 });
    v.n += 1;
    v.ms += t.ms;
  }
}

// Baja UN tramo, lo vuelve a juzgar con cuadros reales y lo sube a R2. Un tramo
// rechazado no se vuelve a bajar; un video de IA o ficcion sale del documental.
async function tramoDeYouTube(r: Resolucion, e: EscenaEstado, pick: VisualCandidate, t: number | undefined, segundos: number): Promise<Material | null> {
  const judge = r.judge!;
  const id = pick.external_id;
  const donde = `youtube ${id}${t !== undefined ? `@${Math.round(t)}s` : ""}`;
  const t0 = t ?? (pick.video_seconds ?? 100) * 0.3;
  if (r.descartes.fuera(pick, e.plan.numero) || r.descartes.tramoRechazado(id, t0)) return null;
  const medida: EsperaSlots = { ms: 0, por: {} };
  const desde = Date.now();
  let local: string | null = null;
  try {
    local = await esperaSlots.run(medida, () => downloadYouTubeSegment(pick, segundos, judge.workDir, 0.3, t));
  } catch (err) {
    e.audit.registro.push(`${donde}: fallo (${(err as Error).message.slice(0, 120)})`);
    // Roto (cortes, imagen fija, video caido): ese tramo no se reintenta.
    if (clasificar(err) === "roto") r.descartes.rechazarTramo(id, t0);
    return null;
  } finally {
    anotarBajada(r.ctx, medida, Date.now() - desde);
  }
  try {
    // Un tramo quieto que es una foto de archivo llega como .jpg: va como foto
    // (con movimiento de camara en el render), no como clip.
    const foto = /\.jpe?g$/i.test(local);
    const dur = foto ? null : await probeSeconds(local);
    const clip: VisualCandidate = { ...pick, type: foto ? "IMAGE" : "VIDEO", url: local, duration_seconds: dur ?? segundos, video_seconds: pick.video_seconds ?? pick.duration_seconds ?? 0, ...(foto ? { tipo_imagen: "foto_de_archivo" } : {}) };
    delete clip.thumb_url;
    delete clip.sheet_times;
    delete clip.sheet_path;
    delete clip.caja;
    const check = await judgeScene(judge.client, judge.model, juicioDe(r, e), e.plan, [clip], judge.workDir, judge.usage);
    const v = check.aprobados[0];
    if (!v) {
      const mal = check.verdicts[0];
      r.descartes.rechazarTramo(id, t0);
      if (mal?.code === "ficcion") r.descartes.rechazarVideo(id, mal.reason);
      if (mal) e.audit.rechazos.push({ fuente: "youtube", id: `${id}@${Math.round(t0)}`, ...(pick.title ? { titulo: pick.title.slice(0, 120) } : {}), codigo: mal.code, certeza: mal.certeza, motivo: mal.reason, puntaje: mal.puntaje });
      e.audit.registro.push(`${donde}: tramo rechazado (${mal ? `${mal.code}: ${mal.reason}` : "sin veredicto"})`);
      return null;
    }
    const url = await uploadYouTubeSegment(local, pick, r.ctx.projectId);
    if (foto) e.audit.registro.push(`${donde}: foto de archivo (imagen fija), se usa como foto`);
    return { cand: { ...clip, url, external_id: `${id}@t${Math.round(t0)}`, ...(t !== undefined ? { yt_start: t } : {}) }, ...(dur ? { segundos: dur } : {}), veredicto: v, consulta: pick.query };
  } catch (err) {
    e.audit.registro.push(`${donde}: fallo (${(err as Error).message.slice(0, 120)})`);
    return null;
  } finally {
    await rm(local, { force: true }).catch(() => undefined);
  }
}

// ---------- Una escena ----------

// Reserva el material (sincronico): dos escenas en paralelo nunca toman el mismo.
function reservar(r: Resolucion, e: EscenaEstado, c: VisualCandidate): boolean {
  if (r.descartes.fuera(c, e.plan.numero)) return false;
  if (c.provider === "youtube") {
    const escenas = r.videoEscenas.get(c.external_id) ?? [];
    if (escenas.includes(e.plan.numero)) return true;
    const max = (c.video_seconds ?? Infinity) < YT_CORTO_SEGUNDOS ? Math.min(2, YT_MAX_ESCENAS) : YT_MAX_ESCENAS;
    if (escenas.length >= max || escenas.some((n) => Math.abs(n - e.plan.numero) < 2)) return false;
    r.videoEscenas.set(c.external_id, [...escenas, e.plan.numero]);
    return true;
  }
  const k = Descartes.clave(c);
  const t = claveTitulo(c);
  if (r.usados.has(k) || r.usados.has(c.url) || (t && r.usados.has(t))) return false;
  r.usados.add(k);
  r.usados.add(c.url);
  if (t) r.usados.add(t);
  return true;
}

function soltarVideo(r: Resolucion, e: EscenaEstado, id: string): void {
  r.videoEscenas.set(id, (r.videoEscenas.get(id) ?? []).filter((n) => n !== e.plan.numero));
}

// Pasa un candidato aprobado a material: baja y vuelve a juzgar los tramos de
// YouTube, mide los clips y descarta repetidos y oscuros.
async function materializar(r: Resolucion, e: EscenaEstado, c: VisualCandidate, v: SceneVerdict, consulta: string, faltan: number, largoToma: number): Promise<Material[]> {
  const judge = r.judge!;
  if (!reservar(r, e, c)) return [];
  const out: Material[] = [];
  const aceptar = async (m: Material): Promise<void> => {
    const mal = await oscuroOVacio(m.cand, judge.workDir);
    if (mal) {
      // De YouTube cae el tramo, no el video entero.
      if (m.cand.provider === "youtube") r.descartes.rechazarTramo(c.external_id, m.cand.yt_start ?? 0);
      else r.descartes.rechazar(m.cand);
      r.descartes.rechazarUrl(m.cand.url);
      e.audit.registro.push(`${m.cand.provider} ${m.cand.external_id}: ${mal} (QA de brillo)`);
      return;
    }
    const dup = r.huellas.claim(`${m.cand.provider}:${m.cand.external_id}`, await fingerprint(m.cand.url, m.cand.type, m.cand.duration_seconds));
    if (dup) {
      e.audit.registro.push(`${m.cand.provider} ${m.cand.external_id}: repetido de ${dup}`);
      return;
    }
    out.push({ ...m, consulta });
  };
  if (c.provider === "youtube") {
    const pick = v.logoCorner ? { ...c, logo_corner: v.logoCorner } : c;
    const cuadros = [...new Set([v.frame, ...(v.goodFrames ?? [])].filter((n): n is number => n !== undefined))];
    const momentos: (number | undefined)[] = cuadros.map((n) => c.sheet_times?.[n - 1]).filter((t): t is number => t !== undefined);
    if (!momentos.length) momentos.push(undefined);
    const tomados: number[] = [];
    // Hasta `faltan` momentos del mismo video (mismo sujeto), separados.
    for (const t of momentos.slice(0, 4)) {
      if (out.length >= faltan || frenoYoutube.abierto() || r.descartes.fuera(c, e.plan.numero)) break;
      if (t !== undefined && tomados.some((x) => Math.abs(x - t) < MOMENTO_SEPARACION)) continue;
      const m = await tramoDeYouTube(r, e, pick, t, Math.max(largoToma + 1.5, 5));
      if (!m) continue;
      if (t !== undefined) tomados.push(t);
      await aceptar(m);
    }
    if (out.length === 0) soltarVideo(r, e, c.external_id);
    return out;
  }
  let segundos: number | undefined;
  if (c.type === "VIDEO") {
    segundos = (await probeSeconds(c.url)) ?? undefined;
    if (!segundos) {
      e.audit.registro.push(`${c.provider} ${c.external_id}: no se pudo medir el clip`);
      return [];
    }
  }
  await aceptar({ cand: { ...c, ...(segundos ? { duration_seconds: segundos } : {}), ...(v.caja ? { caja: v.caja } : {}), tipo_imagen: v.tipoImagen }, ...(segundos ? { segundos } : {}), veredicto: v, consulta });
  return out;
}

function fuenteDe(c: VisualCandidate): string {
  return c.provider === "archive_org" ? "archive" : c.provider;
}

// Una ronda: buscar con esta consulta, juzgar y materializar lo aprobado.
async function ronda(r: Resolucion, e: EscenaEstado, consulta: string, primera: boolean, duraciones: number[], plan: EscenaPlan = e.plan): Promise<void> {
  const judge = r.judge!;
  const b = await buscarEscena(plan, consulta, {
    primera,
    idioma: r.idioma,
    biblioteca: r.ctx.library,
    fuera: (c) => r.descartes.fuera(c, e.plan.numero) || (c.provider !== "youtube" && (r.usados.has(Descartes.clave(c)) || r.usados.has(c.url))),
  });
  const porFuente = Object.fromEntries(Object.entries(b.listas).flatMap(([f, l]) => (l?.length ? [[f, l.length]] : [])));
  for (const [f, n] of Object.entries(porFuente)) e.audit.candidatos_por_fuente[f] = (e.audit.candidatos_por_fuente[f] ?? 0) + n;
  const fila: EscenaAudit["rondas"][number] = { consulta, por_fuente: porFuente, al_juez: b.candidatos.length, aprobados: 0 };
  e.audit.rondas.push(fila);
  if (!b.candidatos.length) return;
  const juzgar = () => judgeScene(judge.client, judge.model, { ...juicioDe(r, e), especificidad: plan.especificidad }, plan, b.candidatos, judge.workDir, judge.usage).catch((err) => {
    console.warn(`[escena ${e.plan.numero}] el juez fallo: ${(err as Error).message}`);
    return null;
  });
  // Un error tecnico del juez se reintenta una vez; nunca se acepta sin juzgar.
  const res = (await juzgar()) ?? (await juzgar());
  if (!res) {
    fila.justificacion = "el juez fallo 2 veces: no se acepta nada sin juzgar";
    return;
  }
  fila.aprobados = res.aprobados.length;
  if (res.justification) fila.justificacion = res.justification;
  const ok = new Set(res.aprobados.map((v) => v.index));
  for (const v of res.verdicts) {
    if (ok.has(v.index)) continue;
    const c = b.candidatos[v.index]!;
    e.audit.rechazos.push({ fuente: fuenteDe(c), id: c.external_id, ...(c.title ? { titulo: c.title.slice(0, 120) } : {}), codigo: v.code === "ok" ? "puntaje_o_duda" : v.code, certeza: v.certeza, motivo: v.reason, puntaje: v.puntaje });
    // Lo rechazado no vuelve: para todo el video si es propio de la imagen.
    if (v.code === "ficcion" && c.provider === "youtube") r.descartes.rechazarVideo(c.external_id, v.reason);
    else if (RECHAZO_PROPIO.has(v.code) || v.code === "ficcion") r.descartes.rechazar(c);
    else if (v.code !== "sin_ver") r.descartes.rechazarEn(e.plan.numero, c);
  }
  const largoToma = Math.max(...duraciones);
  const quiero = Math.min(MAX_MATERIALES, duraciones.length);
  for (const v of res.aprobados) {
    const listo = e.materiales.length >= quiero && repartirTomas(duraciones, durs(e.materiales)) !== null;
    if (listo) break;
    const nuevos = await materializar(r, e, b.candidatos[v.index]!, v, consulta, Math.max(1, quiero - e.materiales.length), largoToma);
    e.materiales.push(...nuevos);
    if (e.materiales.length >= quiero + 1) break;
  }
}

const durs = (m: Material[]) => m.map((x) => ({ tipo: x.cand.type, ...(x.segundos !== undefined ? { segundos: x.segundos } : {}) }));

async function ilustrar(r: Resolucion, e: EscenaEstado): Promise<Material | null> {
  const judge = r.judge;
  if (!judge || !r.estilo || !(await ilustracionDisponible(r.ctx.userId))) {
    e.audit.intentos_ilustracion.push("no disponible");
    return null;
  }
  const contexto = r.contextos.get(e.plan.numero);
  let corregir: string | undefined;
  for (let intento = 0; intento < 2; intento++) {
    // Tope por video (barato): se reserva el lugar antes de generar, asi dos
    // escenas en paralelo no lo pasan.
    const il = r.ilustraciones;
    if (il.aprobadas + (il.enCurso ?? 0) >= MAX_ILUSTRACIONES || il.generadas >= MAX_ILUSTRACIONES + 3) {
      e.audit.intentos_ilustracion.push(`tope de ${MAX_ILUSTRACIONES} ilustraciones por video`);
      return null;
    }
    il.enCurso = (il.enCurso ?? 0) + 1;
    try {
      const prompt = promptIlustracion(r.estilo, e.plan, { narracion: e.texto, anio: contexto?.anio, lugar: r.ctx.storyPlace, corregir });
      const cand = await generarIlustracion(prompt, e.plan, { userId: r.ctx.userId, jobId: r.ctx.jobId });
      r.ilustraciones.generadas += 1;
      const check = await judgeScene(judge.client, judge.model, juicioDe(r, e), { ...e.plan, especificidad: "especifica" }, [cand], judge.workDir, judge.usage, { ilustracion: true });
      const v = check.aprobados[0];
      if (v) {
        r.ilustraciones.aprobadas += 1;
        e.audit.intentos_ilustracion.push(`aprobada (${v.puntaje})`);
        return { cand: { ...cand, ...(v.caja ? { caja: v.caja } : {}), tipo_imagen: "ilustracion" }, veredicto: v, consulta: "ilustracion" };
      }
      const mal = check.verdicts[0];
      corregir = mal ? `${mal.code}: ${mal.reason}` : undefined;
      e.audit.intentos_ilustracion.push(`rechazada (${corregir ?? "sin veredicto"})`);
    } catch (err) {
      e.audit.intentos_ilustracion.push(`fallo (${(err as Error).message.slice(0, 120)})`);
      // Sin saldo no hay segundo intento.
      if (/402|insufficient/i.test((err as Error).message)) return null;
    } finally {
      il.enCurso = Math.max(0, (il.enCurso ?? 1) - 1);
    }
  }
  return null;
}

const normLugar = (s?: string) => (s ?? "").normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().split(",")[0]!.trim();

// Paso 4: recorte de un material aprobado del mismo lugar, en otra escena
// lejana. El juez lo mira como generica (el tipo de cosa del lugar).
async function intentarRecorte(r: Resolucion, e: EscenaEstado, duraciones: number[]): Promise<boolean> {
  const judge = r.judge;
  if (!judge || !r.aprobadas?.length) return false;
  const reusos = (r.reusos ??= new Map());
  const lugar = normLugar(e.plan.lugar);
  const pool = r.aprobadas
    .filter((a) => Math.abs(a.escena - e.plan.numero) >= REUSO_DISTANCIA && a.m.cand.type === "IMAGE" && !r.descartes.fuera(a.m.cand) && (reusos.get(a.m.cand.url) ?? 0) < 1)
    .filter((a) => !lugar || normLugar(a.lugar) === lugar)
    .slice(0, REUSO_MAX_CANDIDATOS);
  if (!pool.length) return false;
  const cands: VisualCandidate[] = pool.map((a) => ({ ...a.m.cand, crop: encuadreDeReuso(a.m.cand.caja, reusos.size), crop_of: a.orden }));
  const plan: EscenaPlan = { ...e.plan, especificidad: "generica" };
  const res = await judgeScene(judge.client, judge.model, { ...juicioDe(r, e), especificidad: "generica" }, plan, cands, judge.workDir, judge.usage).catch(() => null);
  const v = res?.aprobados[0];
  if (!v) {
    e.audit.registro.push(`recorte: ${pool.length} materiales del lugar, ninguno aprobado`);
    return false;
  }
  const a = pool[v.index]!;
  if ((reusos.get(a.m.cand.url) ?? 0) >= 1) return false;
  reusos.set(a.m.cand.url, 1);
  e.materiales = [{ cand: cands[v.index]!, veredicto: v, consulta: `recorte de la escena ${a.escena}` }];
  const reparto = repartirTomas(duraciones, durs(e.materiales));
  if (!reparto) return false;
  await cerrarConMaterial(r, e, duraciones, reparto, "recorte");
  return true;
}

// Pasos 5-7: ilustracion (con tope), rotulo sobre una imagen del lugar
// desenfocada, y niebla si no hay nada aprobado en todo el video.
async function cerrarSinMaterial(r: Resolucion, e: EscenaEstado, duraciones: number[]): Promise<void> {
  const ilu = await ilustrar(r, e);
  if (ilu) {
    e.materiales = [ilu];
    const reparto = repartirTomas(duraciones, durs(e.materiales));
    if (reparto) return cerrarConMaterial(r, e, duraciones, reparto, "ilustracion");
  }
  const lugar = normLugar(e.plan.lugar);
  const fondo = (r.aprobadas ?? [])
    .filter((a) => a.m.cand.type === "IMAGE" && !r.descartes.fuera(a.m.cand))
    .sort((x, y) => Number(normLugar(y.lugar) === lugar) - Number(normLugar(x.lugar) === lugar) || Math.abs(x.escena - e.plan.numero) - Math.abs(y.escena - e.plan.numero))[0];
  if (fondo) {
    e.materiales = [{ cand: { ...fondo.m.cand, crop: { x: 0.5, y: 0.5, zoom: 1.15, blur: true }, crop_of: fondo.orden }, veredicto: fondo.m.veredicto, consulta: `fondo desenfocado de la escena ${fondo.escena}` }];
    const reparto = repartirTomas(duraciones, durs(e.materiales));
    if (reparto) return cerrarConMaterial(r, e, duraciones, reparto, "rotulo");
  }
  e.materiales = [];
  e.intervalos = [];
  e.audit.resultado = "niebla";
  e.audit.ilustracion = false;
  e.audit.elegidos = [];
}

// sinBusqueda: el QA ya no da mas vueltas, va directo al rescate.
// final: si la busqueda no alcanza, rescata ya (QA); si no, la escena queda
// "pendiente" para la segunda pasada de resolverTodas.
export async function resolverEscena(r: Resolucion, e: EscenaEstado, todas: ShotRow[], opts: { sinBusqueda?: boolean; final?: boolean } = {}): Promise<void> {
  if (!e.tomas.length) return;
  const duraciones = duracionesEnPantalla(todas, e.tomas);
  e.materiales = opts.sinBusqueda ? [] : e.materiales.filter((m) => !r.descartes.fuera(m.cand) && m.cand.provider !== "ilustracion" && !m.cand.crop_of);
  let reparto = repartirTomas(duraciones, durs(e.materiales));
  if (!reparto && r.judge && !opts.sinBusqueda) {
    // Lo aprobado de una ronda alcanza; si no (o el clip es corto), la siguiente.
    const reserva = consultaSinNombres(e.plan.tituloVisual, e.plan.lugar ?? r.ctx.storyPlace);
    const consultas: { q: string; plan: EscenaPlan }[] = [
      ...[e.plan.tituloVisual, ...e.plan.alternativas].map((q) => ({ q, plan: e.plan })),
      ...(reserva && !e.plan.alternativas.includes(reserva) ? [{ q: reserva, plan: { ...e.plan, especificidad: "generica" as const } }] : []),
    ];
    for (const [i, { q, plan }] of consultas.entries()) {
      if (Date.now() > r.limite) {
        e.audit.registro.push("se paso el presupuesto de busqueda");
        break;
      }
      await ronda(r, e, q, i === 0, duraciones, plan);
      reparto = repartirTomas(duraciones, durs(e.materiales));
      if (reparto) break;
    }
  }
  if (!reparto) {
    e.materiales = [];
    e.intervalos = [];
    if (!opts.final) return;
    if (await intentarRecorte(r, e, duraciones)) return;
    return cerrarSinMaterial(r, e, duraciones);
  }
  return cerrarConMaterial(r, e, duraciones, reparto, "real");
}

async function cerrarConMaterial(r: Resolucion, e: EscenaEstado, duraciones: number[], reparto: Intervalo[], resultado: "real" | "recorte" | "ilustracion" | "rotulo"): Promise<void> {
  e.intervalos = reparto;
  // Solo lo que de verdad queda en pantalla.
  const usados = [...new Set(reparto.map((x) => x.material))];
  const enPantalla = usados.map((i) => e.materiales[i]!);
  e.audit.ilustracion = enPantalla.some((m) => m.cand.provider === "ilustracion");
  e.audit.resultado = resultado === "real" && e.audit.ilustracion ? "ilustracion" : resultado;
  // Lo real y propio de la escena queda disponible para recortes y fondos.
  if (resultado === "real") {
    const lista = (r.aprobadas ??= []);
    for (const m of enPantalla) if (m.cand.provider !== "ilustracion" && !m.cand.crop_of) lista.push({ escena: e.plan.numero, ...(e.plan.lugar ? { lugar: e.plan.lugar } : {}), orden: e.tomas[0]?.order ?? 0, m });
  }
  e.audit.elegidos = enPantalla.map((m) => ({
    fuente: fuenteDe(m.cand),
    id: m.cand.external_id,
    tipo: m.cand.type,
    url: m.cand.url,
    ...(m.cand.title ? { titulo: m.cand.title } : {}),
    puntaje: puntajeFinal({ puntaje: m.veredicto.puntaje, texto: false, tipoImagen: m.veredicto.tipoImagen }, e.plan.tituloVisual),
    certeza: m.veredicto.certeza,
    tipo_imagen: m.veredicto.tipoImagen,
    por_que: m.veredicto.reason,
    consulta: m.consulta,
  }));
  await guardarEscena(r, e, duraciones);
}

// Las tomas de la escena, con su parte de cada material.
async function guardarEscena(r: Resolucion, e: EscenaEstado, duraciones: number[]): Promise<void> {
  const porciones = porcionesDe(duraciones, e.intervalos);
  const un = e.intervalos.length === 1;
  const filas = e.tomas.flatMap((row, i) =>
    porciones
      .filter((p) => p.toma === i)
      .map((p, sequence) => {
        const m = e.materiales[p.material]!;
        const c = m.cand;
        // Foto: si el juez marco al sujeto, un encuadre que lo contiene entero;
        // el MISMO en todas las tomas (un solo movimiento continuo).
        const encuadre = c.type === "IMAGE" && un && c.caja ? recorteDeSujeto(c.caja, 1.12) : null;
        const crop = c.crop ?? encuadre ?? (c.type === "VIDEO" && p.desdeMaterial > 0.05 ? { x: 0.5, y: 0.5, zoom: 1, t: Math.round(p.desdeMaterial * 100) / 100 } : null);
        return {
          video_project_id: r.ctx.projectId,
          scene_id: row.id,
          type: c.type,
          storage_key: c.url,
          metadata: {
            kind: "documental",
            provider: c.provider,
            external_id: c.external_id,
            url: c.source_page,
            license: c.license,
            ...(c.license_url ? { license_url: c.license_url } : {}),
            ...(c.author ? { author: c.author } : {}),
            ...(c.title ? { title: c.title } : {}),
            credito: nivelLicencia(c.license, c.provider),
            ...(c.provider === "ilustracion" ? { ilustracion: true, estilo: r.estilo } : {}),
            keyword: c.query,
            shot_class: row.shot.clase,
            escena: e.plan.numero,
            // Mismo material a lo largo de la escena: el render lo une en un
            // solo movimiento (sin saltos entre tomas).
            continuo: `${e.plan.numero}:${p.material}`,
            sequence,
            duration_seconds: p.segundos,
            ...(m.segundos ? { source_duration_seconds: m.segundos } : {}),
            ...(c.video_seconds ? { video_seconds: c.video_seconds } : {}),
            ...(crop ? { crop } : {}),
            ...(c.crop_of !== undefined ? { crop_of: c.crop_of } : {}),
            ...(e.audit.resultado === "rotulo" ? { relleno: "rotulo" } : {}),
            ...(c.caja ? { caja: c.caja } : {}),
            tipo_imagen: c.tipo_imagen ?? m.veredicto.tipoImagen,
            ...(c.yt_start !== undefined ? { start_seconds: Math.round(c.yt_start), source_url_t: `${c.source_page}&t=${Math.round(c.yt_start)}s` } : {}),
            qa: {
              code: "ok",
              reason: m.veredicto.reason,
              source: fuenteDe(c),
              puntaje: m.veredicto.puntaje,
              rejected: e.audit.rechazos.slice(0, 30).map((x, index) => ({ index, code: x.codigo, reason: `${x.fuente}/${x.id}: ${x.motivo}` })),
              juicios: e.audit.rondas.flatMap((x) => (x.justificacion ? [`"${x.consulta}" (${x.al_juez} candidatos): ${x.justificacion}`] : [])).slice(0, 20),
            },
          },
        };
      })
  );
  await borrarTomas(e);
  const { error } = await supabase.from("assets").insert(filas);
  if (error) throw new Error(error.message);
}

async function borrarTomas(e: EscenaEstado): Promise<void> {
  if (!e.tomas.length) return;
  const { error } = await supabase.from("assets").delete().in("scene_id", e.tomas.map((t) => t.id)).in("type", ["VIDEO", "IMAGE"]);
  if (error) throw new Error(error.message);
}

export async function resolverTodas(r: Resolucion, estados: EscenaEstado[], todas: ShotRow[], onProgress: (done: number) => Promise<void>): Promise<void> {
  r.limite = Date.now() + Math.max(BUSQUEDA_MS, estados.length * BUSQUEDA_MS_POR_ESCENA);
  let done = 0;
  await mapWithConcurrency(estados, ESCENAS_A_LA_VEZ, async (e) => {
    await resolverEscena(r, e, todas).catch((err) => {
      console.warn(`[escena ${e.plan.numero}] fallo: ${(err as Error).message}`);
      e.audit.registro.push(`fallo: ${(err as Error).message.slice(0, 200)}`);
      if (e.audit.resultado === "pendiente") e.audit.resultado = "niebla";
    });
    if (e.audit.resultado !== "pendiente") done += 1;
    await r.guardarParcial?.().catch((err) => console.warn(`[escena ${e.plan.numero}] no se pudo guardar el detalle: ${(err as Error).message}`));
    logEscena(e);
    await onProgress(done);
  });
  // Segunda pasada: con todo lo aprobado a la vista. Primero los recortes
  // (gratis), despues ilustraciones con tope (especificas y largas primero),
  // y el resto, rotulo sobre fondo desenfocado.
  const faltan = estados.filter((e) => e.audit.resultado === "pendiente" && e.tomas.length);
  if (faltan.length) console.log(`[documental] ${r.ctx.projectId}: segunda pasada para ${faltan.length} escenas sin material (recorte, ilustracion con tope ${MAX_ILUSTRACIONES}, rotulo)`);
  const pasada = async (e: EscenaEstado, paso: (e: EscenaEstado, d: number[]) => Promise<unknown>) => {
    try {
      await paso(e, duracionesEnPantalla(todas, e.tomas));
    } catch (err) {
      console.warn(`[escena ${e.plan.numero}] fallo en la segunda pasada: ${(err as Error).message}`);
      e.audit.registro.push(`fallo en la segunda pasada: ${(err as Error).message.slice(0, 200)}`);
    }
  };
  await mapWithConcurrency(faltan, 4, (e) => pasada(e, (x, d) => intentarRecorte(r, x, d)));
  const sinRecorte = faltan
    .filter((e) => e.audit.resultado === "pendiente")
    .sort((a, b) => Number(b.plan.especificidad === "especifica") - Number(a.plan.especificidad === "especifica") || b.audit.fin - b.audit.inicio - (a.audit.fin - a.audit.inicio));
  await mapWithConcurrency(sinRecorte, 2, (e) => pasada(e, (x, d) => cerrarSinMaterial(r, x, d)));
  for (const e of faltan) {
    if (e.audit.resultado === "pendiente") e.audit.resultado = "niebla";
    done += 1;
    logEscena(e);
    await onProgress(done);
  }
  await r.guardarParcial?.().catch(() => undefined);
}

function logEscena(e: EscenaEstado): void {
  console.log(`[escena ${e.plan.numero}] "${e.plan.tituloVisual}" (${e.plan.especificidad}): ${e.audit.resultado}${e.audit.elegidos.length ? ` <- ${e.audit.elegidos.map((x) => `${x.fuente}${x.consulta.startsWith("recorte") || x.consulta.startsWith("fondo") ? ` (${x.consulta})` : ""}`).join(", ")}` : ""}`);
}

// ---------- QA final ----------

// Un material por item. Lo que el QA rechaza sale de los candidatos, se
// invalidan TODOS sus usos y las escenas afectadas se vuelven a resolver.
export async function qaDeEscenas(r: Resolucion, estados: EscenaEstado[], todas: ShotRow[], principales: string[]): Promise<{ decisiones: (QaDecision & { escena: number; url: string })[]; rechazados: number }> {
  const judge = r.judge;
  if (!judge) return { decisiones: [], rechazados: 0 };
  const todasDec: (QaDecision & { escena: number; url: string })[] = [];
  let rechazados = 0;
  let obras: { order: number; obra: string | null; sitio: boolean; text: string; escena?: number; titulo?: string }[] = [];
  const conImagen = (e: EscenaEstado) => e.audit.resultado === "real" || e.audit.resultado === "recorte" || e.audit.resultado === "ilustracion";
  let pendientes = estados.filter(conImagen);
  for (let vuelta = 0; vuelta <= QA_REINTENTOS && pendientes.length; vuelta++) {
    const de = new Map<string, { e: EscenaEstado; m: Material }>();
    const items: QaItem[] = pendientes.flatMap((e) =>
      [...new Set(e.intervalos.map((x) => x.material))].flatMap((i) => {
        const m = e.materiales[i]!;
        // Las ilustraciones ya las juzgo su propio juez (no son material real).
        if (m.cand.provider === "ilustracion") return [];
        const clave = `${e.plan.numero}#${i}`;
        de.set(clave, { e, m });
        return [
          {
            sceneId: clave,
            order: e.plan.numero * 10 + i,
            shot: juicioDe(r, e),
            url: m.cand.url,
            type: m.cand.type,
            ...(m.segundos ? { durationSeconds: Math.min(m.segundos, 12) } : {}),
            ...(m.cand.title ? { sourceTitle: m.cand.title } : {}),
            rescue: e.plan.especificidad === "generica",
            escena: e.plan.numero,
            tituloVisual: e.plan.tituloVisual,
          },
        ];
      })
    );
    if (!items.length) break;
    const { decisions, obras: quedan } = await runQaFinal(judge.client, judge.qaModel ?? judge.model, items, judge.workDir, judge.usage, vuelta, obras, principales);
    obras = quedan;
    const malas = decisions.filter((d) => d.malo);
    for (const d of decisions) {
      const x = de.get(d.sceneId)!;
      todasDec.push({ ...d, escena: x.e.plan.numero, url: x.m.cand.url });
      if (d.malo) x.e.audit.qa.push(`ronda ${vuelta}: ${d.final} (${d.por}) en ${x.m.cand.provider} ${x.m.cand.external_id}`);
    }
    console.log(`[documental] ${r.ctx.projectId}: QA final ronda ${vuelta}: ${items.length} materiales, ${malas.length} rechazados`);
    if (!malas.length) break;
    rechazados += malas.length;
    // Fuera de los candidatos, para todo el documental.
    const urls = malas.map((d) => {
      const { m } = de.get(d.sceneId)!;
      if (m.cand.provider === "youtube") r.descartes.rechazarTramo(m.cand.external_id.split("@")[0]!, m.cand.yt_start ?? 0);
      else r.descartes.rechazar(m.cand);
      r.descartes.rechazarUrl(m.cand.url);
      return m.cand.url;
    });
    const afectadas = escenasAfectadas(usosDe(estados, todas), urls);
    const rehacer = estados.filter((e) => afectadas.has(e.plan.numero));
    r.limite = Math.max(r.limite, Date.now() + rehacer.length * BUSQUEDA_MS_POR_ESCENA);
    await mapWithConcurrency(rehacer, ESCENAS_A_LA_VEZ, async (e) => {
      await borrarTomas(e);
      e.intervalos = [];
      // Sin mas reintentos: directo al rescate (recorte, ilustracion, rotulo).
      await resolverEscena(r, e, todas, { sinBusqueda: vuelta === QA_REINTENTOS, final: true }).catch((err) => {
        e.audit.registro.push(`fallo al rehacer: ${(err as Error).message.slice(0, 200)}`);
        e.audit.resultado = "niebla";
      });
    });
    pendientes = rehacer.filter(conImagen);
  }
  return { decisiones: todasDec, rechazados };
}

function usosDe(estados: EscenaEstado[], todas: ShotRow[]): UsoMaterial[] {
  const orden = new Map(todas.map((t) => [t.id, t.order]));
  return estados.flatMap((e) =>
    [...new Set(e.intervalos.map((x) => x.material))].flatMap((i) =>
      e.tomas.map((t) => ({ escena: e.plan.numero, fila: t.id, url: e.materiales[i]!.cand.url, orden: orden.get(t.id) ?? 0, ...(e.materiales[i]!.cand.crop_of !== undefined ? { cropOf: e.materiales[i]!.cand.crop_of! } : {}) }))
    )
  );
}
