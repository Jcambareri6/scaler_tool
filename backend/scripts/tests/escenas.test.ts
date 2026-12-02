// Escenas: agrupado, exigencia, stock, recortes, reparto, invalidacion,
// ilustraciones y licencias (sin red).
//   npx tsx --require dotenv/config scripts/tests/escenas.test.ts
import assert from "node:assert/strict";
import type { Phrase } from "../../src/director/phrases.js";
import { tomasPorEscena, verifyPlan, type PlannedShot } from "../../src/director/montajista.js";
import { camposBusqueda, parseEscenas, soltarEpocasNoDichas } from "../../src/director/escenasPlan.js";
import { parseSceneVerdicts, shotContext } from "../../src/director/visualJudge.js";
import { getDocumentalStyle } from "../../src/lib/documentalStyles.js";
import { archivoCreditos, nivelLicencia } from "../../src/lib/creditos.js";
import { promptIlustracion } from "../../src/lib/ilustracion.js";
import { storyboardCell } from "../../src/lib/youtubeSource.js";
import type { VisualCandidate } from "../../src/lib/documentalSources.js";
import { repeatedWorks } from "../../src/pipeline/qaFinal.js";
import { cropOffset } from "../../src/pipeline/recorte.js";
import {
  Descartes,
  claveTitulo,
  consultaSinNombres,
  encuadreDeReuso,
  alternativasDe,
  aprobados,
  avisoIlustraciones,
  cajaDe,
  cubrir,
  escenasAfectadas,
  escenasMezcladas,
  fuentesDe,
  limpiarTitulo,
  mezclarCandidatos,
  mismoSujeto,
  partirLargas,
  porcionesDe,
  puntajeFinal,
  recorteDeSujeto,
  repartirTomas,
  separarIdeas,
  separarTomas,
  type EscenaPlan,
} from "../../src/pipeline/escenas.js";

const escena = (x: Partial<EscenaPlan> & { from: number; to: number; tituloVisual: string }): EscenaPlan => ({
  numero: 1,
  sujeto: x.tituloVisual,
  alternativas: [],
  tipoPreferido: "imagen",
  especificidad: "especifica",
  frases: [{ from: x.from, to: x.to, sujeto: x.tituloVisual }],
  ...x,
});
const unidades = (n: number, seg = 0.5): Phrase[] => Array.from({ length: n }, (_, i) => ({ id: String(i + 1), text: (i + 1) % 10 === 0 ? `fin${i}.` : `w${i}`, start: i * seg, end: i * seg + 0.4, words: [] }));

// ---------- 1. Agrupado: una idea por escena ----------
{
  assert.ok(mismoSujeto("Dionisio Pulido farmer", "Dionisio Pulido Paricutin farmer 1943"));
  assert.ok(!mismoSujeto("Paricutin earthquake tremors", "Dionisio Pulido Paricutin farmer"), "comparten el lugar, no el sujeto");
  // El ejemplo del cliente: Dionisio y los temblores son DOS ideas.
  const mezcla = escena({
    from: 0,
    to: 39,
    tituloVisual: "Dionisio Pulido Paricutin farmer 1943",
    alternativas: ["x"],
    epoca: 1943,
    lugar: "Michoacán",
    entidad: "Dionisio Pulido",
    frases: [
      { from: 0, to: 19, sujeto: "Dionisio Pulido Paricutin farmer 1943" },
      { from: 20, to: 29, sujeto: "Paricutin earthquake tremors" },
      { from: 30, to: 39, sujeto: "Paricutin earthquake tremors" },
    ],
  });
  assert.equal(escenasMezcladas([mezcla]).length, 1);
  const { escenas, separadas } = separarIdeas([mezcla]);
  assert.equal(separadas, 1);
  assert.deepEqual(escenas.map((e) => [e.numero, e.from, e.to, e.tituloVisual]), [[1, 0, 19, "Dionisio Pulido Paricutin farmer 1943"], [2, 20, 39, "Paricutin earthquake tremors"]]);
  assert.equal(escenas[1]!.entidad, undefined, "la idea nueva no hereda la entidad");
  assert.equal(escenas[1]!.lugar, "Michoacán", "pero si el lugar y la epoca");
  assert.equal(escenasMezcladas([escena({ from: 0, to: 9, tituloVisual: "lava field Paricutin" })]).length, 0);

  // Una toma de otro sujeto abre su propia escena.
  const dos = [escena({ from: 0, to: 29, tituloVisual: "Nuevo San Juan sawmill" }), { ...escena({ from: 30, to: 49, tituloVisual: "Michoacan pine forest" }), numero: 2 }];
  const tomas = [
    { from: 0, to: 9 },
    { from: 10, to: 19, otraIdea: "Uruapan bank building" },
    { from: 20, to: 29 },
    { from: 30, to: 49, otraIdea: "Michoacan pine forest" },
  ] as { from: number; to: number; otraIdea?: string; escena?: number }[];
  const sep = separarTomas(dos, tomas);
  assert.deepEqual(sep.escenas.map((e) => [e.from, e.to, e.tituloVisual]), [[0, 9, "Nuevo San Juan sawmill"], [10, 19, "Uruapan bank building"], [20, 29, "Nuevo San Juan sawmill"], [30, 49, "Michoacan pine forest"]]);
  assert.deepEqual(sep.tomas.map((t) => t.escena), [1, 2, 3, 4]);

  // Sin huecos, y ninguna de mas de 20 s.
  const u = unidades(120);
  const cub = cubrir([escena({ from: 3, to: 40, tituloVisual: "a" }), escena({ from: 45, to: 100, tituloVisual: "b" })], 120);
  assert.deepEqual(cub.map((e) => [e.from, e.to]), [[0, 44], [45, 119]]);
  const larga = escena({ from: 0, to: 119, tituloVisual: "x", frases: Array.from({ length: 12 }, (_, i) => ({ from: i * 10, to: i * 10 + 9, sujeto: "x" })) });
  const partes = partirLargas([larga], u);
  assert.ok(partes.length >= 3 && partes.every((e) => u[e.to]!.end - u[e.from]!.start <= 20.5));
  assert.equal(partes[0]!.from, 0);
  assert.equal(partes[partes.length - 1]!.to, 119);
  for (let i = 1; i < partes.length; i++) assert.equal(partes[i]!.from, partes[i - 1]!.to + 1);
  console.log("agrupado en escenas OK");
}

// Tomas: nunca cruzan de una escena a otra ni se juntan entre escenas.
{
  const u = unidades(60);
  const es = [escena({ from: 0, to: 29, tituloVisual: "a" }), { ...escena({ from: 30, to: 59, tituloVisual: "b" }), numero: 2 }];
  const shots: PlannedShot[] = [
    { from: 0, to: 14, clase: "lugar", sujeto: "x", query: "x" },
    { from: 15, to: 44, clase: "lugar", sujeto: "x", query: "x", grafico: { type: "big_number", text: "w40" } },
  ];
  const t = tomasPorEscena(shots, es, u);
  assert.deepEqual(t.map((s) => [s.from, s.to, s.escena]), [[0, 14, 1], [15, 29, 1], [30, 59, 2]]);
  assert.equal(t[1]!.grafico, undefined, "el grafico va con la parte donde se dice su texto");
  assert.equal(t[2]!.grafico?.text, "w40");
  // Una toma cortisima sola en su escena no se une a la de la escena de al lado.
  const cortos = verifyPlan({ shots: [{ from: 0, to: 29, clase: "lugar", sujeto: "", query: "", escena: 1 }, { from: 30, to: 31, clase: "lugar", sujeto: "", query: "", escena: 2 }, { from: 32, to: 59, clase: "lugar", sujeto: "", query: "", escena: 3 }], chapters: [] }, u, getDocumentalStyle("documental")).shots;
  assert.deepEqual([...new Set(cortos.map((s) => s.escena))], [1, 2, 3]);
  console.log("tomas por escena OK");
}

// ---------- 2. Titulo visual y alternativas ----------
{
  assert.equal(limpiarTitulo("cinematic Paricutin volcano eruption 1943, 4K"), "Paricutin volcano eruption 1943");
  assert.equal(limpiarTitulo("old church tower buried in lava San Juan 1944").split(" ").length, 5);
  assert.ok(limpiarTitulo("old church tower buried in lava San Juan 1944").includes("1944"), "las fechas y los nombres no se pierden");
  const alts = alternativasDe("Apollo 11 capsule 1969", ["rocket capsule", "Apollo 11 command module 1969", "Apollo 11 capsule 1969"]);
  for (const a of alts) for (const id of ["Apollo", "11", "1969"]) assert.ok(a.split(" ").includes(id), `${a} conserva ${id}`);
  assert.equal(alts.length, 2, "la repetida se cae");
  const c = camposBusqueda({ titulo_visual: "Nuevo San Juan community assembly", alternativas: ["villagers meeting hall"], tipo_preferido: "video", especificidad: "especifica" });
  assert.equal(c.alternativas![0], "Nuevo San Juan villagers meeting hall");
  const p = parseEscenas({ escenas: [{ desde: 1, hasta: 10, sujeto: "x", titulo_visual: "Paricutin cone", alternativas: [], tipo_preferido: "imagen", especificidad: "generica", epoca: 1943, frases: [{ desde: 1, hasta: 10, sujeto_en: "Paricutin cone" }] }] }, 20);
  assert.deepEqual([p[0]!.from, p[0]!.to, p[0]!.especificidad], [0, 9, "generica"]);
  soltarEpocasNoDichas(p, unidades(20));
  assert.equal(p[0]!.epoca, undefined, "la voz no dice ningun anio");
  console.log("titulo visual OK");
}

// ---------- 3. Exigencia por especificidad ----------
{
  type C = "seguro" | "probable" | "no_se";
  const v = (index: number, code: string, puntaje: number, certeza: C | boolean, extra = {}) => ({ index, code, puntaje, certeza: (certeza === true ? "seguro" : certeza === false ? "no_se" : certeza) as C, texto: false, tipoImagen: "foto" as const, ...extra });
  const esp = { especificidad: "especifica" as const, tituloVisual: "Paricutin volcano eruption 1943", tipoPreferido: "imagen" as const };
  const gen = { ...esp, especificidad: "generica" as const };
  const foto = () => "IMAGE" as const;
  assert.deepEqual(aprobados([v(0, "generico", 95, true)], esp, foto), [], "una imagen generica bajo una frase especifica es una falla");
  assert.equal(aprobados([v(0, "generico", 80, true)], gen, foto).length, 1, "en una escena generica sirve");
  for (const code of ["equivocado", "epoca", "persona", "marca_agua", "ficcion", "oscuro"]) {
    assert.deepEqual(aprobados([v(0, code, 99, true)], esp, foto), []);
    assert.deepEqual(aprobados([v(0, code, 99, true)], gen, foto), [], `${code}: tampoco en una generica`);
  }
  // "No se" pierde contra cualquier seguro o probable; en una especifica no alcanza.
  assert.deepEqual(aprobados([v(0, "ok", 99, false), v(1, "ok", 60, true)], gen, foto).map((x) => x.index), [1]);
  assert.deepEqual(aprobados([v(0, "ok", 99, "no_se"), v(1, "ok", 55, "probable")], gen, foto).map((x) => x.index), [1]);
  assert.deepEqual(aprobados([v(0, "ok", 99, false)], esp, foto), []);
  assert.equal(aprobados([v(0, "ok", 70, false)], gen, foto).length, 1);
  // "Probable" vale en una especifica (el titulo o la fuente respaldan), sin contradiccion.
  assert.deepEqual(aprobados([v(0, "ok", 60, "probable")], esp, foto).map((x) => x.index), [0]);
  assert.deepEqual(aprobados([v(0, "ok", 60, "probable"), v(1, "ok", 80, "probable")], esp, foto).map((x) => x.index), [1, 0], "entre los sin veto, gana el mejor");
  assert.deepEqual(aprobados([v(0, "equivocado", 90, "probable")], esp, foto), [], "una contradiccion veta siempre");
  // Generica del lugar y la epoca: con 40 alcanza; con menos, no.
  assert.equal(aprobados([v(0, "generico", 42, "no_se")], gen, foto).length, 1);
  assert.equal(aprobados([v(0, "generico", 35, "seguro")], gen, foto).length, 0);
  assert.equal(aprobados([v(0, "ok", 45, "seguro")], esp, foto).length, 0, "en una especifica sigue el minimo de 50");
  // Texto, collages y capturas restan puntos; el mejor puntaje gana.
  assert.equal(puntajeFinal({ puntaje: 80, texto: true, tipoImagen: "foto" }, "x"), 70, "el texto resta 10, no veta");
  assert.equal(puntajeFinal({ puntaje: 80, texto: false, tipoImagen: "collage" }, "x"), 55);
  assert.equal(puntajeFinal({ puntaje: 80, texto: false, tipoImagen: "satelite" }, "Michoacan forest"), 60);
  assert.equal(puntajeFinal({ puntaje: 80, texto: false, tipoImagen: "satelite" }, "Michoacan satellite view"), 80, "si la escena pide el mapa, no resta");
  assert.deepEqual(aprobados([v(0, "ok", 85, true, { texto: true }), v(1, "ok", 80, true)], esp, foto).map((x) => x.index), [1, 0]);

  // Lo que el codigo hace cumplir: camara, marca y contradicciones VETAN.
  const raw = {
    veredictos: [
      { i: 1, codigo: "ok", puntaje: 99, certeza: "seguro", camara: true },
      { i: 2, codigo: "ok", puntaje: 99, certeza: "seguro", marca: true },
      { i: 3, codigo: "ok", puntaje: 99, certeza: "probable", contradice: "lugar", motivo: "altar del pueblo nuevo" },
      { i: 4, codigo: "texto", puntaje: 90, certeza: "seguro" },
      { i: 5, codigo: "ok", puntaje: 90, certeza: "seguro", tipo: "mapa", caja: { x: 0.2, y: 0.3, ancho: 0.4, alto: 0.4 }, cuadro: 2, cuadros_ok: [2, 3] },
      { i: 9, codigo: "ok" },
    ],
  };
  const pv = parseSceneVerdicts(raw, 6, new Set([0, 1, 2, 3, 4]));
  assert.deepEqual(pv.map((x) => x.code), ["persona", "marca_agua", "equivocado", "ok", "ok"]);
  assert.ok(pv[3]!.texto, "texto resta puntos, no veta");
  assert.equal(pv[4]!.tipoImagen, "mapa");
  assert.deepEqual(pv[4]!.caja, { x: 0.2, y: 0.3, ancho: 0.4, alto: 0.4 });
  assert.equal(pv[2]!.certeza, "probable");
  // Gente a camara en ALGUNOS cuadros de una hoja: caen esos cuadros, no el video.
  const hoja = parseSceneVerdicts({ veredictos: [{ i: 1, codigo: "ok", puntaje: 85, certeza: "probable", camara: false, cuadros_camara: [2, 7], cuadro: 2, cuadros_ok: [2, 6, 7, 9] }] }, 1, new Set([0]));
  assert.equal(hoja[0]!.code, "ok");
  assert.equal(hoja[0]!.frame, 6, "el cuadro con gente a camara no se usa");
  assert.deepEqual(hoja[0]!.goodFrames, [6, 9]);
  const toda = parseSceneVerdicts({ veredictos: [{ i: 1, codigo: "ok", puntaje: 85, certeza: "seguro", camara: true, cuadros_camara: [1, 2, 3] }] }, 1, new Set([0]));
  assert.equal(toda[0]!.code, "persona", "en todos los cuadros: veta");
  // El juez recibe la narracion COMPLETA de la escena.
  const largo = "palabra ".repeat(120).trim();
  const ctx = shotContext({ frase: largo, clase: "metraje", sujeto: "x", tituloVisual: "Paricutin cone", especificidad: "especifica", lugarEscena: "Michoacán" });
  assert.ok(ctx.includes(largo) && ctx.includes("ESPECIFICA") && ctx.includes("Paricutin cone") && ctx.includes("Michoacán"));
  console.log("exigencia por especificidad OK");
}

// ---------- 4. El stock no entra en escenas especificas ----------
{
  const c = (provider: string, id: string, type: "IMAGE" | "VIDEO" = "IMAGE"): VisualCandidate => ({ provider, external_id: id, type, url: `https://x/${provider}/${id}`, license: "CC0", source_page: "", query: "q" });
  assert.ok(!fuentesDe({ especificidad: "especifica" }, true).some((f) => f === "pexels" || f === "pixabay"));
  assert.ok(["pexels", "pixabay", "nasa", "youtube"].every((f) => fuentesDe({ especificidad: "generica" }, true).includes(f as never)));
  assert.ok(!fuentesDe({ especificidad: "generica" }, false).includes("youtube"));
  // Aunque llegue por otro lado, la mezcla lo saca.
  const listas = { commons: [c("commons", "1"), c("commons", "2")], pexels: [c("pexels", "v1", "VIDEO")], youtube: Array.from({ length: 9 }, (_, i) => c("youtube", `y${i}`, "VIDEO")) };
  assert.ok(mezclarCandidatos(listas, { especificidad: "especifica", tipoPreferido: "video" }).every((x) => x.provider !== "pexels"));
  const mix = mezclarCandidatos(listas, { especificidad: "generica", tipoPreferido: "imagen" });
  assert.equal(mix.length, 10, "hasta 10 candidatos");
  assert.deepEqual([...new Set(mix.slice(0, 3).map((x) => x.provider))].sort(), ["commons", "pexels", "youtube"], "uno de cada fuente por vuelta");
  assert.equal(mix[0]!.provider, "commons", "primero el tipo preferido");
  console.log("stock solo en genericas OK");
}

// ---------- 5. El recorte nunca corta la caja del sujeto ----------
{
  for (let k = 0; k < 400; k++) {
    const r = (n: number) => ((k * 7919 + n * 104729) % 1000) / 1000;
    const ancho = 0.05 + r(1) * 0.9;
    const alto = 0.05 + r(2) * 0.9;
    const caja = { x: r(3) * (1 - ancho), y: r(4) * (1 - alto), ancho, alto };
    const rec = recorteDeSujeto(caja, 1.1 + r(5) * 1.2, 0.06);
    if (!rec) continue;
    // La ventana que recortan el render y la preview (cropOffset).
    const { fx, fy } = cropOffset(rec);
    const lado = 1 / rec.zoom;
    const x0 = (1 - lado) * fx;
    const y0 = (1 - lado) * fy;
    assert.ok(x0 <= caja.x + 1e-3 && x0 + lado >= caja.x + caja.ancho - 1e-3, `corta a lo ancho: ${JSON.stringify({ caja, rec })}`);
    assert.ok(y0 <= caja.y + 1e-3 && y0 + lado >= caja.y + caja.alto - 1e-3, `corta a lo alto: ${JSON.stringify({ caja, rec })}`);
  }
  assert.equal(recorteDeSujeto({ x: 0.02, y: 0.02, ancho: 0.95, alto: 0.95 }, 1.5), null, "el sujeto llena el cuadro: no se recorta");
  assert.equal(cajaDe({ x: 0.5, y: 0.5, ancho: 0, alto: 0.2 }), undefined);
  assert.deepEqual(cajaDe({ x: 0.8, y: 0.1, ancho: 0.9, alto: 0.5 }), { x: 0.8, y: 0.1, ancho: 1 - 0.8, alto: 0.5 });
  console.log("recorte por caja OK");
}

// ---------- 6. Reparto del material entre las tomas ----------
{
  const foto = { tipo: "IMAGE" as const };
  const clip = (segundos: number) => ({ tipo: "VIDEO" as const, segundos });
  // Una sola imagen: UN tramo continuo para todas las tomas.
  assert.deepEqual(repartirTomas([5, 5, 5], [foto]), [{ material: 0, desde: 0, hasta: 15 }]);
  // Tres: una por toma. Dos: cada una en un solo tramo (nunca A-B-A).
  assert.deepEqual(repartirTomas([5, 5, 5], [foto, foto, foto])!.map((x) => x.material), [0, 1, 2]);
  const dosM = repartirTomas([5, 5, 5], [foto, foto])!;
  assert.equal(new Set(dosM.map((x) => x.material)).size, dosM.length);
  // Ningun clip mas corto que su toma.
  for (const tomas of [[5, 5], [6, 4, 7], [9], [3, 3, 3]]) {
    for (const mats of [[clip(5.5), foto], [clip(4), clip(6), foto], [clip(6), clip(6.5), clip(7.5)], [clip(12)]]) {
      const r = repartirTomas(tomas, mats);
      if (!r) continue;
      assert.ok(Math.abs(r[r.length - 1]!.hasta - tomas.reduce((a, b) => a + b, 0)) < 1e-6);
      for (const x of r) if (mats[x.material]!.tipo === "VIDEO") assert.ok(x.hasta - x.desde <= (mats[x.material] as { segundos: number }).segundos, "el render lo congelaria");
    }
  }
  // Clip corto: se corre el corte DENTRO de la escena y lo cubre la otra imagen.
  const corto = repartirTomas([6, 6], [clip(4), foto])!;
  assert.deepEqual(corto.map((x) => x.material).sort(), [0, 1], "el clip no se pierde");
  assert.ok(corto.every((x) => x.material === 1 || x.hasta - x.desde <= 3.75 + 1e-9));
  assert.equal(corto[corto.length - 1]!.hasta, 12);
  // Dos clips cortos cubren una toma larga; si la foto sola alcanza, va la foto.
  assert.equal(repartirTomas([6], [clip(4), clip(4)])!.length, 2);
  assert.deepEqual(repartirTomas([6], [clip(4), foto])!.map((x) => x.material), [1], "el segundo candidato");
  // Si no alcanza, null: nunca congelar ni estirar a otra escena.
  assert.equal(repartirTomas([6, 6], [clip(5)]), null);
  assert.equal(repartirTomas([5], []), null);
  // Un clip que sigue en la toma siguiente arranca donde iba.
  const por = porcionesDe([4, 5], [{ material: 0, desde: 0, hasta: 9 }]);
  assert.deepEqual(por.map((p) => [p.toma, p.material, p.segundos, p.desdeMaterial]), [[0, 0, 4, 0], [1, 0, 5, 4]]);
  const partida = porcionesDe([6], [{ material: 0, desde: 0, hasta: 3.75 }, { material: 1, desde: 3.75, hasta: 6 }]);
  assert.equal(partida.length, 2, "una toma puede mostrar dos materiales de su escena");
  console.log("reparto de tomas OK");
}

// El render une las tomas del mismo material en un solo movimiento.
{
  const { flattenSegments } = await import("../../src/tools/renderVideo.tool.js");
  const a = (key: string, s: number, e: number, continuo?: string, t?: number) => ({ order: s, start: "", end: "", assets: [{ storage_key: key, start: "", end: "", start_seconds: s, end_seconds: e, type: "VIDEO", metadata: { ...(continuo ? { continuo } : {}), ...(t ? { crop: { x: 0.5, y: 0.5, zoom: 1, t } } : {}) } }] });
  const segs = flattenSegments([a("k1", 0, 4, "1:0"), a("k1", 4, 9, "1:0", 4), a("k2", 9, 12, "1:1"), a("k1", 12, 15, "2:0"), a("k9", 15, 18), a("k9", 18, 20)] as never);
  assert.deepEqual(segs.map((s) => [s.storageKey, s.start, s.end]), [["k1", 0, 9], ["k2", 9, 12], ["k1", 12, 15], ["k9", 15, 18], ["k9", 18, 20]]);
  console.log("movimiento continuo OK");
}

// ---------- 7. Un material rechazado invalida TODOS sus usos ----------
{
  const uso = (escenaN: number, orden: number, url: string, cropOf?: number) => ({ escena: escenaN, fila: `f${orden}`, url, orden, ...(cropOf !== undefined ? { cropOf } : {}) });
  const usos = [uso(1, 1, "cono"), uso(1, 2, "cono"), uso(2, 3, "iglesia"), uso(3, 5, "recorte-del-cono", 2), uso(4, 7, "recorte-del-recorte", 5), uso(5, 9, "bosque")];
  assert.deepEqual([...escenasAfectadas(usos, ["cono"])].sort(), [1, 3, 4], "el archivo, sus recortes y los recortes de esos");
  assert.deepEqual([...escenasAfectadas(usos, ["bosque"])], [5]);
  const d = new Descartes();
  const yt = { provider: "youtube", external_id: "abc", url: "https://youtu.be/abc" };
  const placa = { provider: "archive_org", external_id: "prelinger", url: "https://a/p.mp4" };
  d.rechazar(placa);
  assert.ok(d.fuera(placa, 109) && d.fuera(placa, 110), "lo rechazado no vuelve en ninguna escena");
  assert.ok(d.fuera({ ...placa, external_id: "prelinger#recorte-3" }), "ni sus recortes");
  d.rechazarEn(1, { provider: "commons", external_id: "7" });
  assert.ok(d.fuera({ provider: "commons", external_id: "7", url: "u" }, 1) && !d.fuera({ provider: "commons", external_id: "7", url: "u" }, 2), "equivocado para una escena puede servir en otra");
  d.rechazarTramo("abc", 577);
  assert.ok(d.tramoRechazado("abc", 580) && !d.tramoRechazado("abc", 700), "un tramo rechazado no se vuelve a bajar");
  assert.ok(!d.fuera(yt));
  d.rechazarVideo("abc", "IA");
  assert.ok(d.fuera(yt, 4) && d.fuera({ ...yt, external_id: "abc@t30" }), "un video de IA sale de todo el documental");
  console.log("material rechazado OK");
}

// ---------- 8. QA: las tomas de una escena no son obras repetidas ----------
{
  const e = (order: number, esc: number, obra: string, titulo?: string) => ({ order, obra, sitio: false, text: "", escena: esc, ...(titulo ? { titulo } : {}) });
  assert.equal(repeatedWorks([e(10, 1, "Paricutin volcano"), e(11, 1, "Paricutin volcano")]).size, 0, "misma escena");
  assert.equal(repeatedWorks([e(10, 1, "Paricutin volcano"), e(20, 2, "Paricutin volcano", "Paricutin cone eruption")]).size, 0, "la escena pide esa obra");
  assert.ok(repeatedWorks([e(10, 1, "Mona Lisa"), e(20, 2, "Mona Lisa", "Louvre museum")]).has(20));
  console.log("obras por escena OK");
}

// ---------- 9. Ilustraciones y creditos ----------
{
  const estilo = { tecnica: "wood engraving", paleta: "sepia and black", luz: "low side light" };
  const p1 = promptIlustracion(estilo, { tituloVisual: "Nuevo San Juan assembly", sujeto: "asamblea", lugar: "Michoacán, México", epoca: 1983 }, { narracion: "La asamblea" });
  const p2 = promptIlustracion(estilo, { tituloVisual: "Paricutin cornfield 1943", sujeto: "milpa" }, { narracion: "x", anio: 1943, lugar: "México" });
  assert.equal(p1.slice(0, 68), p2.slice(0, 68), "el mismo estilo, primero, en todas");
  assert.ok(p1.includes("Period: 1983") && p1.includes("Michoacán") && /No text of any kind/.test(p1) && /no recognizable faces/.test(p1));
  assert.ok(p2.includes("Period: 1943"));
  assert.equal(avisoIlustraciones([1, 2], 8), null, "25 % justo no avisa");
  assert.match(avisoIlustraciones([1, 2, 3], 8)!, /3 de 8 escenas .*escenas 1, 2, 3/);

  assert.equal(nivelLicencia("CC BY-SA 4.0", "commons"), "obligatorio");
  assert.equal(nivelLicencia("CC BY-NC 2.0", "openverse"), "bloqueada");
  assert.equal(nivelLicencia("CC BY-ND 4.0", "commons"), "bloqueada");
  assert.equal(nivelLicencia("", "openverse"), "bloqueada", "sin licencia declarada");
  assert.equal(nivelLicencia("Dominio público", "archive_org"), "no_requerido");
  assert.equal(nivelLicencia("Licencia de Pexels", "pexels"), "no_requerido");
  assert.equal(nivelLicencia("NASA (dominio público, con crédito)", "nasa"), "obligatorio");
  assert.equal(nivelLicencia("YouTube (sin licencia verificada)", "youtube"), "sin_verificar");
  const txt = archivoCreditos(
    "San Juan",
    [
      { provider: "pexels", external_id: "p1", title: "forest", license: "Licencia de Pexels" },
      { provider: "ilustracion", external_id: "e1", title: "Asamblea (ilustración)", license: "Ilustración generada" },
      { provider: "youtube", external_id: "abc@t30", title: "Video", license: "YouTube (sin licencia verificada)", start_seconds: 30 },
      { provider: "youtube", external_id: "abc@t90", title: "Video", license: "YouTube (sin licencia verificada)", start_seconds: 90 },
      { provider: "commons", external_id: "1", title: "Foto", author: "Juan", license: "CC BY-SA 4.0" },
    ],
    true
  );
  const pos = ["OBLIGATORIOS", "SIN LICENCIA VERIFICADA", "ILUSTRACIONES", "SIN CRÉDITO OBLIGATORIO"].map((s) => txt.indexOf(s));
  assert.ok(pos.every((x, i) => x >= 0 && (i === 0 || x > pos[i - 1]!)), "los obligatorios primero");
  assert.equal(txt.split("youtu.be/abc").length - 1, 1, "un video, una linea");
  assert.ok(txt.includes("no es un documento histórico") && txt.includes("OpenStreetMap"));
  console.log("ilustraciones y creditos OK");
}

// ---------- 10. Hoja por pedazos ----------
assert.deepEqual(storyboardCell({ rows: 5, columns: 5, fps: 0.5 }, 62), { fragment: 1, row: 1, col: 1 });
assert.deepEqual(storyboardCell({ rows: 5, columns: 5, fps: 0.5 }, 0), { fragment: 0, row: 0, col: 0 });
console.log("storyboard OK");
// ---------- 11. Reserva sin nombres, misma foto por dos fuentes, recortes ----------
assert.equal(consultaSinNombres("Nuevo San Juan forestry company", "Nuevo San Juan Parangaricutiro, Michoacán, México"), "forestry company Mexico");
assert.equal(consultaSinNombres("Logging trucks Michoacan 1970s", "Michoacán, México"), "Logging trucks Mexico");
assert.equal(consultaSinNombres("San Juan Parangaricutiro procession 1944", "San Juan Parangaricutiro, Michoacán, México"), "procession Mexico");
assert.equal(consultaSinNombres("Paricutin lava field", "Paricutín, Michoacán, México"), "lava field Mexico");
assert.equal(consultaSinNombres("Dionisio Pulido Paricutin 1943", "Paricutín, Michoacán, México"), "", "una persona con nombre no tiene reserva generica");
const foto = (provider: string, title: string): VisualCandidate => ({ provider, external_id: provider + title, type: "IMAGE", url: "https://x/" + provider + "/" + title, license: "CC BY", source_page: "", query: "q", title });
assert.equal(claveTitulo(foto("commons", "San Juan Parangaricutiro, iglesia 07.jpg")), claveTitulo(foto("openverse", "San Juan Parangaricutiro, iglesia 07")));
assert.equal(claveTitulo(foto("commons", "IMG_1234.jpg")), null, "un nombre de camara no identifica");
const mix2 = mezclarCandidatos({ commons: [foto("commons", "San Juan Parangaricutiro, iglesia 07.jpg")], openverse: [foto("openverse", "San Juan Parangaricutiro, iglesia 07"), foto("openverse", "Paricutin 4")] }, { especificidad: "especifica", tipoPreferido: "imagen" });
assert.equal(mix2.length, 2, "la misma foto por Commons y Openverse entra una vez");
const r0 = encuadreDeReuso({ x: 0.1, y: 0.2, ancho: 0.2, alto: 0.2 }, 0);
assert.ok(r0.zoom >= 1.5 && r0.x >= 0.15 && r0.y >= 0.15, "el recorte se acerca y no se sale del cuadro");
assert.notEqual(encuadreDeReuso(undefined, 0).motion, encuadreDeReuso(undefined, 1).motion, "cada recorte con otro movimiento");
console.log("reserva y recortes OK");
process.exit(0);
