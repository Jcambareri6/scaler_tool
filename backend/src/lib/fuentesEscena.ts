import { mezclarCandidatos, fuentesDe, type EscenaPlan, type FuenteEscena } from "../pipeline/escenas.js";
import {
  NOT_A_PORTRAIT,
  searchArchiveVideos,
  searchCommonsImages,
  searchOpenverseImages,
  searchWikidataImage,
  searchWikipediaByTopic,
  searchWikipediaImages,
  type VisualCandidate,
} from "./documentalSources.js";
import { libraryCandidates, type LibraryVideo } from "./documentalLibrary.js";
import { nivelLicencia } from "./creditos.js";
import { searchNasaImages } from "./nasa.js";
import { searchPexels, searchPixabay } from "./fuentesStock.js";
import { searchYouTubeVideos, youtubeEnabled } from "./youtubeSource.js";
import { frenoYoutube } from "./youtubeGuard.js";

// Busqueda de UNA escena: todas las fuentes en paralelo, con el titulo visual
// (o una alternativa), nunca con la frase. YouTube es una mas.

export interface BusquedaEscena {
  consulta: string;
  listas: Partial<Record<FuenteEscena, VisualCandidate[]>>;
  candidatos: VisualCandidate[];
}

export async function buscarEscena(
  e: EscenaPlan,
  consulta: string,
  opts: { primera: boolean; idioma: "es" | "en"; biblioteca?: LibraryVideo[] | undefined; fuera: (c: VisualCandidate) => boolean }
): Promise<BusquedaEscena> {
  const wikis = opts.idioma === "en" ? ["en", "es"] : ["es", "en"];
  const buscar: Record<FuenteEscena, () => Promise<VisualCandidate[]>> = {
    youtube: async () => {
      if (frenoYoutube.abierto()) return [];
      const texto = [e.sujeto, e.tituloVisual, e.queryLocal, consulta].filter(Boolean).join(" ");
      const lib = opts.biblioteca?.length ? libraryCandidates(opts.biblioteca, texto, (c) => opts.fuera(c), 2) : [];
      const queries = [...new Set([consulta, ...(opts.primera && e.queryLocal ? [e.queryLocal] : [])])];
      const vivos = (await Promise.all(queries.map((q) => searchYouTubeVideos(q).catch(() => [] as VisualCandidate[])))).flat();
      return [...lib, ...vivos].filter((c, i, l) => l.findIndex((x) => x.external_id === c.external_id) === i);
    },
    commons: async () => {
      const found = await searchCommonsImages(consulta);
      return e.tipoPreferido === "imagen" && e.entidad ? [...found.filter((c) => !NOT_A_PORTRAIT.test(c.title ?? "")), ...found.filter((c) => NOT_A_PORTRAIT.test(c.title ?? ""))] : found;
    },
    // Por tema: un solo articulo y sus 6 primeras imagenes (antes 2 articulos y
    // hasta 24: 392 de 987 rechazos de San Juan venian de ahi).
    wikipedia: async () => (opts.primera && e.articulo ? searchWikipediaImages(e.articulo, wikis) : (await searchWikipediaByTopic(consulta, ["en", "es"], 1)).slice(0, 6)),
    wikidata: async () => (opts.primera && e.entidad ? searchWikidataImage(e.entidad, opts.idioma) : []),
    openverse: () => searchOpenverseImages(consulta),
    archive: () => searchArchiveVideos(consulta, e.epoca, e.entidad),
    nasa: () => searchNasaImages(consulta),
    pexels: () => searchPexels(consulta),
    pixabay: () => searchPixabay(consulta),
  };
  const listas: Partial<Record<FuenteEscena, VisualCandidate[]>> = {};
  await Promise.all(
    fuentesDe(e, youtubeEnabled()).map(async (f) => {
      const found = await buscar[f]().catch((err) => {
        console.warn(`[escena ${e.numero}] fuente ${f} fallo: ${(err as Error).message.slice(0, 120)}`);
        return [] as VisualCandidate[];
      });
      // NC, ND y lo que no declara licencia: bloqueado (salvo YouTube, aparte).
      listas[f] = found.filter((c) => nivelLicencia(c.license, c.provider) !== "bloqueada" && !opts.fuera(c));
    })
  );
  return { consulta, listas, candidatos: mezclarCandidatos(listas, e) };
}
