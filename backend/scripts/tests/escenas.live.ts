// Busqueda real de una escena y hoja por pedazos (con red, sin gastar: ni
// modelos, ni Apify, ni ilustraciones).
//   npx tsx --require dotenv/config scripts/tests/escenas.live.ts
import { mkdtemp, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { buscarEscena } from "../../src/lib/fuentesEscena.js";
import { saldoSnapgen } from "../../src/lib/ilustracion.js";
import { searchNasaImages } from "../../src/lib/nasa.js";
import { searchYouTubeVideos, youtubeStoryboardSheet } from "../../src/lib/youtubeSource.js";
import type { EscenaPlan } from "../../src/pipeline/escenas.js";

const base: EscenaPlan = { numero: 1, from: 0, to: 1, sujeto: "volcán", tituloVisual: "Paricutin volcano eruption 1943", alternativas: [], tipoPreferido: "imagen", especificidad: "especifica", frases: [], articulo: "Paricutín", entidad: "Paricutín", queryLocal: "erupción volcán Paricutín 1943" };
for (const e of [base, { ...base, numero: 2, tituloVisual: "Michoacan pine oak forest", tipoPreferido: "video" as const, especificidad: "generica" as const, articulo: "", entidad: "", queryLocal: "bosque de pino Michoacán" }]) {
  const t0 = Date.now();
  const b = await buscarEscena(e, e.tituloVisual, { primera: true, idioma: "es", fuera: () => false });
  console.log(`${e.tituloVisual} (${e.especificidad}) en ${Math.round((Date.now() - t0) / 1000)} s:`, Object.fromEntries(Object.entries(b.listas).map(([f, l]) => [f, l!.length])));
  for (const c of b.candidatos) console.log(`  ${c.provider} ${c.type} ${c.duration_seconds ?? ""} "${(c.title ?? "").slice(0, 60)}" ${c.license}`);
}
console.log("nasa:", (await searchNasaImages("volcano from space")).map((c) => c.url));
const dir = await mkdtemp(path.join(tmpdir(), "sb-"));
const v = (await searchYouTubeVideos("Paricutin volcano documentary"))[0];
if (v) {
  const t0 = Date.now();
  const s = await youtubeStoryboardSheet(v, dir, "x");
  console.log("hoja:", v.external_id, v.duration_seconds, s ? `${s.times.length} cuadros, ${(await stat(s.path)).size} bytes, ${s.path}` : "null", `${Math.round((Date.now() - t0) / 100) / 10} s`);
}
console.log("saldo SnapGen:", await saldoSnapgen());
process.exit(0);
