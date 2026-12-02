import type { ToolDefinition } from "./tool.types.js";
import { ProviderNotConfiguredError } from "./tool.errors.js";
import { providerApiError } from "../lib/errors.js";
import { getActiveProvider } from "../lib/providers.js";
import { isMockMode } from "../lib/mock.js";
import { uploadPublicFile } from "../lib/storage.js";
import { withRetry } from "../lib/retry.js";

export interface GenerateImageInput {
  prompt: string;
  scene_id?: string;
}

export interface GenerateImageOutput {
  storage_key: string;
}

// Alternativa mas barata a generate_video para escenas donde no hace falta
// movimiento real (ver render_video.tool.ts: se muestra con efecto Ken
// Burns, zoom/pan lento, en vez de una foto fija) -- mismo proveedor/cuenta
// que generate_video (SnapGen, api.snapgen.org), pero gpt-image-2 sale
// ~$0.01 la imagen contra $0.10+ el clip de video mas corto.
const SNAPGEN_BASE_URL = "https://api.snapgen.org";
const AI_IMAGE_BUCKET = "ai-image";
const REQUEST_TIMEOUT_MS = 60 * 1000;
// gpt-image-2 tarda mas de un minuto en 1536x1024: con 60 s se cortaba y se
// volvia a pedir (y a pagar).
const GENERATION_TIMEOUT_MS = 5 * 60 * 1000;

function randomId(): string {
  return Math.random().toString(36).slice(2);
}

async function generateWithSnapgen(prompt: string, apiKey: string, model: string): Promise<GenerateImageOutput> {
  const data = await withRetry(async () => {
    const response = await fetch(`${SNAPGEN_BASE_URL}/v1/images/generations`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      // size "1536x1024" (apaisado) matchea mejor el output fijo 16:9 de
      // render_video.tool.ts que el default cuadrado -- de todas formas se
      // recorta ahi (scale+crop), pero asi el recorte es menor.
      body: JSON.stringify({ model, prompt, size: "1536x1024" }),
      signal: AbortSignal.timeout(GENERATION_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw providerApiError("SnapGen image", response.status, await response.text(), [apiKey]);
    }
    return (await response.json()) as { data?: { b64_json?: string; url?: string }[] } & Record<string, unknown>;
    // SIN reintentos: SnapGen cobra cada pedido aunque el cliente corte por
    // tiempo (02/12/2026: una imagen tardo ~60 s, el cliente corto, reintento 3
    // veces y se cobraron 4 imagenes, 0,29 USD).
  }, { retries: 0 });

  // La imagen puede venir en base64 o como URL (02/12/2026: vino sin b64_json y
  // se perdio una imagen ya cobrada). Si no viene ninguna, el error dice que
  // llego, para no volver a pagar a ciegas.
  const item = data.data?.[0];
  let imageBuffer: Buffer;
  if (item?.b64_json) {
    imageBuffer = Buffer.from(item.b64_json, "base64");
  } else if (item?.url) {
    const res = await fetch(item.url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`SnapGen: no se pudo bajar la imagen (${res.status})`);
    imageBuffer = Buffer.from(await res.arrayBuffer());
  } else {
    const forma = JSON.stringify(data, (k, v) => (typeof v === "string" && v.length > 120 ? `${v.slice(0, 60)}…(${v.length})` : v)).slice(0, 600);
    throw new Error(`SnapGen no devolvio una imagen para el pedido: ${forma}`);
  }

  const path = `${Date.now()}-${randomId()}.png`;
  const publicUrl = await uploadPublicFile({ bucket: AI_IMAGE_BUCKET, path, contentType: "image/png", body: imageBuffer });

  return { storage_key: publicUrl };
}

export const generateImageTool: ToolDefinition<
  GenerateImageInput,
  GenerateImageOutput
> = {
  name: "generate_image",
  description:
    "Genera una imagen a partir de un prompt (via SnapGen) cuando no hace falta movimiento real en la escena, y la sube a Storage.",
  parameters: {
    type: "object",
    properties: {
      prompt: { type: "string", description: "Prompt de generacion de imagen" },
      scene_id: { type: "string", description: "UUID de la escena (opcional)" },
    },
    required: ["prompt"],
  },
  async execute({ prompt }) {
    const provider = await getActiveProvider("snapgen");
    if (!provider?.api_key) {
      if (isMockMode()) {
        return {
          storage_key: "https://picsum.photos/1536/1024",
        };
      }
      throw new ProviderNotConfiguredError("generate_image");
    }

    const model = (provider.configuration?.image_model as string | undefined) ?? "gpt-image-2";
    return generateWithSnapgen(prompt, provider.api_key, model);
  },
};
