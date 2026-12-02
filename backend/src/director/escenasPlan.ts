import type Anthropic from "@anthropic-ai/sdk";
import { callTool, type Usage } from "./director.js";
import type { Phrase } from "./phrases.js";
import { yearOf } from "../lib/epoca.js";
import { alternativasDe, cubrir, escenasMezcladas, limpiarTitulo, mismoSujeto, partirLargas, separarIdeas, type EscenaPlan, type FraseEscena } from "../pipeline/escenas.js";

// PRIMERA PASADA del montajista: el guion entero se divide en ESCENAS (una idea
// cada una, 2 a 4 frases, 8 a 20 s) con su titulo visual. La segunda pasada
// (montajista.ts) planea las tomas y los graficos de a ~10 escenas, viendo los
// titulos de las de antes y despues.

const MAX_TOKENS = 48000;
// Guiones largos: de a ~10 minutos, con los titulos del pedazo anterior.
const PEDAZO_SEGUNDOS = 660;

const SYSTEM = `Sos el montajista de un documental hecho con material real. Primero dividis la narracion en ESCENAS.

Una escena = UNA idea: un solo sujeto, 2 a 4 frases, unos 8 a 20 segundos, una imagen. Si una frase habla de OTRO sujeto, es OTRA escena, aunque sea corta. Ejemplo: "Dionisio Pulido esta en su parcela" y "desde hace semanas la region tiembla" son DOS escenas (el campesino; los temblores). Si te dan ganas de escribir "y ademas", son dos.

Cada escena:
- desde / hasta: numeros de palabra, siempre en limites de frase. Las escenas van en orden, sin huecos, y cubren todo.
- sujeto: de que habla, en el idioma de la narracion.
- titulo_visual: lo que TIENE que verse, como lo etiquetaria un fotografo o un archivista. En ingles, de 2 a 5 palabras, el sujeto primero ("Paricutin volcano eruption 1943", "Nuevo San Juan community assembly"). Los nombres propios con mayuscula; las demas palabras en minuscula. Sin palabras de estilo ni de camara ("cinematic", "4K", "aerial drone shot"). NUNCA el objeto de una comparacion ("mas del doble que la Torre Latinoamericana" se ve el volcan, no la torre), ni una estadistica ni un concepto: si el guion dice "el doble que Paris", se ve el territorio, no Paris; si dice "la riqueza se siembra", se ve la empresa o la gente, no una siembra. En una frase abstracta, el lugar o la gente concreta de la que se habla.
- alternativas: 2 o 3 busquedas mas que cambian la descripcion y CONSERVAN los nombres, las fechas y los lugares del titulo.
- tipo_preferido: "video" para procesos y movimiento; "imagen" para personas, documentos y momentos historicos.
- epoca: el anio SOLO si la imagen tiene que ser de ese momento. Una roca, una ruina o un bosque que siguen ahi no llevan epoca.
- lugar: donde pasa la escena ("Angahuan, Michoacan, Mexico").
- especificidad: "especifica" SOLO si el sujeto se puede reconocer en una imagen Y es razonable que exista una foto o un video de el: una persona con fotos conocidas, un edificio, un lugar, un objeto, un hecho con registro de archivo (la erupcion de 1943). Si la frase cuenta algo que nadie fotografio (los temblores previos, un sendero, una decision, una asamblea sin registro, una emocion), es "generica": del lugar y la epoca de la escena. Ante la duda, "generica": se acepta material del mismo lugar y epoca y, si no hay, una ilustracion.
- Lugares con el mismo nombre son distintos: un pueblo viejo (sepultado, abandonado) y el pueblo nuevo que lo reemplazo. El titulo visual y el lugar dicen cual ("San Juan Parangaricutiro ruins" no es "Nuevo San Juan").
- query_local: la busqueda para YouTube en el idioma del lugar. articulo: titulo exacto del articulo de Wikipedia que mejor la ilustra. entidad: el nombre propio exacto, si hay.
- frases: UNA entrada por cada frase de la escena, con "desde" y "hasta" (numeros de palabra) y "sujeto_en": de que habla ESA frase, en ingles, 2 a 5 palabras. Si sigue hablando del sujeto de la escena, repeti EXACTAMENTE el titulo_visual. Si habla de otra cosa, esa frase tiene que ir en otra escena.

El lugar y el tema del video mandan: ninguna escena se desvia a otro pais o a otra historia salvo que la narracion lo haga.

Entrega UNA sola vez con submit_scenes.`;

const TOOL: Anthropic.Tool = {
  name: "submit_scenes",
  description: "Entrega las escenas del documental.",
  input_schema: {
    type: "object",
    properties: {
      escenas: {
        type: "array",
        items: {
          type: "object",
          properties: {
            desde: { type: "number" },
            hasta: { type: "number" },
            sujeto: { type: "string" },
            titulo_visual: { type: "string" },
            alternativas: { type: "array", items: { type: "string" } },
            tipo_preferido: { type: "string", enum: ["video", "imagen"] },
            epoca: { type: "number" },
            lugar: { type: "string" },
            especificidad: { type: "string", enum: ["especifica", "generica"] },
            query_local: { type: "string" },
            articulo: { type: "string" },
            entidad: { type: "string" },
            frases: {
              type: "array",
              items: { type: "object", properties: { desde: { type: "number" }, hasta: { type: "number" }, sujeto_en: { type: "string" } }, required: ["desde", "hasta", "sujeto_en"] },
            },
          },
          required: ["desde", "hasta", "sujeto", "titulo_visual", "alternativas", "tipo_preferido", "especificidad", "frases"],
        },
      },
    },
    required: ["escenas"],
  } as Anthropic.Tool.InputSchema,
};

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");

// Campos de busqueda de una escena (los escriben las dos pasadas).
export function camposBusqueda(raw: Record<string, unknown>): Partial<EscenaPlan> & { tituloVisual: string } {
  const titulo = limpiarTitulo(str(raw.titulo_visual));
  const epoca = typeof raw.epoca === "number" && raw.epoca > -3000 && raw.epoca < 2100 && raw.epoca !== 0 ? Math.round(raw.epoca) : undefined;
  return {
    tituloVisual: titulo,
    alternativas: alternativasDe(titulo, raw.alternativas),
    ...(raw.tipo_preferido === "video" || raw.tipo_preferido === "imagen" ? { tipoPreferido: raw.tipo_preferido } : {}),
    ...(raw.especificidad === "especifica" || raw.especificidad === "generica" ? { especificidad: raw.especificidad } : {}),
    ...(epoca !== undefined ? { epoca } : {}),
    ...(str(raw.lugar) ? { lugar: str(raw.lugar).slice(0, 120) } : {}),
    ...(str(raw.query_local) ? { queryLocal: str(raw.query_local).slice(0, 120) } : {}),
    ...(str(raw.articulo) ? { articulo: str(raw.articulo).slice(0, 120) } : {}),
    ...(str(raw.entidad) ? { entidad: str(raw.entidad).slice(0, 120) } : {}),
  };
}

export function parseEscenas(raw: Record<string, unknown> | undefined, total: number): EscenaPlan[] {
  const idx = (v: unknown) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(total - 1, Math.max(0, Math.round(n) - 1)) : null;
  };
  const out: EscenaPlan[] = [];
  for (const item of (raw?.escenas as Record<string, unknown>[] | undefined) ?? []) {
    const from = idx(item.desde);
    const to = idx(item.hasta);
    const campos = camposBusqueda(item);
    if (from === null || to === null || !campos.tituloVisual) continue;
    const frases: FraseEscena[] = ((item.frases as Record<string, unknown>[] | undefined) ?? []).flatMap((f) => {
      const a = idx(f.desde);
      const b = idx(f.hasta);
      return a === null || b === null ? [] : [{ from: Math.min(a, b), to: Math.max(a, b), sujeto: str(f.sujeto_en) }];
    });
    out.push({
      numero: out.length + 1,
      from: Math.min(from, to),
      to: Math.max(from, to),
      sujeto: str(item.sujeto) || campos.tituloVisual,
      alternativas: [],
      tipoPreferido: "imagen",
      especificidad: "especifica",
      frases: frases.sort((a, b) => a.from - b.from),
      ...campos,
    });
  }
  return out;
}

// La epoca del plan vale solo si la voz dice un anio en esa escena o en las
// dos vecinas (como dropUnsaidYears): con un anio inventado el juez rechaza
// tomas actuales que si sirven.
export function soltarEpocasNoDichas(escenas: EscenaPlan[], units: Phrase[]): void {
  const dicho = escenas.map((e) => yearOf(units.slice(e.from, e.to + 1).map((u) => u.text).join(" ")) !== undefined);
  escenas.forEach((e, i) => {
    if (e.epoca !== undefined && !dicho.slice(Math.max(0, i - 2), i + 3).some(Boolean)) delete e.epoca;
  });
}

function numeradas(units: Phrase[], desde: number, hasta: number): string {
  const lines: string[] = [];
  let line: string[] = [];
  let start = desde;
  for (let i = desde; i <= hasta; i++) {
    line.push(`${units[i]!.id}:${units[i]!.text}`);
    // Una frase por linea: los cortes de escena caen en limites de frase.
    if (/[.!?…]["»”)]*$/.test(units[i]!.text) || i === hasta) {
      lines.push(`[${units[start]!.start.toFixed(1)}s] ${line.join(" ")}`);
      line = [];
      start = i + 1;
    }
  }
  return lines.join("\n");
}

export async function planearEscenas(
  client: Anthropic,
  model: string,
  units: Phrase[],
  topic: string,
  usage: Usage
): Promise<{ escenas: EscenaPlan[]; issues: string[] }> {
  const issues: string[] = [];
  const pedazos: { desde: number; hasta: number }[] = [];
  let from = 0;
  while (from < units.length) {
    let to = from;
    while (to + 1 < units.length && units[to + 1]!.end - units[from]!.start <= PEDAZO_SEGUNDOS) to++;
    // El corte, en un final de frase; un resto corto va con este pedazo.
    if (to + 1 < units.length && units[units.length - 1]!.end - units[to]!.end < 120) to = units.length - 1;
    else if (to + 1 < units.length) for (let k = to; k > from; k--) if (/[.!?…]["»”)]*$/.test(units[k]!.text)) { to = k; break; }
    pedazos.push({ desde: from, hasta: to });
    from = to + 1;
  }
  let escenas: EscenaPlan[] = [];
  for (const p of pedazos) {
    const antes = escenas.slice(-6).map((e) => e.tituloVisual).join(" | ");
    const user = `Tema del video: ${topic || "(sin titulo)"}
${antes ? `Titulos de las escenas anteriores: ${antes}\n` : ""}Guion en palabras numeradas (numero:palabra), una frase por linea, palabras ${units[p.desde]!.id} a ${units[p.hasta]!.id}:
${numeradas(units, p.desde, p.hasta)}`;
    const enPedazo = (l: EscenaPlan[]) =>
      l.filter((e) => e.to >= p.desde && e.from <= p.hasta).map((e) => ({ ...e, from: Math.max(p.desde, e.from), to: Math.min(p.hasta, e.to) }));
    let got = enPedazo(parseEscenas(await callTool(client, model, MAX_TOKENS, SYSTEM, TOOL, user, usage), units.length));
    if (got.length === 0) throw new Error("el montajista no devolvio escenas");
    // UNA correccion si alguna escena mezcla sujetos.
    const mezcladas = escenasMezcladas(got);
    if (mezcladas.length) {
      const lista = mezcladas
        .map((e) => `- palabras ${e.from + 1}-${e.to + 1} "${e.tituloVisual}": ${e.frases.filter((f) => !mismoSujeto(f.sujeto, e.tituloVisual)).map((f) => `la frase ${f.from + 1}-${f.to + 1} habla de "${f.sujeto}"`).join("; ")}`)
        .join("\n");
      const retry = await callTool(client, model, MAX_TOKENS, SYSTEM, TOOL, `${user}\n\nTu plan anterior mezcla sujetos en estas escenas. Rehace TODO el plan separandolas (una idea por escena, cada una con su titulo y sus alternativas):\n${lista}`, usage)
        .then((r) => enPedazo(parseEscenas(r, units.length)))
        .catch(() => [] as EscenaPlan[]);
      issues.push(`escenas con dos ideas: ${mezcladas.length} -> ${retry.length ? escenasMezcladas(retry).length : mezcladas.length} tras la correccion`);
      if (retry.length && escenasMezcladas(retry).length <= mezcladas.length) got = retry;
    }
    escenas.push(...got);
  }
  // Lo que siga mezclado lo separa el codigo.
  const cubiertas = cubrir(escenas, units.length);
  const sep = separarIdeas(cubiertas);
  if (sep.separadas) issues.push(`ideas separadas por codigo: ${sep.separadas}`);
  escenas = partirLargas(sep.escenas, units);
  if (escenas.length > sep.escenas.length) issues.push(`escenas de mas de 20 s partidas: ${escenas.length - sep.escenas.length}`);
  soltarEpocasNoDichas(escenas, units);
  return { escenas, issues };
}

// Sin modelo (o si falla): una escena por cada ~12 s, con el tema como titulo.
export function escenasDeReserva(units: Phrase[], topic: string): EscenaPlan[] {
  const out: EscenaPlan[] = [];
  let from = 0;
  units.forEach((u, i) => {
    const largo = u.end - units[from]!.start;
    if ((largo >= 8 && /[.!?…]["»”)]*$/.test(u.text)) || largo >= 18 || i === units.length - 1) {
      const titulo = limpiarTitulo(topic) || "documentary";
      out.push({ numero: out.length + 1, from, to: i, sujeto: topic, tituloVisual: titulo, alternativas: [], tipoPreferido: "video", especificidad: "generica", frases: [{ from, to: i, sujeto: titulo }] });
      from = i + 1;
    }
  });
  return out;
}
