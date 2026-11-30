import { fetchWithTimeout } from "./http.js";
import type { VisualCandidate } from "./documentalSources.js";

// NASA (images.nasa.gov): espacio y la Tierra vista desde arriba. Sin clave.
// Material de dominio publico; NASA pide el credito.
const API = "https://images-api.nasa.gov";
const RESULTS = 4;

interface NasaItem {
  data?: { nasa_id?: string; title?: string; photographer?: string; center?: string; secondary_creator?: string; description?: string }[];
  links?: { href?: string; rel?: string }[];
}

// Obras de terceros alojadas por NASA: no son dominio publico.
const DE_TERCEROS = /\b(copyright|all rights reserved|courtesy of getty|non-?commercial)\b|©/i;

async function json<T>(url: string): Promise<T> {
  const res = await fetchWithTimeout(url, {}, 20_000);
  if (!res.ok) throw new Error(`NASA (${res.status})`);
  return (await res.json()) as T;
}

export async function searchNasaImages(query: string): Promise<VisualCandidate[]> {
  const data = await json<{ collection?: { items?: NasaItem[] } }>(`${API}/search?${new URLSearchParams({ q: query, media_type: "image" })}`);
  const out: VisualCandidate[] = [];
  for (const item of (data.collection?.items ?? []).slice(0, 8)) {
    const d = item.data?.[0];
    const thumb = item.links?.find((l) => l.rel === "preview")?.href ?? item.links?.[0]?.href;
    if (!d?.nasa_id || !thumb || DE_TERCEROS.test(`${d.description ?? ""} ${d.secondary_creator ?? ""}`)) continue;
    // El archivo grande sale del manifiesto (no todas tienen "~large").
    const manifest = await json<{ collection?: { items?: { href?: string }[] } }>(`${API}/asset/${encodeURIComponent(d.nasa_id)}`).catch(() => null);
    const files = (manifest?.collection?.items ?? []).map((f) => f.href ?? "").filter((h) => /\.(jpe?g|png)$/i.test(h));
    const url = files.find((h) => /~large\./.test(h)) ?? files.find((h) => /~medium\./.test(h)) ?? files.find((h) => /~orig\.jpe?g$/i.test(h));
    if (!url) continue;
    out.push({
      provider: "nasa",
      external_id: d.nasa_id,
      type: "IMAGE",
      url: encodeURI(url.replace(/^http:/, "https:")),
      thumb_url: encodeURI(thumb.replace(/^http:/, "https:")),
      ...(d.title ? { title: d.title } : {}),
      author: d.photographer || d.secondary_creator || `NASA${d.center ? `/${d.center}` : ""}`,
      license: "NASA (dominio público, con crédito)",
      source_page: `https://images.nasa.gov/details/${encodeURIComponent(d.nasa_id)}`,
      query,
    });
    if (out.length >= RESULTS) break;
  }
  return out;
}
