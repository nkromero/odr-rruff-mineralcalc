import { analyze } from "./MineralFormulaParser.jsx";
import { parseChemicalFormula, isFormulaFormatted, toLatinLetters } from "./odrChemistryFormat.js";
import { ELEMENTS } from "./elements.js";

// Reverse chemistry search: which datasets have a chemistry closest to a
// given formula. Every formula, the typed one and each dataset's, becomes a
// vector of atom fractions (each element's amount over the sum of all of
// them), so the formula's scale doesn't matter: Si2O6CaMg and
// Ca0.5Mg0.5SiO3 are the same vector. Datasets are ranked by the sum of
// squared differences between the two vectors, over every element either
// one has (least squares on the chemistry vector).

// Subscript and superscript characters as this app writes them, for formulas
// copied from a page or paper: SiO₂ -> SiO2, Fe³⁺ -> Fe^3+^. Cyrillic letters
// that look like Latin ones become those.
function plainDigits(text) {
  return toLatinLetters(text)
    .replace(/[₀-₉]/g, (d) => d.charCodeAt(0) - 0x2080)
    .replace(/[⁰¹²³⁴-⁹]*[⁺⁻]/g, (v) => {
      const digits = [...v.slice(0, -1)].map((d) => "⁰¹²³⁴⁵⁶⁷⁸⁹".indexOf(d)).join("");
      return `^${digits || 1}${v.endsWith("⁺") ? "+" : "-"}^`;
    });
}

// A period as the hydrate dot right after a count, CaSO4.2H2O, which would
// read as O4.2. Only when the formula has no other decimals, as
// Mg.457O4.5H2O means O4.5.
function hydrateDot(formula) {
  const hydrate = /([A-Za-z)\]](?:[2-9]|[1-9]\d+))\.(\d*(?:\.\d+)?\(?H2O\)?)$/;
  return /\.\d/.test(formula.replace(hydrate, "")) ? formula : formula.replace(hydrate, "$1·$2");
}

// The formula in this app's _count_/^valence^ syntax. Plain text (CaMgSi2O6,
// Mg.457Si.974O4.5) goes through ODR's converter. RRUFF writes the hydrate
// dot as "*" and some valences sign-first ("^+3^"); the parser wants "·" and
// "^3+^". Valences don't change the vector, but they have to parse. Two
// slips in RRUFF's formulas are put right, as the parser would otherwise
// read the count as a multiplier of whatever comes next: a space before a
// count ("(H_3_O) _0.24_", "Fe^3+^ _10_") and a valence after its count
// ("Fe_5_^2+^"). A formula with any _ or ^ is already in this syntax and
// isn't converted: ODR's converter doesn't always recognize it (a period
// hydrate dot, "_2_.2H_2_O") and would rewrite its counts ("_2__0.2_H_2_O").
// Some are only partly in it, "(Mg_0.97_Fe_0.03_)2SiO_4_", so a bare count
// right after an element or bracket gets its _ _ (see wrapBareCounts).
export function toAppSyntax(formula) {
  const dotted = hydrateDot(plainDigits(formula).trim())
    .replace(/\*/g, "·")
    .replace(/\^([+-])(\d+)\^/g, "^$2$1^")
    .replace(/([\^)\]}])\s+_/g, "$1_")
    .replace(/(_[^_\s]+_)(\^\d+[+-]\^)/g, "$2$1");
  if (/[_^]/.test(dotted)) return wrapBareCounts(dotted);
  return isFormulaFormatted(dotted) ? dotted : parseChemicalFormula(dotted);
}

// "Al0.12" -> "Al_0.12_", ")2" -> ")_2_", "Sb^5+^2" -> "Sb^5+^_2_", outside
// existing counts and valences. A number anywhere else is a multiplier
// ("·2H_2_O") and is left alone.
function wrapBareCounts(text) {
  const chunks = text.split(/(_[^_]*_|\^[^^]*\^)/);
  return chunks
    .map((chunk, i) => {
      if (i % 2 === 1) return chunk;
      const afterValence = i > 0 && chunks[i - 1].startsWith("^");
      return chunk.replace(/(\d+(?:\.\d+)?|\.\d+)/g, (number, _n, offset) => {
        const before = offset > 0 ? chunk[offset - 1] : afterValence ? "^" : "";
        return /[A-Za-z)\]}^]/.test(before) ? `_${number}_` : number;
      });
    })
    .join("");
}

// Symbols in a formula that aren't element symbols: a lowercase run left
// over once the element symbols are taken out ("cacO3"), or a symbol the
// element table doesn't have ("RE", "Ln", "M" for Mn). Without this check
// the parser skips the first and keeps the second as an element of its own,
// either way a wrong vector.
function unknownSymbols(appFormula) {
  const text = appFormula
    .replace(/\^[^^]*\^/g, " ")
    .replace(/_[^_]*_/g, " ")
    .replace(/box|☐/g, " ")
    // A variable's bound, "(x=0.2-0.4)", "x<0.5" or "x ~0.5", isn't a
    // symbol, and nor is an unknown multiplier n, x or y, which the
    // parser takes as 1 ("·nH_2_O").
    .replace(/\b[a-z]\s*[=<>≤≥≈~][^)A-Z]*/g, " ")
    .replace(/(^|[^A-Za-z])[nxy](?=[A-Z([{])/g, "$1 ")
    .replace(/REE(?![a-z])/g, " ");
  const bad = new Set();
  for (const [, symbol, lower] of text.matchAll(/([A-Z][a-z]*)|([a-z]+)/g)) {
    if (lower) bad.add(lower);
    else if (!ELEMENTS[symbol]) bad.add(symbol);
  }
  return [...bad];
}

// A dataset's formula without the notes RRUFF sometimes writes after it
// ("…S_11_  (Dark material is chalcopyrite)", "…·2H_2_O. Based on 10 O
// atoms. H2O added as the ideal value."): everything from the first word
// that can't be part of a formula, a capitalized word of three letters or
// more or a lowercase word, on. A field that is only notes comes back empty.
// A field with analyses of more than one phase ("lighter phase: … ; darker
// phase: …") gives its first, without the label in front.
export function withoutNotes(text) {
  text = text.replace(/^[^_^()[\]{}:;]*:\s*/, "").split(";")[0];
  text = text.trim();
  const m = /(^|[\s(.])(?!box\b)(?!REE\b)([A-Z][a-z]{2,}|[a-z]{2,})\b/.exec(text);
  if (!m) return text;
  return text.slice(0, m.index).replace(/[\s(.;,]+$/, "");
}

// { vector: Map(symbol -> atom fraction), approximate } for a formula, or
// { error }. Amounts are summed per element (Fe2+ and Fe3+ are both Fe).
// A range or shared site, e.g. (Fe,Mg)2SiO4, is read as the middle of its
// two end-members and marked approximate. `ignore` is a Set of symbols left
// out before the fractions are taken (e.g. H, which a microprobe doesn't
// measure).
export function compositionVector(formula, ignore = new Set()) {
  if (!formula || !formula.trim()) return { error: "No formula" };
  let parts;
  try {
    const appFormula = toAppSyntax(formula);
    const unknown = unknownSymbols(appFormula);
    if (unknown.length) return { error: `Not element symbols: ${unknown.join(", ")}` };
    parts = analyzeParts(appFormula);
  } catch (e) {
    return { error: e.message };
  }
  if (!parts.length) return { error: "No formula" };
  const amounts = new Map();
  let approximate = false;
  for (const result of parts) {
    const columns = result.isRange ? result.columns : [result];
    approximate ||= columns.length > 1 || Boolean(result.isModifiedIdeal);
    for (const column of columns) {
      for (const a of column.atoms) {
        if (a.symbol === "Bx" || ignore.has(a.symbol) || !(a.count > 0)) continue;
        amounts.set(a.symbol, (amounts.get(a.symbol) || 0) + a.count / columns.length);
      }
    }
  }
  const total = [...amounts.values()].reduce((s, n) => s + n, 0);
  if (!(total > 0)) return { error: "No elements left to compare" };
  const vector = new Map([...amounts].map(([symbol, n]) => [symbol, n / total]));
  return { vector, approximate };
}

// The formula's hydrate-dot parts ("3Zn(OH)_2_·ZnSO_4_·5H_2_O"), each
// analyzed on its own: the parser applies a leading number to everything
// after it, so read whole, the 3 would multiply ZnSO_4_ and 5H_2_O too.
// A dot inside brackets or a count, or a decimal point, isn't a split. If a
// part can't be read alone (a variable bound in another part), the formula
// is read whole.
function analyzeParts(appFormula) {
  const parts = [];
  let depth = 0;
  let inCount = false;
  let start = 0;
  for (let i = 0; i < appFormula.length; i++) {
    const c = appFormula[i];
    if (c === "_") inCount = !inCount;
    else if (inCount) continue;
    else if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) depth--;
    else if (depth === 0 && (c === "·" || (c === "." && !/\d/.test(appFormula[i - 1] || "")))) {
      parts.push(appFormula.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(appFormula.slice(start));
  const nonEmpty = parts.map((p) => p.trim()).filter(Boolean);
  if (nonEmpty.length > 1) {
    try {
      return nonEmpty.map((p) => analyze(p)).filter(Boolean);
    } catch {
      // read whole below
    }
  }
  const whole = analyze(appFormula);
  return whole ? [whole] : [];
}

// Sum of squared differences between two atom-fraction vectors, over every
// element in either.
export function squaredMisfit(a, b) {
  let sum = 0;
  for (const [symbol, x] of a) sum += (x - (b.get(symbol) || 0)) ** 2;
  for (const [symbol, y] of b) if (!a.has(symbol)) sum += y * y;
  return sum;
}

// What "Leave out H" leaves out: hydrogen, deuterium (neutron studies) included.
export const HYDROGEN = ["H", "D"];

// cellparams record types (the first field of each record).
export const DATASET_TYPES = {
  R: "RRUFF",
  A: "AMCSD",
  J: "Journal",
};

// The searchable form of every cellparams record with an empirical formula
// (see loadAllCellparamsRecords): its amounts per element, unnormalized, so
// a search can leave out any element and normalize what's left. Parsed a
// chunk at a time so the page can show progress. Records whose formula
// doesn't parse are counted in `unreadable` and left out.
// A dataset listed under two minerals (Zirconolite and Zirconolite-2M share
// records) is one entry, with the other names in alsoListedAs.
export async function buildSearchIndex(records, onProgress, chunkSize = 2000) {
  const entries = [];
  const byUuid = new Map();
  let unreadable = 0;
  const withFormula = records.filter((r) => r.empiricalFormula);
  for (let i = 0; i < withFormula.length; i += chunkSize) {
    for (const r of withFormula.slice(i, i + chunkSize)) {
      const listed = byUuid.get(r.recordUuid);
      if (listed) {
        if (listed.mineralName !== r.mineralName && !listed.alsoListedAs.includes(r.mineralName)) listed.alsoListedAs.push(r.mineralName);
        continue;
      }
      const { vector, approximate, error } = compositionVector(withoutNotes(r.empiricalFormula));
      if (error) {
        unreadable++;
        continue;
      }
      const entry = {
        type: r.recordType,
        recordUuid: r.recordUuid,
        mineralId: r.mineralId,
        mineralName: r.mineralName,
        formula: r.empiricalFormula,
        reference: r.reference,
        rruffId: r.recordType === "R" ? r.downloadUrl.replace(/^\//, "") : null,
        // A journal record's Cell Parameter ID, as its citation links it.
        cellParamId: r.recordType === "J" && r.id ? r.id : null,
        vector,
        approximate,
        alsoListedAs: [],
      };
      entries.push(entry);
      byUuid.set(r.recordUuid, entry);
    }
    onProgress?.(Math.min(i + chunkSize, withFormula.length), withFormula.length);
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  return { entries, unreadable };
}

// The index's datasets closest to `formula`, best first:
// { query: { vector, approximate, formula }, matches: [{ ...entry, misfit }] } or
// { error }. misfit is the root of the summed squared differences, in atom
// percent. Options: ignore (symbols left out of both sides), types (record
// types to include), onePerMineral (only each mineral's best dataset),
// onlyEntered (leave out datasets with an element the query doesn't have),
// limit. Each match lists those elements in notEntered.
export function searchByFormula(index, formula, { ignore = new Set(), types, onePerMineral = false, onlyEntered = false, limit = 50 } = {}) {
  if (/\d\s+\.?\d/.test(formula)) return { error: "Two numbers in a row. For weight percents, use Element weight % or Oxide weight %" };
  const query = { ...compositionVector(formula, ignore), formula: formula.trim() };
  if (query.error) return { error: query.error };
  const scored = [];
  for (const entry of index.entries) {
    if (types && !types.has(entry.type)) continue;
    const vector = ignore.size ? renormalized(entry.vector, ignore) : entry.vector;
    if (!vector) continue;
    scored.push({ entry, vector, sq: squaredMisfit(query.vector, vector) });
  }
  scored.sort((a, b) => a.sq - b.sq);
  const matches = [];
  const seenMinerals = new Set();
  for (const { entry, vector, sq } of scored) {
    const missing = notEntered(entry.vector, query.vector, ignore);
    if (onlyEntered && missing.length) continue;
    if (onePerMineral) {
      if (seenMinerals.has(entry.mineralId)) continue;
      seenMinerals.add(entry.mineralId);
    }
    matches.push({ ...entry, vector, misfit: 100 * Math.sqrt(sq), notEntered: missing });
    if (matches.length >= limit) break;
  }
  return { query: { ...query, atoms: query.vector }, matches };
}

// The dataset's elements that the search didn't have (not typed, not left
// out), with at least 0.1 atom %: "it has As, and you didn't enter any".
function notEntered(atomVector, entered, ignore) {
  const out = [];
  for (const [symbol, x] of atomVector) if (x >= 0.001 && !entered.has(symbol) && !ignore.has(symbol)) out.push(symbol);
  return out;
}

// The vector with `ignore`'s elements taken out and the rest rescaled to
// sum to 1, or null when nothing is left.
function renormalized(vector, ignore) {
  let total = 0;
  for (const [symbol, x] of vector) if (!ignore.has(symbol)) total += x;
  if (!(total > 0)) return null;
  const out = new Map();
  for (const [symbol, x] of vector) if (!ignore.has(symbol)) out.set(symbol, x / total);
  return out;
}

// ---------------------------------------------------------------------------
// Search by element weight percent: the same least squares, on each
// element's share of the mass instead of its share of the atoms.
// ---------------------------------------------------------------------------

// A pasted analysis table without the parts that aren't amounts: headings
// ("Element", "Oxide", "Wt%"), a Total or Sum row, and uncertainties
// ("39.34(5)", "± 0.05"). An element below detection ("<0.01", "bdl") is 0;
// one with "n.d.", which can also mean not determined, or a dash is left out.
function cleanTable(text) {
  return plainDigits(text)
    .replace(/(?<![A-Za-z0-9])(?:Total|Sum|Σ)\s*[:=]?\s*(\d+(\.\d*)?|\.\d+)\s*%?/gi, " ")
    .replace(/(?<![A-Za-z])(?:elements?|oxides?)(?![A-Za-z])/gi, " ")
    .replace(/\(?(?<![A-Za-z])(?:wt|weight)\.?\s*%\)?/gi, " ")
    .replace(/(\d)\(\d+\)/g, "$1")
    .replace(/(?:±|\+\/-)\s*(\d+(\.\d*)?|\.\d+)/g, " ")
    .replace(/(?:<|≤)\s*(\d+(\.\d*)?|\.\d+)|(?<![A-Za-z])b\.?d\.?l\.?(?![A-Za-z])/g, " 0")
    .replace(/(?<![A-Za-z0-9])[A-Z][A-Za-z0-9]*\s*[:=]?\s+(?:n\.\s?d\.|nd(?![A-Za-z])|[-–—](?=\s*(?:[,;|\n]|$|[A-Z][A-Za-z0-9]*\s*[:=]?\s+[\d.<])))/g, " ");
}

// "Na 39.34, Cl 60.66" (also "Na: 39.34; Cl=60.66 %", or a column pasted from
// a spreadsheet) → { weights: Map(symbol → wt %), total } or { error }.
export function parseWeightPercents(text) {
  text = cleanTable(text);
  const weights = new Map();
  const pair = /([A-Za-z]+)\s*[:=]?\s*(\d+(?:\.\d*)?|\.\d+)\s*%?/g;
  let rest = text;
  for (const [whole, symbol, amount] of text.matchAll(pair)) {
    if (!ELEMENTS[symbol]) return { error: `Not an element symbol: ${symbol}` };
    if (weights.has(symbol)) return { error: `${symbol} is entered twice` };
    weights.set(symbol, Number(amount));
    rest = rest.replace(whole, " ");
  }
  const leftover = rest.replace(/[\s,;|]+/g, "");
  if (leftover) return { error: `Couldn't read "${leftover.slice(0, 20)}": enter an element symbol and its weight %, like Na 39.34, Cl 60.66` };
  if (!weights.size) return { error: "No weight percents" };
  let total = 0;
  for (const x of weights.values()) total += x;
  if (!(total > 0)) return { error: "The weight percents add up to 0" };
  return { weights, total };
}

// An atom-fraction vector as a weight-fraction vector (each element's atoms ×
// its atomic mass, over the total mass), or null when an element has no mass
// in the element table.
export function weightVector(atomVector) {
  const out = new Map();
  let total = 0;
  for (const [symbol, x] of atomVector) {
    const weight = ELEMENTS[symbol]?.weight;
    if (!(weight > 0)) return null;
    out.set(symbol, x * weight);
    total += x * weight;
  }
  if (!(total > 0)) return null;
  for (const [symbol, w] of out) out.set(symbol, w / total);
  return out;
}

// Weight percents as a formula, in atom % (each element's weight % over its
// atomic mass): for opening the analysis in the calculator, which scales it
// to the formula it's compared with.
export function weightsToFormula(weightFractions) {
  const atoms = [...weightFractions].map(([symbol, w]) => [symbol, w / ELEMENTS[symbol].weight]);
  const total = atoms.reduce((sum, [, n]) => sum + n, 0);
  return atoms.map(([symbol, n]) => `${symbol}_${Number(((100 * n) / total).toFixed(3))}_`).join("");
}

// What the typed weight percents don't add up to: elements that weren't
// entered, in any mix. Each dataset is compared element by element for the
// typed elements, and as one "Other" share for the rest of its elements, so
// Na 40, Cl 40 matches a dataset with Na 40, Cl 40 and 20 % of anything
// else. An element entered as 0 is known to be absent and counts on its own.
export const OTHER = "Other";

// The index's datasets closest to the typed weight percents, best first,
// like searchByFormula: { query: { vector, total, other, formula }, matches }
// or { error }. Both vectors are the typed elements plus OTHER. A total over
// 100 % is rescaled to 100 %. With rescale, any total is rescaled to 100 %
// and there is no Other: each element not entered counts as 0 on its own. `ignore`'s elements are left out of both sides
// and the rest rescaled (an analysis's unknown share stays unknown). misfit
// is in weight percent.
export function searchByWeights(index, text, options) {
  return rankByWeights(index, parseWeightPercents(text), options);
}

// The search itself, on { weights: Map(symbol → wt %), total }. With
// oxygenCanFill (the oxide search), the share the numbers don't add up to can
// be more O as well as Other: for each dataset it's split between the two
// whichever way fits best. Each match then has its own queryVector, atoms and
// addedOxygen (the fraction that went to O).
function rankByWeights(
  index,
  parsed,
  { ignore = new Set(), types, onePerMineral = false, rescale = false, onlyEntered = false, limit = 50, oxygenCanFill = false } = {}
) {
  if (parsed.error) return { error: parsed.error };
  const scale = rescale ? parsed.total : Math.max(parsed.total, 100);
  let ignoredShare = 0;
  const kept = new Map();
  for (const [symbol, x] of parsed.weights) {
    if (ignore.has(symbol)) ignoredShare += x / scale;
    else kept.set(symbol, x / scale);
  }
  const base = 1 - ignoredShare;
  if (!kept.size || !(base > 1e-9)) return { error: "No elements left to compare" };
  const vector = new Map([...kept].map(([symbol, x]) => [symbol, x / base]));
  const other = rescale ? 0 : Math.max(0, 1 - [...vector.values()].reduce((a, b) => a + b, 0));
  if (rescale) {
    const total = [...vector.values()].reduce((a, b) => a + b, 0);
    if (!(total > 0)) return { error: "No elements left to compare" };
    for (const [symbol, x] of vector) vector.set(symbol, x / total);
  } else vector.set(OTHER, other);
  const known = new Map([...vector].filter(([symbol, x]) => symbol !== OTHER && x > 0));
  const query = { vector, total: parsed.total, other, formula: known.size ? weightsToFormula(known) : "", atoms: atomFractions(known) };
  const scored = [];
  for (const entry of index.entries) {
    if (types && !types.has(entry.type)) continue;
    const atoms = ignore.size ? renormalized(entry.vector, ignore) : entry.vector;
    const weights = atoms && weightVector(atoms);
    if (!weights) continue;
    if (rescale) {
      scored.push({ entry, vector: weights, sq: squaredMisfit(vector, weights) });
      continue;
    }
    const lumped = new Map();
    let rest = 0;
    for (const [symbol, w] of weights) {
      if (vector.has(symbol)) lumped.set(symbol, w);
      else rest += w;
    }
    lumped.set(OTHER, rest);
    if (!oxygenCanFill || !(other > 0) || !vector.has("O")) {
      scored.push({ entry, vector: lumped, sq: squaredMisfit(vector, lumped) });
      continue;
    }
    // Least squares over the split: the O and Other differences made equal,
    // as far as the missing share goes.
    const best = ((lumped.get("O") || 0) - vector.get("O") + other - rest) / 2;
    const addedOxygen = Math.min(other, Math.max(0, best));
    const filled = new Map(vector).set("O", vector.get("O") + addedOxygen).set(OTHER, other - addedOxygen);
    scored.push({ entry, vector: lumped, filled, addedOxygen, sq: squaredMisfit(filled, lumped) });
  }
  scored.sort((a, b) => a.sq - b.sq);
  const matches = [];
  const seenMinerals = new Set();
  for (const { entry, vector: lumped, filled, addedOxygen, sq } of scored) {
    const missing = notEntered(entry.vector, vector, ignore);
    if (onlyEntered && missing.length) continue;
    if (onePerMineral) {
      if (seenMinerals.has(entry.mineralId)) continue;
      seenMinerals.add(entry.mineralId);
    }
    const match = { ...entry, vector: lumped, misfit: 100 * Math.sqrt(sq), notEntered: missing };
    if (filled) {
      match.queryVector = filled;
      match.addedOxygen = addedOxygen;
      match.atoms = atomFractions(new Map([...filled].filter(([symbol, x]) => symbol !== OTHER && x > 0)));
    }
    matches.push(match);
    if (matches.length >= limit) break;
  }
  return { query, matches };
}

// Weight fractions as atom fractions (each over its atomic mass).
function atomFractions(weightFractions) {
  const atoms = [...weightFractions].map(([symbol, w]) => [symbol, w / ELEMENTS[symbol].weight]);
  const total = atoms.reduce((sum, [, n]) => sum + n, 0);
  return new Map(total > 0 ? atoms.map(([symbol, n]) => [symbol, n / total]) : []);
}

// ---------------------------------------------------------------------------
// Search by oxide weight percent: the oxides are turned into their elements,
// O included, and searched as element weight percents. Which oxide an
// element was reported as (FeO or Fe2O3) then only matters for how much O it
// brings.
// ---------------------------------------------------------------------------

// Elements an oxide analysis lists bare, as anions, with the O that each atom
// stands in for: an oxide analysis counts O for every cation's whole charge,
// so 2 F- (or 1 S2-) have one O too many counted ("- O=F2").
const BARE_ANIONS = { F: 0.5, Cl: 0.5, Br: 0.5, I: 0.5, S: 1, Se: 1, Te: 1, N: 1.5 };

// Valences seen in oxides that the element table doesn't list (MnO2, Pr6O11).
const HIGHEST_OXIDE_VALENCE = { Mn: 7, Pr: 4 };

// "Fe2O3" → { atoms: { Fe: 2, O: 3 } }, "(NH4)2O" too, or { error }.
function readOxide(name) {
  if (/^\(NH4\)2O$/.test(name)) return { atoms: { N: 2, H: 8, O: 1 } };
  if (BARE_ANIONS[name]) return { atoms: { [name]: 1, O: -BARE_ANIONS[name] } };
  const m = /^(REE|[A-Z][a-z]?)(\d*)O(\d*)$/.exec(name.replace(/^RE(?=\d*O)/, "REE"));
  if (!m) {
    if (name === "O") return { error: "Leave out O: it comes from the oxides" };
    if (ELEMENTS[name]) return { error: `${name} isn't an oxide: enter it as one (like SiO2 or FeO), or use Element weight %` };
    return { error: `Not an oxide: ${name}` };
  }
  // REE2O3 (or RE2O3) is the rare earths together, as formulas write them.
  const [, symbol, metal, oxygen] = m;
  if (!ELEMENTS[symbol] || symbol === "O") return { error: `Not an oxide: ${name}` };
  const atoms = { [symbol]: Number(metal || 1), O: Number(oxygen || 1) };
  if (!(atoms[symbol] > 0) || !(atoms.O > 0)) return { error: `Not an oxide: ${name}` };
  const highest = HIGHEST_OXIDE_VALENCE[symbol] || Math.max(...ELEMENTS[symbol].valences);
  if (highest > 0 && (2 * atoms.O) / atoms[symbol] > highest) return { error: `${name} has too much O for ${symbol}: check its subscripts` };
  return { atoms };
}

// "SiO2 55.49, MgO 18.61, CaO 25.90" (also "SiO2: 55.49 %", or a column
// pasted from a spreadsheet or the calculator's oxide table) → { weights:
// Map(symbol → wt %) with O worked out, total } or { error }. Total iron can
// be written FeOT, FeO* or FeO(tot), and water H2O+ and H2O-. F, Cl, Br, I,
// S, Se, Te and N are entered as elements, and the O they replace is taken off
// here, so an "O=F2" line is skipped rather than taken off twice.
export function parseOxidePercents(text) {
  const plain = cleanTable(text)
    .replace(/_(\d+)_/g, "$1")
    .replace(/[-−–]?\s*O\d*\s*[=≡]\s*\(?[A-Z][A-Za-z0-9,+]*\)?\s*[:=]?\s*[-−–]?\s*(\d+(\.\d*)?|\.\d+)\s*%?/g, " ");
  const pair = /(\(NH4\)2O|[A-Za-z][A-Za-z0-9]*)(\*|\([Tt](?:ot(?:al)?)?\)|\([+-]\)|[+-](?=[\s:=]))?(?:\s*[:=]\s*|\s+)(\d+(?:\.\d*)?|\.\d+)(?![A-Za-z0-9.])\s*%?/g;
  const grams = new Map();
  const seen = new Set();
  let total = 0;
  let hasOxide = false;
  for (const [, written, mark = "", amount] of plain.matchAll(pair)) {
    const name = written.replace(/^(FeO|Fe2O3)(?:[Tt](?:ot(?:al)?)?)$/, "$1");
    const { atoms, error } = readOxide(name);
    if (error) return { error };
    const key = name === "H2O" ? name + mark.replace(/[()]/g, "") : name;
    if (seen.has(key)) return { error: `${key} is entered twice` };
    seen.add(key);
    hasOxide ||= atoms.O > 0;
    const parts = Object.entries(atoms).map(([symbol, n]) => [symbol, n * ELEMENTS[symbol].weight]);
    // An anion's amount is its own weight; the O it replaces comes off extra.
    const unit = parts.reduce((sum, [, w]) => sum + Math.max(0, w), 0);
    for (const [symbol, w] of parts) {
      const x = (Number(amount) * w) / unit;
      grams.set(symbol, (grams.get(symbol) || 0) + x);
      total += x;
    }
  }
  const leftover = plain.replace(pair, " ").replace(/[\s,;|]+/g, "");
  if (leftover) return { error: `Couldn't read "${leftover.slice(0, 20)}": enter an oxide and its weight %, like SiO2 55.49, MgO 18.61` };
  if (!grams.size) return { error: "No oxide weight percents" };
  if (!hasOxide) return { error: "Enter at least one oxide, like SiO2 55.49" };
  // Fluorite as CaO + F leaves no O, give or take rounding.
  if (grams.get("O") < 0) {
    total -= grams.get("O");
    grams.set("O", 0);
  }
  if (!(total > 0)) return { error: "The weight percents add up to 0" };
  return { weights: grams, total };
}

// searchByWeights for oxide weight percents. O isn't measured in an oxide
// analysis, only worked out, and a low total is often O the oxides don't show
// (H2O or CO2 not measured, Fe2O3 reported as FeO), so the missing share can
// be O as well as elements not entered: FeO 89.98 still finds hematite.
export function searchByOxides(index, text, options) {
  return rankByWeights(index, parseOxidePercents(text), { ...options, oxygenCanFill: true });
}

// ---------------------------------------------------------------------------
// The searched chemistry written as a match's formula.
// ---------------------------------------------------------------------------

// A count to 3 decimals, or to 1 significant figure under 0.01 (Sn 0.0006),
// where 3 decimals would throw a trace element's weight % far off.
function roundCount(n) {
  return n >= 0.01 ? String(Number(n.toFixed(3))) : String(Number(n.toPrecision(1)));
}
function countText(n) {
  const text = roundCount(n);
  return text === "1" ? "" : `_${text}_`;
}

// Compares two lists of numbers by their first difference.
function lessThan(a, b) {
  for (let k = 0; k < a.length; k++) if (a[k] !== b[k]) return a[k] < b[k];
  return false;
}

// Every decimal count in an app-syntax formula rounded as above.
export function roundCounts(formulaStr) {
  return formulaStr.replace(/_(\d*\.\d+)_/g, (whole, n) => `_${roundCount(Number(n))}_`);
}

// The searched atoms (Map symbol → atom fraction) as a formula the size of
// `targetFormula`. Each searched element the target doesn't have goes with
// the target element it most likely substitutes for: a valence it can take
// closest to that element's (same sign), then its highest valence closest
// (Sn4+ over Sn2+), then the closest atomic mass. The
// target element can be one that wasn't searched for (Ge on spryite's As
// site when no As was entered). The formula is scaled so its atoms add up
// to the target's atoms of the elements searched for plus the sites taken
// by other elements; a target element neither searched for nor taken, like
// O left out of an analysis, doesn't count. Elements come in the target's
// order, each other element right after its site. So Ag 75.74, Ge 5.6,
// S 16.86, Sn 0.01 as argyrodite, Ag8GeS6, is Ag8.07Ge0.886Sn0.001S6.043,
// 15 atoms in all.
// → { formula (app syntax), total (atoms), shared: the target elements
// counted } or null when nothing can be placed.
export function fitToFormula(atoms, targetFormula, ignore = new Set()) {
  let parts;
  try {
    parts = analyzeParts(toAppSyntax(targetFormula));
  } catch {
    return null;
  }
  const target = new Map();
  for (const result of parts) {
    const columns = result.isRange ? result.columns : [result];
    for (const column of columns) {
      for (const a of column.atoms) {
        if (a.symbol === "Bx" || ignore.has(a.symbol) || !(a.count > 0)) continue;
        const known = target.get(a.symbol);
        if (known) known.count += a.count / columns.length;
        else target.set(a.symbol, { count: a.count / columns.length, valence: a.valence });
      }
    }
  }
  // In the order the formula is written ((Fe,Ni)2P: Fe, Ni, P), which the
  // parser's end-member columns don't keep.
  const written = toAppSyntax(targetFormula).replace(/\^[^^]*\^|_[^_]*_/g, " ");
  const position = (symbol) => {
    const at = written.search(new RegExp(`${symbol}(?![a-z])`));
    return at < 0 ? Infinity : at;
  };
  const sites = [...target.keys()].sort((a, b) => position(a) - position(b));
  const after = new Map(sites.map((symbol) => [symbol, []]));
  const extras = [...atoms.keys()].filter((symbol) => !target.has(symbol) && atoms.get(symbol) > 0);
  extras.sort((a, b) => atoms.get(b) - atoms.get(a));
  const trailing = [];
  for (const symbol of extras) {
    const valences = ELEMENTS[symbol]?.valences || [];
    const weight = ELEMENTS[symbol]?.weight || 0;
    let best = null;
    for (const site of sites) {
      const v = target.get(site).valence;
      const same = valences.filter((x) => x !== 0 && v !== 0 && Math.sign(x) === Math.sign(v));
      if (!same.length) continue;
      const highest = same.reduce((a, b) => (Math.abs(b) > Math.abs(a) ? b : a));
      const score = [
        Math.min(...same.map((x) => Math.abs(x - v))),
        Math.abs(highest - v),
        Math.abs((ELEMENTS[site]?.weight || 0) - weight),
      ];
      if (!best || lessThan(score, best.score)) best = { site, score };
    }
    (best ? after.get(best.site) : trailing).push(symbol);
  }
  const counted = sites.filter((symbol) => atoms.has(symbol) || after.get(symbol).length);
  let total = 0;
  for (const symbol of counted) total += target.get(symbol).count;
  let searched = 0;
  for (const x of atoms.values()) searched += x;
  if (!(total > 0) || !(searched > 0)) return null;
  const scale = total / searched;
  const sequence = sites
    .flatMap((symbol) => [...(atoms.has(symbol) ? [symbol] : []), ...after.get(symbol)])
    .concat(trailing);
  const formula = sequence.map((symbol) => `${symbol}${countText(atoms.get(symbol) * scale)}`).join("");
  return { formula, total, shared: counted };
}
