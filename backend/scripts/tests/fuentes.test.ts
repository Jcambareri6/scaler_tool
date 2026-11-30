// Motion listo, fuentes, articulos, datos del montajista y render con encuadres (sin red).
//   npx tsx --require dotenv/config scripts/tests/rescate.test.ts
import assert from "node:assert/strict";
import { articleImageAllowed, isStockResult } from "../../src/lib/documentalSources.js";
import { parsePlan } from "../../src/director/montajista.js";

const pipeline = await import("../../src/pipeline/documentalPipeline.js");
const { assertMotionReady, normTema } = pipeline;

// A. Sin animaciones el documental no arranca; con motion instalado, la lista completa.
{
  const types = assertMotionReady();
  assert.ok(types.length >= 20, `plannableTypes() trae ${types.length} tipos`);
  for (const t of ["big_number", "milestone", "map_marker", "person_card", "highlight_phrase", "process_wave"]) assert.ok(types.includes(t as never), `falta ${t}`);
  console.log(`motion OK: ${types.length} graficos`);
}

// B. El stock escondido en Openverse tampoco entra.
{
  assert.ok(isStockResult({ source: "stocksnap" }));
  assert.ok(isStockResult({ source: "rawpixel" }));
  assert.ok(isStockResult({ source: "flickr", url: "https://images.unsplash.com/photo-123.jpg" }));
  assert.ok(isStockResult({ source: "flickr", foreign_landing_url: "https://www.pexels.com/photo/desk-1/" }));
  assert.ok(!isStockResult({ source: "flickr", url: "https://live.staticflickr.com/1/2.jpg", foreign_landing_url: "https://www.flickr.com/photos/x/2" }));
  assert.ok(!isStockResult({ source: "wikimedia", url: "https://upload.wikimedia.org/a.jpg" }));
  console.log("fuentes sin stock OK");
}

// D. Imagenes del articulo: fuera iconos, banderas, logos, mapas de ubicacion y audio.
{
  for (const bad of ["Flag of Argentina.svg", "Commons-logo.svg", "Escudo de Uruguay.svg", "Argentina location map.svg", "Wikispecies-logo.svg", "Symbol support vote.svg", "Ambox important.svg", "Mapa de localización de Uruguay.svg", "Pronunciation.ogg", "Question book-new.svg", "Crystal Clear app kedit.svg", "Blue pencil.svg", "Red pog.svg", "OOjs UI icon edit-ltr.svg"]) {
    assert.ok(!articleImageAllowed(bad), `deberia excluir ${bad}`);
  }
  for (const good of ["Mesosaurus tenuidens fossil.jpg", "Alfred Wegener ca.1924-30.jpg", "Snider-Pellegrini Wegener fossil map.svg", "Rio de la Plata BA 2.JPG", "Pangaea continents.svg"]) {
    assert.ok(articleImageAllowed(good), `deberia aceptar ${good}`);
  }
  console.log("imagenes de articulo OK");
}

// C. El montajista deja tema_bloque y articulo en cada plano.
{
  const phrases = [
    { text: "Hace", start: 0, end: 0.3 },
    { text: "130", start: 0.3, end: 0.8 },
    { text: "millones", start: 0.8, end: 1.2 },
    { text: "de", start: 1.2, end: 1.3 },
    { text: "años", start: 1.3, end: 1.8 },
  ];
  const { shots } = parsePlan(
    { shots: [{ desde: "1", hasta: "5", clase: "cosa", sujeto: "fosil de mesosaurio", query_en: "Mesosaurus fossil", tema_bloque: "Mesosaurus", articulo: "Mesosaurus" }], chapters: [] },
    phrases as never
  );
  assert.equal(shots[0]!.temaBloque, "Mesosaurus");
  assert.equal(shots[0]!.articulo, "Mesosaurus");
  const { shots: sin } = parsePlan({ shots: [{ desde: "1", hasta: "5", clase: "cosa", sujeto: "x", query_en: "y" }], chapters: [] }, phrases as never);
  assert.equal(sin[0]!.temaBloque, undefined);
  console.log("montajista tema_bloque/articulo OK");
}

assert.equal(normTema("Formación del Río de la Plata"), "formacion del rio de la plata");

// El render aplica el recorte (imagen: zona y movimiento; clip: zona y otro momento).
{
  const { buildFfmpegArgsForBatch } = await import("../../src/tools/renderVideo.tool.js");
  const { getDocumentalStyle } = await import("../../src/lib/documentalStyles.js");
  const segs = [
    { storageKey: "a", start: 0, end: 4, duration: 4, isImage: true, crop: { x: 0.25, y: 0.3, zoom: 1.6, motion: "pan_left" as const } },
    { storageKey: "b", start: 4, end: 8, duration: 4, isImage: false, crop: { x: 0.75, y: 0.7, zoom: 1.9, t: 3 } },
    { storageKey: "c", start: 8, end: 11, duration: 3, isImage: true, crop: { x: 0.5, y: 0.5, zoom: 1.3, blur: true } },
  ];
  const { inputArgs, filterComplex } = buildFfmpegArgsForBatch(segs, ["a.png", "b.mp4", "c.png"], false, { width: 640, height: 360 }, { style: getDocumentalStyle("documental"), firstIndex: 0 }, [null, 10, null]);
  assert.match(filterComplex, /\[0:v\]crop=iw\/1\.6/);
  assert.match(filterComplex, /\[1:v\]crop=iw\/1\.9/);
  assert.ok(filterComplex.includes("boxblur=18:2"), "fondo desenfocado de la falla");
  assert.deepEqual(inputArgs.slice(inputArgs.indexOf("b.mp4") - 5, inputArgs.indexOf("b.mp4") + 1), ["-ss", "3.000", "-t", "4.000", "-i", "b.mp4"]);
  console.log("render con recortes OK");
}
