// EPOCA de cada plano, solo con reglas (como epocaPlano.js de MaV): el juez
// necesita saber si la frase habla de 1912, del siglo XIX o de hoy para
// rechazar una foto moderna en una escena historica (o al reves). No se le
// pregunta al modelo: la regex no inventa anios.

// Por debajo de este anio el plano es "historico" (el juez puede marcar
// "epoca"). Antes del cine (1890) no hay metraje real: valen reconstrucciones
// y ruinas sin nada moderno.
// 1980 (antes 1990): de ahi en mas se acepta material moderno de lugares que
// siguen existiendo (San Juan, 30/11/2026: el juez rechazo aserraderos y
// bosques actuales porque la frase decia 1983).
export const HISTORIC_BEFORE = 1980;
export const PRE_CINEMA_BEFORE = 1890;
// La epoca que escribe el plan no puede caer mas de esto despues del relato.
const PLAN_EPOCH_MAX_AHEAD = 150;

const TODAY = /\b(hoy|hoy en d[ií]a|actualmente|en la actualidad|a d[ií]a de hoy|today|nowadays|currently)\b/i;

// Una cifra seguida de una unidad no es un anio ("1500 trabajadores", "1914 km").
const UNIT_AFTER =
  /^\s*(%|por ciento|km|kil[oó]metros?|metros?|m\b|millas?|kg|kilos?|toneladas?|tn|litros?|personas?|habitantes?|trabajadores?|obreros?|soldados?|hombres?|mujeres?|ni[ñn]os?|muertos?|v[ií]ctimas?|pasajeros?|d[oó]lares?|euros?|pesos?|libras?|usd|millones?|mil\b|casas?|barcos?|aviones?|veces|a[ñn]os?|d[ií]as?|horas?|minutos?|segundos?|pies|metres|meters|miles|people|workers|men|dollars|tons)/i;

const ROMAN: Record<string, number> = { I: 1, V: 5, X: 10, L: 50, C: 100 };

function romanToInt(roman: string): number | null {
  let total = 0;
  const s = roman.toUpperCase();
  for (let i = 0; i < s.length; i++) {
    const v = ROMAN[s[i]!];
    const next = ROMAN[s[i + 1] ?? ""] ?? 0;
    if (!v) return null;
    total += v < next ? -v : v;
  }
  return total > 0 && total <= 21 ? total : null;
}

const BC = /^\s*(a\.?\s?\s?c\.?|antes de cristo|bc\b|b\.c\.|bce\b)/i;
const AD = /^\s*(d\.?\s?\s?c\.?|despu[eé]s de cristo|ad\b|a\.d\.|ce\b)/i;

// Decada escrita: "los años setenta", "la decada del 70", "años 70", "the 1970s".
const DECADAS: Record<string, number> = { veinte: 20, treinta: 30, cuarenta: 40, cincuenta: 50, sesenta: 60, setenta: 70, ochenta: 80, noventa: 90 };
const NOMBRE_DECADA = "veinte|treinta|cuarenta|cincuenta|sesenta|setenta|ochenta|noventa";
const DECADA_CON_NOMBRE = new RegExp(String.raw`\b(?:a[ñn]os|d[eé]cadas?\s+de(?:l|\s+los)?)\s+(?:los\s+)?(${NOMBRE_DECADA}|[2-9]0)\b(?!\s*(?:a[ñn]os|de\s+edad))`, "i");
// "a finales de los sesenta." (al final de la frase: "los setenta hombres" no es).
const DECADA_SOLA = new RegExp(String.raw`\blos\s+(${NOMBRE_DECADA})\b(?=\s*(?:[,.;:]|$))`, "i");
export function decadaOf(text: string): number | undefined {
  const m = DECADA_CON_NOMBRE.exec(text) ?? DECADA_SOLA.exec(text);
  // Sin siglo, es del XX; salvo que la frase diga otro ("los años veinte del siglo XIX").
  if (m) {
    const d = DECADAS[m[1]!.toLowerCase()] ?? Number(m[1]);
    const roman = /\bsiglo\s+([IVXLC]+)\b/i.exec(text.slice(m.index));
    const siglo = roman ? romanToInt(roman[1]!) : null;
    return (siglo ? (siglo - 1) * 100 : 1900) + d;
  }
  const en = /\b(1[5-9]\d0|20[0-3]0)s\b/.exec(text);
  return en ? Number(en[1]) : undefined;
}

export function isToday(text: string): boolean {
  return TODAY.test(text);
}

// El primer anio que dice la frase (negativo si es a. C.), o un siglo
// ("siglo XIX" -> 1850) si no dice ningun anio.
export function yearOf(text: string): number | undefined {
  // 1. Anio de 4 cifras (1400-2039), sin separador de miles ni unidad.
  for (const m of text.matchAll(/(?<![\d.,])(1[4-9]\d\d|20[0-3]\d)(?![\d.,]\d)/g)) {
    const after = text.slice((m.index ?? 0) + m[0].length);
    if (UNIT_AFTER.test(after)) continue;
    if (BC.test(after)) return -Number(m[1]);
    return Number(m[1]);
  }
  const decada = decadaOf(text);
  if (decada !== undefined) return decada;
  // 2. Anio antiguo: "anio 509", "753 a. C.", "146 BC", "79 d.C.".
  for (const m of text.matchAll(/(?<![\d.,])(\d{1,4})(?![\d.,]\d)/g)) {
    const n = Number(m[1]);
    const before = text.slice(Math.max(0, (m.index ?? 0) - 6), m.index);
    const after = text.slice((m.index ?? 0) + m[0].length);
    if (BC.test(after)) return -n;
    if (AD.test(after) || /\b(a[ñn]o|year)\s*$/i.test(before)) {
      if (UNIT_AFTER.test(after) && !AD.test(after)) continue;
      return n;
    }
  }
  // 3. Siglo: "siglo XIX", "siglo III a. C.", "19th century" -> mitad del siglo.
  const roman = /\bsiglo\s+([IVXLC]+)\b(.{0,12})/i.exec(text);
  if (roman) {
    const n = romanToInt(roman[1]!);
    if (n) return BC.test(roman[2] ?? "") ? -(n * 100 - 50) : n * 100 - 50;
  }
  const english = /\b(\d{1,2})(?:st|nd|rd|th)[\s-]+century\b(.{0,8})/i.exec(text);
  if (english) {
    const n = Number(english[1]);
    if (n >= 1 && n <= 21) return BC.test(english[2] ?? "") ? -(n * 100 - 50) : n * 100 - 50;
  }
  return undefined;
}

export interface ShotEpoch {
  // Anio de referencia del plano (negativo = a. C.).
  anio?: number;
  // La frase habla de hoy: una foto actual es la correcta.
  hoy: boolean;
  // anio < 1980: el juez puede marcar "epoca".
  historico: boolean;
  // anio < 1890: no hay metraje real; valen reconstrucciones y ruinas.
  preCine: boolean;
}

// Epoca de cada plano, en orden del video. `texts[i]` es lo que dice la voz
// en el plano i; `planYears[i]`, el anio que escribio el montajista (si hay).
// Regla: el anio de la frase; si no dice, el del plan (si es historico y no
// cae muy despues del relato); si no, el ultimo anio dicho hace POCOS planos;
// si no, el que se dice en los planos INMEDIATOS de despues. "Hoy" gana y
// deja el plano sin anio. Sin anio cerca, el plano queda SIN epoca: el juez
// no marca "epoca". Antes el anio se arrastraba sin limite (La Rumorosa: los
// 23 primeros planos, que hablan de hoy, quedaron "Era: 1915" porque recien
// el plano 26 decia 1915, y el juez rechazo tomas actuales por epoca).
export const INHERIT_BACK = 4;
// 0: un plano NUNCA toma el anio que se dice DESPUES (Caminito del Rey: "una
// pasarela de un metro que atraviesa el desfiladero" quedo 1901 y el QA
// rechazo tomas actuales que servian). Solo hereda el ultimo anio ya dicho.
export const INHERIT_AHEAD = 0;
// Cambio de epoca: la frase salta en el tiempo, o el anio dicho es un parentesis
// lejos del relato (1944 -> "titulos desde 1715"). Ese anio no se hereda: en San
// Juan los planos 91 a 94 (contratistas de los setenta) se juzgaron como 1715.
export const EPOCH_JUMP = 40;
const SALTO = /\b(durante (d[eé]cadas|siglos|a[ñn]os)|(d[eé]cadas|siglos|a[ñn]os) (despu[eé]s|m[aá]s tarde)|con el (tiempo|paso)|desde entonces|for (decades|centuries)|(decades|centuries|years) later|since then)\b/i;
export function shotEpochs(texts: string[], planYears: (number | undefined)[] = []): ShotEpoch[] {
  const own = texts.map((t) => yearOf(t));
  const firstAfter: (number | undefined)[] = new Array(texts.length);
  for (let i = 0; i < texts.length; i++) {
    for (let j = i + 1; j <= i + INHERIT_AHEAD && j < texts.length; j++) {
      if (own[j] !== undefined) {
        firstAfter[i] = own[j];
        break;
      }
    }
  }
  const out: ShotEpoch[] = [];
  let lastSaid: number | undefined;
  let lastSaidAt = -Infinity;
  // Ultimo anio del RELATO (para medir saltos), aunque ya no se herede.
  let relato: number | undefined;
  texts.forEach((text, i) => {
    const hoy = isToday(text);
    if (own[i] === undefined && SALTO.test(text)) lastSaid = undefined;
    let anio: number | undefined;
    if (!hoy) {
      const plan = planYears[i];
      const recent = i - lastSaidAt <= INHERIT_BACK ? lastSaid : undefined;
      const story = recent ?? firstAfter[i];
      const planOk = plan !== undefined && plan < HISTORIC_BEFORE && (story === undefined || plan - story <= PLAN_EPOCH_MAX_AHEAD);
      anio = own[i] ?? (planOk ? plan : undefined) ?? recent ?? firstAfter[i];
    }
    const dicho = own[i];
    if (dicho !== undefined) {
      const parentesis = relato !== undefined && dicho < relato - EPOCH_JUMP;
      lastSaid = parentesis ? undefined : dicho;
      lastSaidAt = i;
      if (!parentesis) relato = dicho;
    }
    out.push({
      ...(anio !== undefined ? { anio } : {}),
      hoy,
      historico: anio !== undefined && anio < HISTORIC_BEFORE,
      preCine: anio !== undefined && anio < PRE_CINEMA_BEFORE,
    });
  });
  return out;
}

// Linea de epoca para los prompts del juez (en ingles, como MaV).
export function epochLine(e: ShotEpoch): string | null {
  if (e.hoy) return "TODAY: the narration is about the present; a present-day picture is right here.";
  if (e.anio === undefined || !e.historico) return null;
  const year = e.anio < 0 ? `${-e.anio} BC` : String(e.anio);
  if (e.preCine) {
    return `Era: around ${year}, before cinema existed. Real footage cannot exist: a documentary reconstruction, an artwork of the time or the real ruins with NOTHING modern in view are right.`;
  }
  return `Era: ${year}. Archive material of that time is right; anything clearly modern (today's cars, phones, screens, buildings, colour digital photos of a 1912 event) is "epoca".`;
}
