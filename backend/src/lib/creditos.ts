// CREDITOS por licencia (GoMotion, capitulo 5). Cada imagen guarda fuente,
// autor, licencia y si pide credito. NC y ND estan bloqueadas (el canal
// monetiza); CC BY-SA se permite; YouTube va aparte ("sin licencia
// verificada") y las ilustraciones se declaran como tales.

export type NivelLicencia = "obligatorio" | "no_requerido" | "sin_verificar" | "ilustracion" | "bloqueada";

export function nivelLicencia(license: string | undefined, provider: string): NivelLicencia {
  const l = (license ?? "").trim();
  if (provider === "youtube") return "sin_verificar";
  if (provider === "ilustracion") return "ilustracion";
  if (/\b(NC|ND)\b|non-?commercial|no-?deriv|all rights reserved/i.test(l)) return "bloqueada";
  if (/^CC BY/i.test(l) || /cr[eé]dito/i.test(l) || /^GFDL|ODbL/i.test(l)) return "obligatorio";
  if (/CC0|dominio p[uú]blico|public domain|pexels|pixabay|^propia$/i.test(l)) return "no_requerido";
  return "bloqueada";
}

export interface ObraCredito {
  title?: string | null;
  author?: string | null;
  license?: string | null;
  license_url?: string | null;
  source?: string | null;
  provider: string;
  external_id?: string | null;
  start_seconds?: number | null;
}

const clean = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();

export const NOMBRE_FUENTE: Record<string, string> = {
  commons: "Wikimedia Commons",
  wikipedia: "Wikimedia Commons",
  wikidata: "Wikimedia Commons",
  openverse: "Openverse",
  archive_org: "Internet Archive",
  nasa: "NASA",
  pexels: "Pexels",
  pixabay: "Pixabay",
};

// Archivo de creditos: los OBLIGATORIOS primero.
export function archivoCreditos(titulo: string, obras: ObraCredito[], usaMapas: boolean): string {
  const vistos = new Set<string>();
  const grupos: Record<NivelLicencia, string[]> = { obligatorio: [], no_requerido: [], sin_verificar: [], ilustracion: [], bloqueada: [] };
  for (const o of obras) {
    const id = clean(o.external_id).split("@")[0]!.split("#")[0]!;
    const clave = `${o.provider}:${id}`;
    if (vistos.has(clave)) continue;
    vistos.add(clave);
    const nivel = nivelLicencia(o.license ?? undefined, o.provider);
    const t = clean(o.title) || id;
    const a = clean(o.author);
    if (nivel === "sin_verificar") {
      grupos.sin_verificar.push(`- "${t}"${a ? `, ${a}` : ""} (YouTube): https://youtu.be/${id}${o.start_seconds != null ? `?t=${Math.round(o.start_seconds)}` : ""}`);
    } else if (nivel === "ilustracion") {
      grupos.ilustracion.push(`- ${t}: ilustración generada, no es un documento histórico.`);
    } else {
      grupos[nivel].push(
        `- "${t}"${a ? `, ${a}` : ""} — ${clean(o.license) || "licencia sin declarar"}${o.license_url ? ` (${o.license_url})` : ""}, ${NOMBRE_FUENTE[o.provider] ?? o.provider}${o.source ? `: ${o.source}` : ""}`
      );
    }
  }
  if (usaMapas) {
    grupos.obligatorio.push(
      "- Imágenes de satélite: Esri, Maxar, Earthstar Geographics y la comunidad de usuarios SIG (Esri World Imagery).",
      "- Datos de mapa: © colaboradores de OpenStreetMap (ODbL)."
    );
  }
  const seccion = (nombre: string, lineas: string[]) => (lineas.length ? `\n${nombre}\n${lineas.join("\n")}\n` : "");
  return [
    `CRÉDITOS — ${titulo}\n`,
    seccion("OBLIGATORIOS (van en la descripción del video)", grupos.obligatorio),
    seccion("SIN LICENCIA VERIFICADA (YouTube: revisar antes de publicar)", grupos.sin_verificar),
    seccion("ILUSTRACIONES", [...new Set(grupos.ilustracion)]),
    seccion("SIN CRÉDITO OBLIGATORIO", grupos.no_requerido),
    seccion("ATENCIÓN: licencia bloqueada, no debería estar en el video", grupos.bloqueada),
  ].join("");
}
