import type Anthropic from "@anthropic-ai/sdk";
import { getActiveProvider } from "./providers.js";
import { isAdmin } from "./accounts.js";
import { isMockMode } from "./mock.js";
import { fetchWithTimeout } from "./http.js";
import { generateImageTool } from "../tools/generateImage.tool.js";
import type { VisualCandidate } from "./documentalSources.js";
import type { EscenaPlan } from "../pipeline/escenas.js";

// ILUSTRACIONES (GoMotion, guide/05-pictures.md): cuando no hay imagen real, una
// ilustracion con UN estilo para todo el video. Reemplaza al fondo desenfocado
// de otro plano y a la niebla. Se marca como ilustracion en la metadata y en
// los creditos: no es un documento.

export interface EstiloSerie {
  tecnica: string;
  paleta: string;
  luz: string;
}

export const ESTILO_DE_RESERVA: EstiloSerie = { tecnica: "oil painting with visible brushwork", paleta: "muted earth tones, ochre, charcoal and deep green", luz: "soft natural side light" };

// Se define UNA vez por video, segun el tema y la epoca.
export async function definirEstilo(
  client: Anthropic,
  model: string,
  opts: { topic: string; place: string; script: string },
  usage: Record<string, number>
): Promise<EstiloSerie> {
  const prompt = `Documental: "${opts.topic}". Lugar: ${opts.place || "(sin lugar)"}.
Guion: ${opts.script.slice(0, 2500)}

Defini UN estilo visual para TODAS las ilustraciones de este documental, segun su tema y su epoca: para historia, por ejemplo un grabado o una pintura al oleo; para ciencia, un diagrama plano. Nada fotorrealista ni 3D. En ingles, frases cortas.
Responde SOLO JSON: {"tecnica": "medium and technique", "paleta": "color palette", "luz": "lighting"}`;
  try {
    const message = await client.messages.create({ model, max_tokens: 3000, messages: [{ role: "user", content: prompt }] });
    // Lo corre el modelo del QA: se cobra con el.
    usage.qa_input = (usage.qa_input ?? 0) + message.usage.input_tokens;
    usage.qa_output = (usage.qa_output ?? 0) + message.usage.output_tokens;
    const text = message.content.map((b) => (b.type === "text" ? b.text : "")).join("");
    const raw = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)) as Partial<Record<keyof EstiloSerie, unknown>>;
    // Hasta 500 caracteres y cortado en una oracion (con 200 quedaba "Sligh").
    const str = (v: unknown, d: string) => {
      if (typeof v !== "string" || !v.trim()) return d;
      const t = v.trim();
      if (t.length <= 500) return t;
      const corte = t.slice(0, 500).lastIndexOf(".");
      return corte > 100 ? t.slice(0, corte + 1) : t.slice(0, 500);
    };
    return { tecnica: str(raw.tecnica, ESTILO_DE_RESERVA.tecnica), paleta: str(raw.paleta, ESTILO_DE_RESERVA.paleta), luz: str(raw.luz, ESTILO_DE_RESERVA.luz) };
  } catch (err) {
    console.warn(`[ilustracion] no se pudo definir el estilo, va el de reserva: ${(err as Error).message}`);
    return ESTILO_DE_RESERVA;
  }
}

// El estilo va PRIMERO e identico en todas; despues la escena con su epoca y
// su lugar. Sin texto y sin rostros reconocibles.
export function promptIlustracion(
  estilo: EstiloSerie,
  e: Pick<EscenaPlan, "tituloVisual" | "sujeto" | "lugar" | "epoca">,
  opts: { narracion: string; anio?: number | undefined; lugar?: string | undefined; corregir?: string | undefined }
): string {
  const anio = e.epoca ?? opts.anio;
  const lugar = e.lugar ?? opts.lugar;
  return [
    `${estilo.tecnica}. Palette: ${estilo.paleta}. Lighting: ${estilo.luz}.`,
    `Scene: ${e.tituloVisual} (${e.sujeto}).`,
    lugar ? `Place: ${lugar}.` : "",
    anio !== undefined ? `Period: ${anio < 0 ? `${-anio} BC` : anio}. Everything in the frame (clothing, buildings, tools, vehicles) belongs to that period and place; nothing modern.` : "",
    `What the narrator is saying, for context only (do not write it): ${opts.narracion.slice(0, 500)}`,
    "Any people are seen from behind or from far away: no recognizable faces, not a portrait of a real person.",
    "Single full-bleed image, wide composition. No text of any kind: no letters, numbers, signs, labels, captions, signatures or logos. No frame, no border, no collage.",
    opts.corregir ? `Avoid this problem of the previous attempt: ${opts.corregir}.` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

export async function ilustracionDisponible(userId: string): Promise<boolean> {
  if (!isAdmin(userId)) return false;
  const provider = await getActiveProvider("snapgen");
  return !!provider?.api_key || isMockMode();
}

export async function generarIlustracion(prompt: string, e: Pick<EscenaPlan, "numero" | "tituloVisual">, ctx: { userId: string; jobId: string }): Promise<VisualCandidate> {
  // generate_image no esta en el registro de tools (tools/index.ts): se llama
  // directo. Sin esto ninguna ilustracion salia (San Juan, 02/12/2026).
  const image = await generateImageTool.execute({ prompt }, ctx);
  return {
    provider: "ilustracion",
    external_id: `escena-${e.numero}-${Date.now()}`,
    type: "IMAGE",
    url: image.storage_key,
    title: `${e.tituloVisual} (ilustración)`,
    author: "Ilustración generada con IA",
    license: "Ilustración generada",
    source_page: "",
    query: prompt,
  };
}

// Saldo de SnapGen en USD (GET /v1/account): se mide antes y despues para
// saber cuanto salieron las ilustraciones. null si no se pudo leer.
export async function saldoSnapgen(): Promise<number | null> {
  try {
    const provider = await getActiveProvider("snapgen");
    if (!provider?.api_key) return null;
    const res = await fetchWithTimeout("https://api.snapgen.org/v1/account", { headers: { Authorization: `Bearer ${provider.api_key}` } }, 15_000);
    if (!res.ok) return null;
    const micro = Number(((await res.json()) as { balance_microusd?: string }).balance_microusd);
    return Number.isFinite(micro) ? micro / 1_000_000 : null;
  } catch {
    return null;
  }
}
