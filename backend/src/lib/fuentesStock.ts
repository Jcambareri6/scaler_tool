import { fetchWithTimeout } from "./http.js";
import { getActiveProvider } from "./providers.js";
import type { VisualCandidate } from "./documentalSources.js";

// STOCK (Pexels y Pixabay): SOLO para escenas genericas (lo decide
// pipeline/escenas.ts::fuentesDe; esto solo busca). Ninguno exige credito.
// Unsplash queda afuera: pide usar sus URL y avisarle cada descarga, y
// nosotros copiamos todo a R2 (decision del cliente, 30/11/2026).
const RESULTS = 3;
const MIN_WIDTH = 1280;
const MAX_VIDEO = 60;

async function json<T>(url: string, headers: Record<string, string> = {}): Promise<T> {
  const res = await fetchWithTimeout(url, { headers }, 20_000);
  if (!res.ok) throw new Error(`stock (${res.status})`);
  return (await res.json()) as T;
}

interface PexelsVideo {
  id: number;
  url: string;
  duration: number;
  image: string;
  user?: { name?: string };
  video_files?: { link: string; width: number | null }[];
}
interface PexelsPhoto {
  id: number;
  url: string;
  alt?: string;
  width: number;
  height: number;
  photographer?: string;
  src: { large2x?: string; large?: string; medium?: string; original: string };
}

export async function searchPexels(query: string): Promise<VisualCandidate[]> {
  const key = (await getActiveProvider("pexels"))?.api_key;
  if (!key) return [];
  const headers = { Authorization: key };
  const q = new URLSearchParams({ query, per_page: "8", orientation: "landscape" });
  const [v, p] = await Promise.all([
    json<{ videos?: PexelsVideo[] }>(`https://api.pexels.com/videos/search?${q}`, headers).catch(() => ({ videos: [] as PexelsVideo[] })),
    json<{ photos?: PexelsPhoto[] }>(`https://api.pexels.com/v1/search?${q}`, headers).catch(() => ({ photos: [] as PexelsPhoto[] })),
  ]);
  const videos = (v.videos ?? []).flatMap((x): VisualCandidate[] => {
    const file = (x.video_files ?? []).filter((f) => (f.width ?? 0) >= MIN_WIDTH && (f.width ?? 0) <= 1920).sort((a, b) => (b.width ?? 0) - (a.width ?? 0))[0];
    if (!file || x.duration > MAX_VIDEO) return [];
    // El titulo sale de la URL ("/video/pine-forest-in-the-morning-123/").
    const title = /\/video\/([^/]+?)-?\d*\/?$/.exec(x.url)?.[1]?.replace(/-/g, " ");
    return [
      {
        provider: "pexels",
        external_id: `v${x.id}`,
        type: "VIDEO",
        url: file.link,
        duration_seconds: x.duration,
        ...(title ? { title } : {}),
        ...(x.user?.name ? { author: x.user.name } : {}),
        license: "Licencia de Pexels",
        source_page: x.url,
        query,
      },
    ];
  });
  const photos = (p.photos ?? [])
    .filter((x) => x.width >= MIN_WIDTH)
    .map(
      (x): VisualCandidate => ({
        provider: "pexels",
        external_id: `p${x.id}`,
        type: "IMAGE",
        url: x.src.large2x ?? x.src.original,
        thumb_url: x.src.medium ?? x.src.large ?? x.src.original,
        width: x.width,
        height: x.height,
        ...(x.alt ? { title: x.alt } : {}),
        ...(x.photographer ? { author: x.photographer } : {}),
        license: "Licencia de Pexels",
        source_page: x.url,
        query,
      })
    );
  return [...videos.slice(0, RESULTS), ...photos.slice(0, RESULTS)];
}

interface PixabayVideo {
  id: number;
  pageURL: string;
  tags?: string;
  duration: number;
  user?: string;
  videos: Record<string, { url?: string; width?: number } | undefined>;
}
interface PixabayPhoto {
  id: number;
  pageURL: string;
  tags?: string;
  imageWidth: number;
  imageHeight: number;
  user?: string;
  webformatURL: string;
  largeImageURL: string;
  // Pixabay mezcla imagenes hechas con IA: no son material real.
  isAiGenerated?: boolean;
}

export async function searchPixabay(query: string): Promise<VisualCandidate[]> {
  const key = (await getActiveProvider("pixabay"))?.api_key;
  if (!key) return [];
  const q = new URLSearchParams({ key, q: query.slice(0, 100), per_page: "8", safesearch: "true" });
  const [v, p] = await Promise.all([
    json<{ hits?: PixabayVideo[] }>(`https://pixabay.com/api/videos/?${q}`).catch(() => ({ hits: [] as PixabayVideo[] })),
    json<{ hits?: PixabayPhoto[] }>(`https://pixabay.com/api/?${q}&image_type=photo&orientation=horizontal&min_width=${MIN_WIDTH}`).catch(() => ({ hits: [] as PixabayPhoto[] })),
  ]);
  const ia = (tags: string | undefined) => /\bai generated\b/i.test(tags ?? "");
  const videos = (v.hits ?? []).flatMap((x): VisualCandidate[] => {
    const file = [x.videos.large, x.videos.medium].find((f) => f?.url && (f.width ?? 0) >= MIN_WIDTH && (f.width ?? 0) <= 1920);
    if (!file?.url || x.duration > MAX_VIDEO || ia(x.tags)) return [];
    return [
      {
        provider: "pixabay",
        external_id: `v${x.id}`,
        type: "VIDEO",
        url: file.url,
        duration_seconds: x.duration,
        ...(x.tags ? { title: x.tags } : {}),
        ...(x.user ? { author: x.user } : {}),
        license: "Licencia de Pixabay",
        source_page: x.pageURL,
        query,
      },
    ];
  });
  const photos = (p.hits ?? [])
    .filter((x) => !x.isAiGenerated && !ia(x.tags))
    .map(
      (x): VisualCandidate => ({
        provider: "pixabay",
        external_id: `p${x.id}`,
        type: "IMAGE",
        url: x.largeImageURL,
        thumb_url: x.webformatURL,
        width: x.imageWidth,
        height: x.imageHeight,
        ...(x.tags ? { title: x.tags } : {}),
        ...(x.user ? { author: x.user } : {}),
        license: "Licencia de Pixabay",
        source_page: x.pageURL,
        query,
      })
    );
  return [...videos.slice(0, RESULTS), ...photos.slice(0, RESULTS)];
}
