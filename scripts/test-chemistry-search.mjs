#!/usr/bin/env node
// Tests for the reverse chemistry search (src/chemistrySearch.js), run
// against RRUFF's cellparams data in public/odr_rruff/uploads/IMA:
//   1. the vector and misfit maths, on hand-worked formulas
//   2. how typed formulas are read (formats, hydrates, valences, errors)
//   3. every dataset formula read by an independent simple parser, compared
//      with what the search reads
//   4. the ranking, filters and limit against a brute-force least squares
//   5. each dataset finding itself, and known minerals finding themselves
//   6. the element weight % search: reading the input, the maths, and the
//      ranking against brute force
//   7. the searched chemistry written as a match's formula, the "not
//      entered" marks, and the Scale box
//   8. the oxide weight % search: reading the input, the O it works out, the
//      missing share, and the calculator's own oxide tables finding their
//      dataset
//   9. every dataset against itself in all three searches, and measured
//      RRUFF chemistry finding its mineral among the AMCSD and journal records
//  10. input as people paste it: subscript characters, table headings and
//      totals, uncertainties, elements below detection
// Usage: node scripts/test-chemistry-search.mjs [path-to-cellparams_data.js] [--sections=1,2]
// Every section runs unless --sections picks some, e.g. to run them side by side.
// Exits 1 if any check fails.

import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { loadCellparamsRecords } from "./cellparamsRecords.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ARGS = process.argv.slice(2);
const SECTIONS = ARGS.find((a) => a.startsWith("--sections="))?.slice("--sections=".length).split(",").map(Number);
const runs = (n) => !SECTIONS || SECTIONS.includes(n);
const DATA = ARGS.find((a) => !a.startsWith("--")) || join(ROOT, "public/odr_rruff/uploads/IMA/cellparams_data.js");

async function loadAppModules() {
  const outfile = join(tmpdir(), `chemistry-search-test-${process.pid}.mjs`);
  await build({
    stdin: { contents: `export * from "./src/chemistrySearch.js"; export { ELEMENTS } from "./src/elements.js"; export * from "./src/scaleInput.js"; export { computeOxides } from "./src/oxideWeights.js"; export { analyze, scaleFormulaStr } from "./src/MineralFormulaParser.jsx"; export { toLatinLetters, toFormattedFormula } from "./src/odrChemistryFormat.js";`, resolveDir: ROOT, loader: "js" },
    bundle: true,
    platform: "node",
    format: "esm",
    jsx: "automatic",
    outfile,
    logLevel: "warning",
  });
  try {
    return await import(pathToFileURL(outfile).href);
  } finally {
    rmSync(outfile, { force: true });
  }
}

const {
  compositionVector,
  squaredMisfit,
  HYDROGEN,
  buildSearchIndex,
  searchByFormula,
  withoutNotes,
  toAppSyntax,
  parseWeightPercents,
  weightVector,
  weightsToFormula,
  searchByWeights,
  fitToFormula,
  roundCounts,
  readScale,
  parseOxidePercents,
  searchByOxides,
  computeOxides,
  analyze,
  scaleFormulaStr,
  toLatinLetters,
  toFormattedFormula,
  ELEMENTS,
} = await loadAppModules();

// --- a small test harness ---------------------------------------------------
let passed = 0;
const failures = [];
function check(name, ok, detail = "") {
  if (ok) passed++;
  else failures.push(detail ? `${name}: ${detail}` : name);
}
const near = (a, b, tol = 1e-9) => Math.abs(a - b) <= tol;
const vecText = (v) => [...v].map(([s, x]) => `${s}${(100 * x).toFixed(3)}`).join(" ");
function sameVector(a, b, tol = 1e-9) {
  const symbols = new Set([...a.keys(), ...b.keys()]);
  return [...symbols].every((s) => near(a.get(s) || 0, b.get(s) || 0, tol));
}
const vec = (obj) => {
  const total = Object.values(obj).reduce((s, n) => s + n, 0);
  return new Map(Object.entries(obj).map(([s, n]) => [s, n / total]));
};
const section = (title) => console.log(`\n== ${title}`);

// --- 1. vector and misfit maths --------------------------------------------
section("1. Vector and misfit maths");
if (runs(1)) {
  const d = compositionVector("CaMgSi2O6");
  check("diopside reads", !d.error, d.error);
  check("diopside vector", sameVector(d.vector, vec({ Ca: 1, Mg: 1, Si: 2, O: 6 })), vecText(d.vector));
  check("fractions sum to 1", near([...d.vector.values()].reduce((s, x) => s + x, 0), 1));

  for (const f of ["Ca2Mg2Si4O12", "Ca0.5Mg0.5SiO3", "Si2O6CaMg", "MgCaO6Si2", "Ca_1_Mg_1_Si_2_O_6_"]) {
    const v = compositionVector(f);
    check(`scale/order invariant: ${f}`, !v.error && sameVector(v.vector, d.vector), v.error || vecText(v.vector));
  }

  // Valences don't change the vector: Fe2+ and Fe3+ both count as Fe.
  const mixed = compositionVector("Fe^2+^Fe^3+^_2_O_4_");
  check("valences merged per element", !mixed.error && sameVector(mixed.vector, vec({ Fe: 3, O: 4 })), mixed.error || vecText(mixed.vector));

  // Hand-worked misfit: {A .5, B .5} vs {A 1}: (.5)^2 + (.5)^2 = 0.5.
  const a = new Map([["A", 0.5], ["B", 0.5]]);
  const b = new Map([["A", 1]]);
  check("misfit with an element on one side only", near(squaredMisfit(a, b), 0.5));
  check("misfit is symmetric", near(squaredMisfit(a, b), squaredMisfit(b, a)));
  check("misfit to itself is 0", squaredMisfit(a, a) === 0);
  // Disjoint vectors: the most two atom-fraction vectors can differ is 2.
  check("disjoint vectors", near(squaredMisfit(new Map([["A", 1]]), new Map([["B", 1]])), 2));

  // Diopside vs hedenbergite CaFeSi2O6: only Mg->Fe differs, 0.1 each.
  const hd = compositionVector("CaFeSi2O6");
  check("diopside vs hedenbergite", near(squaredMisfit(d.vector, hd.vector), 0.02));

  // Leaving H out: gypsum CaSO4·2H2O without H is Ca1 S1 O6.
  const gypsum = compositionVector("CaSO4·2H2O", new Set(["H"]));
  check("H left out of gypsum", !gypsum.error && sameVector(gypsum.vector, vec({ Ca: 1, S: 1, O: 6 })), gypsum.error || vecText(gypsum.vector));
  const ice = compositionVector("H2O", new Set(["H", "O"]));
  check("nothing left to compare is an error", Boolean(ice.error));
}

// --- 2. reading typed formulas ---------------------------------------------
section("2. Reading typed formulas");
if (runs(2)) {
  const cases = [
    // [typed, expected amounts, label]
    ["Mg.457Si.974Ca.397O4.5", { Mg: 0.457, Si: 0.974, Ca: 0.397, O: 4.5 }, "decimals without a leading 0"],
    ["Mg0.457Si0.974Ca0.397O4.5", { Mg: 0.457, Si: 0.974, Ca: 0.397, O: 4.5 }, "decimals with a leading 0"],
    ["Na.09 Ca.616 Mg.902 Si1.82 O6", { Na: 0.09, Ca: 0.616, Mg: 0.902, Si: 1.82, O: 6 }, "AMCSD spacing"],
    ["  CaCO3  ", { Ca: 1, C: 1, O: 3 }, "surrounding spaces"],
    ["Ca(CO3)", { Ca: 1, C: 1, O: 3 }, "parentheses"],
    ["Ca3(PO4)2", { Ca: 3, P: 2, O: 8 }, "bracket multiplier"],
    ["Mg3[Si4O10](OH)2", { Mg: 3, Si: 4, O: 12, H: 2 }, "square brackets"],
    ["KAl2(AlSi3O10)(OH)2", { K: 1, Al: 3, Si: 3, O: 12, H: 2 }, "two groups"],
    ["CaSO4·2H2O", { Ca: 1, S: 1, O: 6, H: 4 }, "hydrate dot ·"],
    ["CaSO4*2H2O", { Ca: 1, S: 1, O: 6, H: 4 }, "hydrate star * (RRUFF)"],
    ["Ca_1_S_1_O_4_·2H_2_O", { Ca: 1, S: 1, O: 6, H: 4 }, "app syntax hydrate"],
    ["Fe^+3^_2_O_3_", { Fe: 2, O: 3 }, "sign-first valence ^+3^"],
    ["Fe^3+^_2_O_3_", { Fe: 2, O: 3 }, "app valence ^3+^"],
    ["(Fe,Mg)2SiO4", { Fe: 1.5, Mg: 0.5, Si: 1, O: 4 }, "shared site: middle of the end-members"],
    ["Mg_1.5-2.5_SiO_4_", { Mg: 2, Si: 1, O: 4 }, "range: middle"],
    ["Ca_2_[☐]Mg_5_Si_8_O_22_(OH)_2_", { Ca: 2, Mg: 5, Si: 8, O: 24, H: 2 }, "vacancy box"],
    ["(K_0.74_Na_0.02_(H_3_O) _0.24_)_3_Fe_9_(SO_4_)_6_(OH)_18_", { K: 2.22, Na: 0.06, H: 20.16, O: 42.72, Fe: 9, S: 6 }, "space before a count"],
    ["NaCa_2_Fe_5_^2+^(Si_7_AlO_22_)F_2_", { Na: 1, Ca: 2, Fe: 5, Si: 7, Al: 1, O: 22, F: 2 }, "valence after its count"],
    ["(Ce_0.5_La_0.3_REE_0.2_)PO_4_", { Ce: 0.5, La: 0.3, REE: 0.2, P: 1, O: 4 }, "REE"],
    ["Ca(D_2_O)", { Ca: 1, D: 2, O: 1 }, "deuterium"],
    ["3Zn(OH)_2_·ZnSO_4_·5H_2_O", { Zn: 4, O: 15, H: 16, S: 1 }, "leading number on one hydrate part"],
    ["2Ca_1.00_S_1.00_O_3_·H_2_O", { Ca: 2, S: 2, O: 7, H: 2 }, "leading number before a dot"],
    ["Ca_1.95_(P_1.02_O_4_)_2_.2H_2_O", { Ca: 1.95, P: 2.04, O: 10, H: 4 }, "period as the hydrate dot"],
    ["NaCl·2.5H2O", { Na: 1, Cl: 1, H: 5, O: 2.5 }, "decimal hydrate count"],
    ["(Mg_0.97_Fe_0.03_)2SiO_4_", { Mg: 1.94, Fe: 0.06, Si: 1, O: 4 }, "bare count after a bracket"],
    ["Pb_1.98_(Fe_0.87_Al0.12Sb^5+^_0.01_)P_2.00_O7(OH)_3.00_", { Pb: 1.98, Fe: 0.87, Al: 0.12, Sb: 0.01, P: 2, O: 10, H: 3 }, "bare counts mixed in"],
    ["Sb^5+^2O_5_", { Sb: 2, O: 5 }, "bare count after a valence"],
    ["CaSO_4_·2H2O", { Ca: 1, S: 1, O: 6, H: 4 }, "plain hydrate in a formatted formula"],
    ["(K_2.05_Na_1.14_)[Al_5.00_Si_31.01_O_72_]*nH_2_O", { K: 2.05, Na: 1.14, Al: 5, Si: 31.01, O: 73, H: 2 }, "unknown multiplier n taken as 1"],
    ["Mg_x_Fe_2-x_SiO_4_·(x=0.2-0.4)", null, "variable bounded in another part"],
  ];
  for (const [typed, expected, label] of cases) {
    const v = compositionVector(typed);
    if (expected === null) {
      console.log(`   ${label}: ${v.error ? `error: ${v.error}` : vecText(v.vector)}`);
      continue;
    }
    const ok = !v.error && sameVector(v.vector, vec(expected), 1e-9);
    check(`reads ${label}: ${typed}`, ok, v.error || vecText(v.vector));
  }
  const approx = compositionVector("(Fe,Mg)2SiO4");
  check("shared site marked approximate", approx.approximate === true);
  check("exact formula not marked approximate", compositionVector("Mg2SiO4").approximate === false);

  for (const bad of ["", "   ", "Ca(CO3", "Ca)CO3", "cacO3", "Qq2O", "(Ca_0.5_RE_0.5_)CO_3_", "Bright phase is cerrusite."]) {
    const v = compositionVector(bad);
    check(`error for ${JSON.stringify(bad)}`, Boolean(v.error), v.vector ? vecText(v.vector) : "");
  }
  // What happens to typos, reported rather than asserted.
  for (const odd of ["cacO3", "CaCo3", "Qq2O", "SIO2", "Fe2+O", "CaCO3 ", "ca co3"]) {
    const v = compositionVector(odd);
    console.log(`   ${JSON.stringify(odd).padEnd(9)} -> ${v.error ? `error: ${v.error}` : vecText(v.vector)}`);
  }
}

if (runs(2)) {
  const notes = [
    ["Cu_1.00_(Ag_3.28_Cu_2.72_)Ag_9.61_(As_1.63_Sb_0.37_)S_11_  (Dark material is chalcopyrite)", "Cu_1.00_(Ag_3.28_Cu_2.72_)Ag_9.61_(As_1.63_Sb_0.37_)S_11_"],
    ["Fe^3+^_1.93_(Te_1.02_O_3_)_3_·2H_2_O    (Based on 11 O atoms. H2O added as the ideal value)", "Fe^3+^_1.93_(Te_1.02_O_3_)_3_·2H_2_O"],
    ["Ca_1.95_(P_1.02_O_4_)_2_.2H_2_O.    Based on 10 O atoms. H2O added as the ideal value.", "Ca_1.95_(P_1.02_O_4_)_2_.2H_2_O"],
    ["Bright phase is cerrusite.", ""],
    ["lighter phase: (Pb_3.70_Zn_0.30_)_Σ=4_Sb_6.00_S_14.00_ ; darker phase: Sb_2_S_3_", "(Pb_3.70_Zn_0.30_)_Σ=4_Sb_6.00_S_14.00_"],
    ["gray phase: Sb_1.00_As_1.00_; light inclusions: Sb_2.00_", "Sb_1.00_As_1.00_"],
    ["(Mg_2.82_Fe^2+^_1.80_Al_1.24_[box]_0.08_)(Si_2.91_Al_1.09_)O_10_(OH)_8_", "(Mg_2.82_Fe^2+^_1.80_Al_1.24_[box]_0.08_)(Si_2.91_Al_1.09_)O_10_(OH)_8_"],
    ["(Y,REE)PO4", "(Y,REE)PO4"],
    ["Na.09 Ca.616 Mg.902 Si1.82 O6", "Na.09 Ca.616 Mg.902 Si1.82 O6"],
  ];
  for (const [text, expected] of notes) {
    check(`notes cut: ${text.slice(0, 40)}`, withoutNotes(text) === expected, JSON.stringify(withoutNotes(text)));
  }
}

// --- the data ------------------------------------------------------------
const { records: raw, files } = loadCellparamsRecords(DATA);
const records = raw.map((r) => ({ ...r, mineralId: r.outerKey, recordUuid: r.innerKey }));
const t0 = Date.now();
const index = await buildSearchIndex(records);
const withFormula = records.filter((r) => r.empiricalFormula).length;
section(`Data: ${files.length} files, ${records.length.toLocaleString()} records, ${withFormula.toLocaleString()} with a formula`);
console.log(`   index built in ${Date.now() - t0} ms: ${index.entries.length.toLocaleString()} searchable, ${index.unreadable} unreadable`);
const uniqueWithFormula = new Set(records.filter((r) => r.empiricalFormula).map((r) => r.recordUuid)).size;
check("index + unreadable = distinct datasets with a formula", index.entries.length + index.unreadable === uniqueWithFormula, `${index.entries.length} + ${index.unreadable} vs ${uniqueWithFormula}`);
check("fewer than 0.5% unreadable", index.unreadable / withFormula < 0.005, `${index.unreadable}`);
if (runs(3)) {
  let bad = 0;
  for (const e of index.entries) {
    const sum = [...e.vector.values()].reduce((s, x) => s + x, 0);
    if (!near(sum, 1, 1e-9) || [...e.vector.values()].some((x) => !(x > 0) || !Number.isFinite(x))) bad++;
  }
  check("every vector is positive and sums to 1", bad === 0, `${bad} bad vectors`);
  const zirconolite = index.entries.filter((e) => e.formula === "CaZrNbFeO_7_");
  check("a dataset under two minerals is listed once", zirconolite.length === 1 && zirconolite[0].alsoListedAs.length === 1, JSON.stringify(zirconolite.map((e) => [e.mineralName, e.alsoListedAs])));
  const uuids = new Set(index.entries.map((e) => e.recordUuid));
  check("record UUIDs are unique", uuids.size === index.entries.length, `${index.entries.length - uuids.size} repeated`);
  const types = {};
  for (const e of index.entries) types[e.type] = (types[e.type] || 0) + 1;
  console.log(`   by type: ${JSON.stringify(types)}`);
  // Symbols that aren't elements, to spot formulas read wrongly.
  const counts = new Map();
  for (const e of index.entries) for (const s of e.vector.keys()) counts.set(s, (counts.get(s) || 0) + 1);
  console.log(`   ${counts.size} different symbols: ${[...counts].sort((a, b) => b[1] - a[1]).map(([s, n]) => `${s}:${n}`).join(" ")}`);
}

// --- 3. independent parser cross-check ---------------------------------------
// A deliberately simple reader: elements, numbers (subscripts with or without
// _ _), brackets with a multiplier, valences skipped, and a leading number
// after a hydrate dot multiplying the rest of that segment. Formulas with
// anything else (shared sites, ranges, variables, REE, vacancies) are skipped.
function simpleAmounts(formula) {
  // A period right after a count or bracket is a hydrate dot ("_2_.2H_2_O").
  let s = formula.replace(/(?<=[_)\]}])\.(?=\d*[A-Z(])/g, "·").replace(/\*/g, "·").replace(/\^[^^]*\^/g, "").replace(/_/g, " ");
  if (/REE|box|[,☐<>=?Σ-]/.test(s) || /[a-z]{2}/.test(s.replace(/[A-Z][a-z]?/g, " "))) return null;
  if (/[^A-Za-z0-9.()[\]{}· \s]/.test(s)) return null;
  const segments = s.split("·");
  const total = new Map();
  for (const segment of segments) {
    let seg = segment.trim();
    let mult = 1;
    const lead = /^(\d+(?:\.\d+)?|\.\d+)\s*(?=[A-Z([{])/.exec(seg);
    if (lead) {
      mult = parseFloat(lead[1]);
      seg = seg.slice(lead[0].length);
    }
    let i = 0;
    const num = () => {
      const m = /^\s*(\d+(?:\.\d+)?|\.\d+)/.exec(seg.slice(i));
      if (!m) return 1;
      i += m[0].length;
      return parseFloat(m[1]);
    };
    const group = () => {
      const out = new Map();
      while (i < seg.length) {
        const c = seg[i];
        if (c === " ") { i++; continue; }
        if (")]}".includes(c)) break;
        if ("([{".includes(c)) {
          i++;
          const inner = group();
          if (!")]}".includes(seg[i] || "x")) throw new Error("unclosed");
          i++;
          const n = num();
          for (const [el, x] of inner) out.set(el, (out.get(el) || 0) + x * n);
          continue;
        }
        const m = /^[A-Z][a-z]?/.exec(seg.slice(i));
        if (!m) throw new Error(`unexpected ${c}`);
        i += m[0].length;
        const n = num();
        out.set(m[0], (out.get(m[0]) || 0) + n);
      }
      return out;
    };
    let amounts;
    try {
      amounts = group();
      if (i < seg.length) return null;
    } catch {
      return null;
    }
    for (const [el, x] of amounts) total.set(el, (total.get(el) || 0) + x * mult);
  }
  for (const [el, x] of total) if (!(x > 0)) total.delete(el);
  const sum = [...total.values()].reduce((a, b) => a + b, 0);
  return sum > 0 ? new Map([...total].map(([el, x]) => [el, x / sum])) : null;
}

section("3. Every dataset formula vs an independent simple parser");
if (runs(3)) {
  let compared = 0;
  let skipped = 0;
  const mismatches = [];
  for (const e of index.entries) {
    const simple = simpleAmounts(withoutNotes(e.formula));
    if (!simple) {
      skipped++;
      continue;
    }
    compared++;
    if (!sameVector(simple, e.vector, 1e-6)) mismatches.push(e);
  }
  console.log(`   compared ${compared.toLocaleString()}, skipped ${skipped.toLocaleString()} (shared sites, ranges, variables, REE...)`);
  console.log(`   ${mismatches.length} differ`);
  for (const e of mismatches.slice(0, 15)) {
    console.log(`   ${e.type} ${e.mineralName}: ${e.formula}\n      search: ${vecText(e.vector)}\n      simple: ${vecText(simpleAmounts(withoutNotes(e.formula)))}`);
  }
  check("independent parser agrees on 99.9%", mismatches.length / compared < 0.001, `${mismatches.length} of ${compared}`);
}

// --- 4. ranking vs brute force ---------------------------------------------
// Independent least squares over the index's vectors, with its own
// renormalization for left-out elements.
function bruteForce(queryVector, { ignore = new Set(), types } = {}) {
  const q = new Map([...queryVector].filter(([s]) => !ignore.has(s)));
  const qTotal = [...q.values()].reduce((a, b) => a + b, 0);
  for (const [s, x] of q) q.set(s, x / qTotal);
  const out = [];
  for (const e of index.entries) {
    if (types && !types.has(e.type)) continue;
    const kept = [...e.vector].filter(([s]) => !ignore.has(s));
    const total = kept.reduce((a, [, x]) => a + x, 0);
    if (!(total > 0)) continue;
    const d = new Map(kept.map(([s, x]) => [s, x / total]));
    let sum = 0;
    for (const s of new Set([...q.keys(), ...d.keys()])) sum += ((q.get(s) || 0) - (d.get(s) || 0)) ** 2;
    out.push({ e, misfit: 100 * Math.sqrt(sum) });
  }
  return out.sort((a, b) => a.misfit - b.misfit);
}

// The search's results agree with brute force when their misfits match
// rank by rank (ties can come in either order) and each result's misfit is
// right for that dataset.
function compareToBruteForce(label, formula, options, limit = 50) {
  const result = searchByFormula(index, formula, { ...options, limit });
  if (result.error) return check(label, false, result.error);
  const queryAll = compositionVector(formula).vector;
  const expected = bruteForce(queryAll, options);
  const misfitByUuid = new Map(expected.map(({ e, misfit }) => [e.recordUuid, misfit]));
  const n = Math.min(limit, expected.length);
  check(`${label}: result count`, result.matches.length === n, `${result.matches.length} vs ${n}`);
  let ok = true;
  for (let i = 0; i < result.matches.length; i++) {
    const m = result.matches[i];
    if (!near(m.misfit, expected[i].misfit, 1e-6) || !near(m.misfit, misfitByUuid.get(m.recordUuid), 1e-6)) {
      ok = false;
      check(`${label}: rank ${i + 1}`, false, `${m.mineralName} ${m.misfit} vs ${expected[i].misfit}`);
      break;
    }
    if (options.types && !options.types.has(m.type)) {
      ok = false;
      check(`${label}: type filter`, false, `${m.type} at rank ${i + 1}`);
      break;
    }
  }
  if (ok) check(`${label}: matches brute force`, true);
}

section("4. Ranking vs brute-force least squares");
if (runs(4)) {
  const H = new Set(["H"]);
  const queries = ["CaMgSi2O6", "Mg.457Si.974Ca.397O4.5", "CaCO3", "Fe2SiO4", "NaAlSi3O8", "CaSO4·2H2O", "Cu2(CO3)(OH)2", "PbS", "Au"];
  for (const q of queries) {
    compareToBruteForce(`${q} (H left out)`, q, { ignore: H });
    compareToBruteForce(`${q} (H kept)`, q, {});
  }
  compareToBruteForce("CaMgSi2O6 RRUFF only", "CaMgSi2O6", { ignore: H, types: new Set(["R"]) });
  compareToBruteForce("CaMgSi2O6 AMCSD + Journal", "CaMgSi2O6", { ignore: H, types: new Set(["A", "J"]) });
  compareToBruteForce("CaMgSi2O6 top 500", "CaMgSi2O6", { ignore: H }, 500);

  // 200 random dataset formulas as queries.
  let seed = 12345;
  const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  let randomOk = 0;
  const randomBad = [];
  for (let k = 0; k < 200; k++) {
    const e = index.entries[Math.floor(rand() * index.entries.length)];
    if ([...e.vector.keys()].every((s) => H.has(s))) {
      k--;
      continue;
    }
    const formula = withoutNotes(e.formula);
    const result = searchByFormula(index, formula, { ignore: H, limit: 20 });
    const expected = bruteForce(compositionVector(formula).vector, { ignore: H });
    const agree = !result.error && result.matches.every((m, i) => near(m.misfit, expected[i].misfit, 1e-6));
    agree ? randomOk++ : randomBad.push(`${e.formula} (${result.error || "ranking differs"})`);
  }
  check("200 random queries match brute force", randomBad.length === 0, randomBad.slice(0, 3).join("; "));
  console.log(`   random queries agreeing: ${randomOk} of 200`);

  // One per mineral: no mineral twice, and each is that mineral's best.
  const one = searchByFormula(index, "CaMgSi2O6", { ignore: H, onePerMineral: true, limit: 100 });
  const ids = one.matches.map((m) => m.mineralId);
  check("one per mineral: no repeats", new Set(ids).size === ids.length);
  const all = bruteForce(compositionVector("CaMgSi2O6").vector, { ignore: H });
  const bestByMineral = new Map();
  for (const { e, misfit } of all) if (!bestByMineral.has(e.mineralId)) bestByMineral.set(e.mineralId, misfit);
  const expectedOrder = [...bestByMineral.values()].slice(0, 100);
  check(
    "one per mineral: each mineral's best, in order",
    one.matches.every((m, i) => near(m.misfit, bestByMineral.get(m.mineralId), 1e-6) && near(m.misfit, expectedOrder[i], 1e-6))
  );
  check("misfits never go down", one.matches.every((m, i) => i === 0 || m.misfit >= one.matches[i - 1].misfit));
  check("no types ticked gives no results", searchByFormula(index, "CaCO3", { types: new Set() }).matches.length === 0);
  check("a bad formula gives an error, not results", Boolean(searchByFormula(index, "Ca(CO3", {}).error));
}

// --- 5. self-retrieval and known minerals ------------------------------------
section("5. Datasets and known minerals finding themselves");
if (runs(5)) {
  const H = new Set(["H"]);
  // Every 25th dataset: searching its own formula has to give misfit 0 at
  // rank 1, with the dataset itself among the zero-misfit ties.
  let total = 0;
  let found = 0;
  const lost = [];
  for (let i = 0; i < index.entries.length; i += 25) {
    const e = index.entries[i];
    if ([...e.vector.keys()].every((s) => H.has(s))) continue;
    total++;
    const result = searchByFormula(index, withoutNotes(e.formula), { ignore: H, limit: 5000 });
    if (result.error) {
      lost.push(`${e.mineralName}: ${e.formula} (${result.error})`);
      continue;
    }
    const zero = result.matches.filter((m) => m.misfit < 1e-6);
    if (zero.some((m) => m.recordUuid === e.recordUuid)) found++;
    else lost.push(`${e.mineralName}: ${e.formula}`);
  }
  console.log(`   ${found} of ${total} datasets come back at misfit 0`);
  check("every sampled dataset finds itself", found === total, lost.slice(0, 5).join("; "));

  // Ideal formulas of well-known minerals: the mineral should be among the
  // best matches (polymorphs tie, so any rank with the best misfit counts).
  const known = [
    ["SiO2", "Quartz"], ["Mg2SiO4", "Forsterite"], ["Fe2SiO4", "Fayalite"], ["NaAlSi3O8", "Albite"],
    ["KAlSi3O8", "Microcline"], ["CaAl2Si2O8", "Anorthite"], ["CaMgSi2O6", "Diopside"], ["CaFeSi2O6", "Hedenbergite"],
    ["CaCO3", "Calcite"], ["CaMg(CO3)2", "Dolomite"], ["MgCO3", "Magnesite"], ["FeCO3", "Siderite"],
    ["CaSO4·2H2O", "Gypsum"], ["BaSO4", "Baryte"], ["CaF2", "Fluorite"], ["NaCl", "Halite"], ["FeS2", "Pyrite"],
    ["PbS", "Galena"], ["ZnS", "Sphalerite"], ["Fe3O4", "Magnetite"], ["Fe2O3", "Hematite"], ["Al2O3", "Corundum"],
    ["TiO2", "Rutile"], ["ZrSiO4", "Zircon"], ["Ca5(PO4)3F", "Fluorapatite"], ["Mg3Al2(SiO4)3", "Pyrope"],
    ["Ca3Al2(SiO4)3", "Grossular"], ["Al2SiO5", "Kyanite"], ["Cu2(CO3)(OH)2", "Malachite"], ["Au", "Gold"],
    ["Cu", "Copper"], ["MgAl2O4", "Spinel"], ["Mg3Si4O10(OH)2", "Talc"], ["KAl2(AlSi3O10)(OH)2", "Muscovite"],
  ];
  for (const [formula, mineral] of known) {
    for (const ignore of [H, new Set()]) {
      const result = searchByFormula(index, formula, { ignore, onePerMineral: true, limit: 30 });
      const best = result.matches[0]?.misfit;
      const hit = result.matches.find((m) => m.mineralName === mineral);
      const ok = hit && near(hit.misfit, best, 0.05);
      check(`${formula} finds ${mineral}${ignore.size ? "" : " (H kept)"}`, ok, hit ? `misfit ${hit.misfit.toFixed(2)} vs best ${best.toFixed(2)} (${result.matches[0].mineralName})` : `not in the top 30; best ${result.matches[0]?.mineralName}`);
    }
  }

  // Slightly off formulas still find the right mineral near the top.
  const nearby = [
    ["Ca0.95Mg1.05Si2O6", "Diopside"],
    ["Mg1.8Fe0.2SiO4", "Forsterite"],
    ["Ca0.98Mg0.02CO3", "Calcite"],
    ["Na0.9K0.1AlSi3O8", "Albite"],
  ];
  for (const [formula, mineral] of nearby) {
    const result = searchByFormula(index, formula, { ignore: H, onePerMineral: true, limit: 5 });
    check(`${formula} has ${mineral} in the top 5`, result.matches.some((m) => m.mineralName === mineral), result.matches.map((m) => m.mineralName).join(", "));
  }

  // Timing: a search over every dataset.
  const t = Date.now();
  for (let k = 0; k < 10; k++) searchByFormula(index, "CaMgSi2O6", { ignore: H });
  console.log(`   one search: ${((Date.now() - t) / 10).toFixed(0)} ms`);
}

// --- 6. element weight % search --------------------------------------------
section("6. Element weight % search");
if (runs(6)) {
  const H = new Set(["H"]);
  const wt = (symbol) => ELEMENTS[symbol].weight;

  // Reading the input.
  const goodInputs = ["Na 39.34, Cl 60.66", "Na: 39.34; Cl=60.66 %", "Na\t39.34\nCl\t60.66", "Na39.34Cl60.66", "Na 39.34 | Cl 60.66"];
  for (const text of goodInputs) {
    const p = parseWeightPercents(text);
    check(`reads ${JSON.stringify(text)}`, !p.error && p.weights.get("Na") === 39.34 && p.weights.get("Cl") === 60.66 && p.weights.size === 2, p.error);
  }
  for (const bad of ["", "Na", "Na 39 Cl", "Na 1 Na 2", "na 39", "Xx 3", "Na 0 Cl 0", "NaCl", "Na 39, Cl 60, oops"]) {
    check(`error for ${JSON.stringify(bad)}`, Boolean(parseWeightPercents(bad).error));
  }
  check("total kept", near(parseWeightPercents("Na 39, Cl 60.5").total, 99.5));

  // Maths: NaCl's weight vector, by hand.
  const nacl = weightVector(compositionVector("NaCl").vector);
  const naShare = wt("Na") / (wt("Na") + wt("Cl"));
  check("NaCl weight vector", near(nacl.get("Na"), naShare) && near(nacl.get("Cl"), 1 - naShare), vecText(nacl));
  const abellaite = weightVector(compositionVector("NaPb2(CO3)2(OH)").vector);
  check("abellaite weight % as in the page's example", ["Na 4.00", "Pb 72.14", "C 4.18", "O 19.50", "H 0.18"].every((t) => {
    const [symbol, x] = t.split(" ");
    return (100 * abellaite.get(symbol)).toFixed(2) === x;
  }), vecText(abellaite));
  check("weight vector sums to 1", near([...abellaite.values()].reduce((a, b) => a + b, 0), 1));
  check("unknown element has no weight vector", weightVector(new Map([["Zz", 1]])) === null);

  // The formula made from weight % reads back as the same atom vector.
  for (const f of ["NaCl", "CaMgSi2O6", "NaPb2(CO3)2(OH)", "Mg1.8Fe0.2SiO4"]) {
    const atoms = compositionVector(f).vector;
    const back = compositionVector(weightsToFormula(weightVector(atoms)));
    check(`weights → formula → atoms: ${f}`, !back.error && sameVector(back.vector, atoms, 1e-4), back.error || vecText(back.vector));
  }

  const asText = (weights, scale = 1) => [...weights].map(([symbol, w]) => `${symbol} ${(100 * w * scale).toFixed(6)}`).join(", ");
  const tiny = { entries: [{ type: "R", recordUuid: "nacl", mineralId: "m1", mineralName: "Halite", vector: compositionVector("NaCl").vector, alsoListedAs: [] }] };

  // What the numbers don't add up to is "Other": the dataset's elements that
  // weren't entered, added together. Over 100 % is rescaled to 100 %.
  const naOnly = searchByWeights(tiny, `Na ${(100 * naShare).toFixed(6)}`);
  check("an element left out goes into Other", near(naOnly.matches[0].misfit, 0, 1e-4) && near(naOnly.query.other, 1 - naShare, 1e-6), naOnly.matches[0].misfit);
  const fortyForty = searchByWeights(tiny, "Na 40, Cl 40").matches[0];
  const fortyByHand = 100 * Math.sqrt((0.4 - naShare) ** 2 + (0.4 - (1 - naShare)) ** 2 + 0.2 ** 2);
  check("Na 40, Cl 40 vs halite by hand", near(fortyForty.misfit, fortyByHand, 1e-9), `${fortyForty.misfit} vs ${fortyByHand}`);
  const under = searchByWeights(tiny, asText(nacl, 0.97));
  check("total under 100%: the rest is Other", near(under.matches[0].misfit, 3 * Math.sqrt(1 + naShare ** 2 + (1 - naShare) ** 2), 1e-4) && near(under.query.total, 97, 1e-3), under.matches[0].misfit);
  const over = searchByWeights(tiny, asText(nacl, 1.03));
  check("total over 100%: rescaled", near(over.matches[0].misfit, 0, 1e-4) && over.query.other === 0, over.matches[0].misfit);
  const withRest = { entries: ["NaClO", "NaClFe", "Na2Cl2FeMg"].map((f) => ({ type: "R", recordUuid: f, mineralId: f, mineralName: f, vector: compositionVector(f).vector, alsoListedAs: [] })) };
  const naclo = weightVector(compositionVector("NaClO").vector);
  const restQuery = `Na ${(100 * naclo.get("Na")).toFixed(6)}, Cl ${(100 * naclo.get("Cl")).toFixed(6)}`;
  const restResult = searchByWeights(withRest, restQuery);
  check("a dataset whose other elements fill the rest matches", restResult.matches[0].recordUuid === "NaClO" && near(restResult.matches[0].misfit, 0, 1e-4), restResult.matches.map((m) => `${m.recordUuid} ${m.misfit}`).join(", "));
  const femg = weightVector(compositionVector("Na2Cl2FeMg").vector);
  const lumpedMisfit = searchByWeights(withRest, "Na 30, Cl 50").matches.find((m) => m.recordUuid === "Na2Cl2FeMg").misfit;
  const zerosMisfit = searchByWeights(withRest, "Na 30, Cl 50, Fe 0, Mg 0").matches.find((m) => m.recordUuid === "Na2Cl2FeMg").misfit;
  const restShare = femg.get("Fe") + femg.get("Mg");
  check("unentered elements are compared added together", near(lumpedMisfit, 100 * Math.sqrt((0.3 - femg.get("Na")) ** 2 + (0.5 - femg.get("Cl")) ** 2 + (0.2 - restShare) ** 2), 1e-9), lumpedMisfit);
  check("an element entered as 0 counts on its own", near(zerosMisfit, 100 * Math.sqrt((0.3 - femg.get("Na")) ** 2 + (0.5 - femg.get("Cl")) ** 2 + femg.get("Fe") ** 2 + femg.get("Mg") ** 2 + 0.2 ** 2), 1e-9), zerosMisfit);

  // Rescale to 100%: any total scaled to 100 %, no Other, each element not
  // entered counts as 0 on its own.
  const rescaledUnder = searchByWeights(tiny, asText(nacl, 0.8), { rescale: true });
  check("rescale: total under 100% scaled up", near(rescaledUnder.matches[0].misfit, 0, 1e-4) && !rescaledUnder.query.vector.has("Other"), rescaledUnder.matches[0].misfit);
  const rescaledForty = searchByWeights(tiny, "Na 40, Cl 40", { rescale: true }).matches[0];
  check("rescale: Na 40, Cl 40 is Na 50, Cl 50", near(rescaledForty.misfit, 100 * Math.hypot(0.5 - naShare, 0.5 - (1 - naShare)), 1e-9), rescaledForty.misfit);
  const rescaledSplit = searchByWeights(withRest, "Na 37.5, Cl 62.5", { rescale: true }).matches.find((m) => m.recordUuid === "Na2Cl2FeMg").misfit;
  check("rescale: unentered elements count on their own", near(rescaledSplit, 100 * Math.sqrt((0.375 - femg.get("Na")) ** 2 + (0.625 - femg.get("Cl")) ** 2 + femg.get("Fe") ** 2 + femg.get("Mg") ** 2), 1e-9), rescaledSplit);
  const rescaledH = searchByWeights(tiny, `${asText(nacl, 0.9)}, H 5`, { ignore: H, rescale: true });
  check("rescale: typed H left out", near(rescaledH.matches[0].misfit, 0, 1e-4), rescaledH.matches[0].misfit);
  const withH = searchByWeights(tiny, `${asText(nacl)}, H 5`, { ignore: H });
  check("typed H left out", near(withH.matches[0].misfit, 0, 1e-4) && !withH.query.vector.has("H"), withH.matches[0].misfit);
  check("nothing left is an error", Boolean(searchByWeights(tiny, "H 5", { ignore: H }).error));
  const kcl = searchByWeights(tiny, asText(weightVector(compositionVector("(K.1Na.9)Cl").vector))).matches[0];
  const k = weightVector(compositionVector("(K.1Na.9)Cl").vector);
  const byHand = 100 * Math.sqrt((k.get("Na") - naShare) ** 2 + k.get("K") ** 2 + (k.get("Cl") - (1 - naShare)) ** 2);
  check("(K.1Na.9)Cl vs NaCl misfit by hand", near(kcl.misfit, byHand, 1e-3), `${kcl.misfit} vs ${byHand}`);

  // Ranking against brute force, with and without H, and the filters.
  const usable = index.entries.filter((e) => weightVector(e.vector));
  console.log(`   ${usable.length.toLocaleString()} of ${index.entries.length.toLocaleString()} datasets have a weight vector`);
  check("almost every dataset has a weight vector", usable.length >= index.entries.length - 50, index.entries.length - usable.length);
  // queryWeights: fractions adding up to at most 1; the rest is "other".
  // With rescale, the kept fractions are scaled to 1 and each dataset
  // element not entered counts on its own.
  const brute = (queryWeights, ignore, types, rescale = false) => {
    const ignored = [...queryWeights].filter(([s]) => ignore.has(s)).reduce((a, [, x]) => a + x, 0);
    const q = new Map([...queryWeights].filter(([s]) => !ignore.has(s)).map(([s, x]) => [s, x / (1 - ignored)]));
    const keptSum = [...q.values()].reduce((a, b) => a + b, 0);
    if (rescale) for (const [s, x] of q) q.set(s, x / keptSum);
    const qOther = rescale ? 0 : 1 - keptSum;
    const out = [];
    for (const e of index.entries) {
      if (types && !types.has(e.type)) continue;
      const kept = [...e.vector].filter(([s]) => !ignore.has(s));
      const masses = kept.map(([s, x]) => [s, x * (ELEMENTS[s]?.weight ?? NaN)]);
      const m = masses.reduce((a, [, x]) => a + x, 0);
      if (!(m > 0)) continue;
      const w = new Map(masses.map(([s, x]) => [s, x / m]));
      let sq = 0;
      let wOther = 0;
      for (const [s, x] of w) if (!q.has(s)) rescale ? (sq += x * x) : (wOther += x);
      for (const [s, x] of q) sq += (x - (w.get(s) || 0)) ** 2;
      sq += (qOther - wOther) ** 2;
      out.push([e.recordUuid, 100 * Math.sqrt(sq)]);
    }
    return out.sort((a, b) => a[1] - b[1]);
  };
  let agree = 0, selfFound = 0, selfTries = 0, tries = 0;
  for (let i = 0; i < usable.length; i += Math.floor(usable.length / 150)) {
    const e = usable[i];
    const ignore = tries % 2 ? H : new Set();
    const types = tries % 3 === 0 ? new Set(["R"]) : undefined;
    tries++;
    // Every third query leaves out its first element, which then is Other.
    const queryWeights = weightVector(e.vector);
    if (tries % 3 === 1 && queryWeights.size > 1) queryWeights.delete([...queryWeights.keys()][0]);
    const rescale = tries % 5 === 0;
    const result = searchByWeights(index, asText(queryWeights, rescale ? 0.9 : 1), { ignore, types, rescale, limit: 20 });
    if (result.error) {
      if (![...queryWeights.keys()].every((s) => ignore.has(s))) failures.push(`weight search error: ${result.error}`);
      tries--;
      continue;
    }
    const expected = brute(queryWeights, ignore, types, rescale).slice(0, 20);
    if (result.matches.every((m, j) => near(m.misfit, expected[j][1], 1e-3))) agree++;
    if (!types || types.has(e.type)) {
      selfTries++;
      if (result.matches[0].misfit < 1e-3) selfFound++;
    }
  }
  check(`ranking agrees with brute force (${agree}/${tries})`, agree === tries);
  check(`datasets find themselves at misfit 0 in weight % (${selfFound}/${selfTries})`, selfFound === selfTries);

  const limited = searchByWeights(index, asText(abellaite), { ignore: H, limit: 7 });
  check("limit", limited.matches.length === 7);
  const best = searchByWeights(index, asText(abellaite), { ignore: H, onePerMineral: true, limit: 30 });
  check("one per mineral", new Set(best.matches.map((m) => m.mineralId)).size === best.matches.length);
  const amcsdOnly = searchByWeights(index, asText(abellaite), { ignore: H, types: new Set(["A"]), limit: 30 });
  check("type filter", amcsdOnly.matches.every((m) => m.type === "A"));

  // Known minerals, from the weight % of their ideal formula.
  const known = [
    ["NaCl", "Halite"],
    ["SiO2", "Quartz"],
    ["CaCO3", "Calcite"],
    ["CaMgSi2O6", "Diopside"],
    ["Mg2SiO4", "Forsterite"],
    ["NaAlSi3O8", "Albite"],
    ["CaSO4·2H2O", "Gypsum"],
    ["FeS2", "Pyrite"],
    ["Al2SiO5", "Kyanite"],
    ["NaPb2(CO3)2(OH)", "Abellaite"],
  ];
  for (const [formula, mineral] of known) {
    const query = asText(weightVector(compositionVector(formula).vector));
    const result = searchByWeights(index, query, { ignore: H, onePerMineral: true, limit: 5 });
    check(`${formula} by weight % has ${mineral} in the top 5`, result.matches.some((m) => m.mineralName === mineral), result.matches.map((m) => m.mineralName).join(", "));
  }

  const t = Date.now();
  for (let i = 0; i < 10; i++) searchByWeights(index, asText(abellaite), { ignore: H });
  console.log(`   one weight % search: ${((Date.now() - t) / 10).toFixed(0)} ms`);
}

// --- 7. as the match's formula, not-entered marks, Scale box ----------------
section("7. As the match's formula, not-entered marks, Scale box");
if (runs(7)) {
  const H = new Set(["H"]);
  const fitWeights = (text, target, ignore = new Set()) => fitToFormula(searchByWeights({ entries: [] }, text).query.atoms, target, ignore);
  const counts = (formula) => {
    const out = new Map();
    for (const [, symbol, n] of formula.matchAll(/([A-Z][a-z]?)(?:_([\d.]+)_)?/g)) out.set(symbol, (out.get(symbol) || 0) + Number(n ?? 1));
    return out;
  };
  const sum = (m) => [...m.values()].reduce((a, b) => a + b, 0);

  // His argyrodite analysis (R050437): 15 atoms, Ag first, Sn next to Ge.
  const arg = fitWeights("Ge 5.6 Ag 75.74 S 16.86 Sn 0.01", "Ag_8_Ge^4+^S_6_");
  const argCounts = counts(arg.formula);
  check("argyrodite: 15 atoms", near(sum(argCounts), 15, 0.002) && arg.total === 15, arg.formula);
  check("argyrodite: order Ag, Ge, Sn, S", [...argCounts.keys()].join(" ") === "Ag Ge Sn S", arg.formula);
  const atomsOf = (symbol, wt) => wt / ELEMENTS[symbol].weight;
  const argAtoms = atomsOf("Ag", 75.74) + atomsOf("Ge", 5.6) + atomsOf("S", 16.86) + atomsOf("Sn", 0.01);
  const snExact = (15 * atomsOf("Sn", 0.01)) / argAtoms;
  check("argyrodite: Sn trace to 1 significant figure", argCounts.get("Sn") === Number(snExact.toPrecision(1)), `${argCounts.get("Sn")} vs ${snExact}`);
  check("argyrodite: 3 decimals at most", ![...arg.formula.matchAll(/_(\d*\.\d+)_/g)].some(([, n]) => Number(n) >= 0.01 && n.split(".")[1].length > 3), arg.formula);
  // Same atom ratios as typed: Ag/S from weights.
  const agS = (75.74 / ELEMENTS.Ag.weight) / (16.86 / ELEMENTS.S.weight);
  check("argyrodite: Ag/S ratio kept", near(argCounts.get("Ag") / argCounts.get("S"), agS, 0.002), argCounts.get("Ag") / argCounts.get("S"));

  // His Fe 58 Ni 22 P 20: 4 atoms as Fe3P with Ni by Fe; 3 as (Fe,Ni)2P.
  const fe3p = fitWeights("Fe 58 Ni 22 P 20", "Fe_3_P");
  check("Fe3P: 4 atoms, Ni next to Fe", near(sum(counts(fe3p.formula)), 4, 0.002) && [...counts(fe3p.formula).keys()].join(" ") === "Fe Ni P", fe3p.formula);
  const fe2p = fitWeights("Fe 58 Ni 22 P 20", "(Fe,Ni)_2_P");
  check("(Fe,Ni)2P: 3 atoms, in written order", near(sum(counts(fe2p.formula)), 3, 0.002) && [...counts(fe2p.formula).keys()].join(" ") === "Fe Ni P", fe2p.formula);
  check("no elements in common and nothing to place", fitWeights("Na 50", "S") === null);
  // Spryite, Ag8(As3+0.5As5+0.5)S6, with no As entered: Ge takes the As
  // site, so 15 atoms, Ge between Ag and S.
  const spry = fitWeights("Ge 5.6 Ag 75.74 S 16.86 Sn 0.01", "Ag_8_(As^3+^_0.5_As^5+^_0.5_)S_6_");
  check("spryite: Ge on the As site, 15 atoms", spry.total === 15 && [...counts(spry.formula).keys()].join(" ") === "Ag Ge Sn S" && spry.shared.join(" ") === "Ag As S", JSON.stringify(spry));
  // O not entered: scaled on the elements that were.
  const abel = fitWeights("Na 3.9 Pb 71 C 4.1", "NaPb^2+^_2_(CO_3_)_2_(OH)", H);
  check("abellaite without O: 5 atoms of Na, Pb, C", near(sum(counts(abel.formula)), 5, 0.002) && abel.shared.join(" ") === "Na Pb C", abel.formula);
  // A formula search's atoms, too.
  const di = fitToFormula(compositionVector("Ca2Mg2Si4O12").vector, "CaMgSi_2_O_6_");
  check("formula: Ca2Mg2Si4O12 as diopside is CaMgSi2O6", di.formula === "CaMgSi_2_O_6_", di.formula);

  check("roundCounts", roundCounts("Ag_8.06994_Sn_0.000412_S_6_Ge_0.98149_") === "Ag_8.07_Sn_0.0004_S_6_Ge_0.981_", roundCounts("Ag_8.06994_Sn_0.000412_S_6_Ge_0.98149_"));

  // Not-entered marks and hiding them.
  const tiny = { entries: ["NaCl", "Na3AsS4", "NaClO"].map((f) => ({ type: "R", recordUuid: f, mineralId: f, mineralName: f, vector: compositionVector(f).vector, alsoListedAs: [] })) };
  const marked = searchByWeights(tiny, "Na 39.34, Cl 60.66");
  const byId = new Map(marked.matches.map((m) => [m.recordUuid, m.notEntered.join(",")]));
  check("not-entered marks", byId.get("NaCl") === "" && byId.get("Na3AsS4") === "As,S" && byId.get("NaClO") === "O", JSON.stringify([...byId]));
  const hidden = searchByWeights(tiny, "Na 39.34, Cl 60.66", { onlyEntered: true });
  check("only datasets with no elements not entered", hidden.matches.map((m) => m.recordUuid).join() === "NaCl");
  const zero = searchByWeights(tiny, "Na 39.34, Cl 60.66, O 0", { onlyEntered: true });
  check("an element entered as 0 isn't 'not entered'", zero.matches.some((m) => m.recordUuid === "NaClO"));
  const formulaMarks = searchByFormula(tiny, "NaCl", { onlyEntered: true });
  check("formula search hides them too", formulaMarks.matches.map((m) => m.recordUuid).join() === "NaCl");
  const ignoredH = searchByFormula({ entries: [{ type: "R", recordUuid: "g", mineralId: "g", mineralName: "g", vector: compositionVector("CaSO4·2H2O").vector, alsoListedAs: [] }] }, "CaSO4", { ignore: H });
  check("left-out H isn't 'not entered'", ignoredH.matches[0].notEntered.length === 0);

  // The Scale box.
  const c = new Map([["Ag", 8.531], ["Ge", 0.8], ["S", 5.755]]);
  const scaleCases = [["2", 2], ["1/2", 0.5], ["15/(8.531+5.755)", 15 / (8.531 + 5.755)], ["S=6", 6 / 5.755], ["S = 6", 6 / 5.755], ["total=15", 15 / 15.086], ["atoms = 15", 15 / 15.086], ["2*3", 6], ["(1+1)/4", 0.5], [" 3 ", 3]];
  for (const [text, factor] of scaleCases) {
    const got = readScale(text, c);
    check(`scale ${JSON.stringify(text)}`, near(got.factor, factor, 1e-12), JSON.stringify(got));
  }
  for (const bad of ["", "abc", "Cu=2", "1/0", "(2", "S=0", "-2", "2 3", "s=6"]) {
    check(`scale error for ${JSON.stringify(bad)}`, Boolean(readScale(bad, c).error), JSON.stringify(readScale(bad, c)));
  }
}

// --- 8. oxide weight % ------------------------------------------------------
if (runs(8)) {
  section("8. Oxide weight %");
  const w = (s) => ELEMENTS[s].weight;
  // Reading.
  const diopside = "SiO2 55.49, MgO 18.61, CaO 25.90";
  const want = parseOxidePercents(diopside);
  check("diopside total", near(want.total, 100, 1e-9), String(want.total));
  check("diopside Si", near(want.weights.get("Si"), (55.49 * w("Si")) / (w("Si") + 2 * w("O")), 1e-9));
  check("O is the rest", near([...want.weights.values()].reduce((a, b) => a + b, 0), 100, 1e-9));
  for (const text of ["SiO2: 55.49 % MgO=18.61; CaO 25.90%", "SiO2\t55.49\nMgO\t18.61\nCaO\t25.90", "SiO₂ 55.49 MgO 18.61 CaO 25.9", "SiO_2_ 55.49, MgO 18.61, CaO 25.90"]) {
    const p = parseOxidePercents(text);
    check(`reads ${JSON.stringify(text)}`, !p.error && sameVector(p.weights, want.weights), p.error);
  }
  for (const iron of ["FeOT", "FeO*", "FeO(T)", "FeOtot", "FeO(tot)", "FeOt"]) {
    const p = parseOxidePercents(`${iron} 50, SiO2 50`);
    check(`total iron ${iron}`, !p.error && sameVector(p.weights, parseOxidePercents("FeO 50, SiO2 50").weights), p.error);
  }
  const both = parseOxidePercents("FeO 31.03, Fe2O3 68.97");
  check("FeO + Fe2O3 is magnetite", !both.error && sameVector(new Map([...both.weights].map(([s, x]) => [s, x / both.total])), weightVector(compositionVector("Fe3O4").vector), 2e-4), both.error);
  const water = parseOxidePercents("Al2O3 60, H2O+ 30, H2O- 10");
  check("H2O+ and H2O-", !water.error && near(water.weights.get("H"), (40 * 2 * w("H")) / (2 * w("H") + w("O")), 1e-9), water.error);
  for (const ok of ["MnO2 100", "Pr6O11 100", "U3O8 100", "CeO2 100", "SO2 5 CaO 95", "(NH4)2O 10, SO3 90", "K2O 0, SiO2 100"]) {
    check(`accepts ${ok}`, !parseOxidePercents(ok).error, parseOxidePercents(ok).error);
  }
  for (const bad of ["", "SiO2", "SiO2 40 MgO", "SiO2 40 SiO2 2", "sio2 40", "Si 40", "O 40", "Fe 5, SiO2 95", "AlO3 50", "Na2O2 5", "XxO 3", "SiO2 0", "F 40", "SiO2 40, oops", "SiO255.49", "CaCO3 100"]) {
    check(`error for ${JSON.stringify(bad)}`, Boolean(parseOxidePercents(bad).error), JSON.stringify([...(parseOxidePercents(bad).weights || [])]));
  }

  // The O that F replaces comes off, once, whether or not O=F2 is entered.
  const topaz = parseOxidePercents("Al2O3 55.40, SiO2 32.65, F 20.65");
  const topazIdeal = weightVector(compositionVector("Al2SiO4F2").vector);
  check("topaz total 100 after O=F2", near(topaz.total, 100, 0.02), String(topaz.total));
  check("topaz elements", [...topazIdeal].every(([s, x]) => near(topaz.weights.get(s) / topaz.total, x, 2e-4)));
  for (const line of ["- O=F2 -8.69", "-O=F2 8.69", "O=F2 -8.69", "- O=F_2_\t-8.695", "O=F 8.69"]) {
    const p = parseOxidePercents(`Al2O3 55.40\nSiO2 32.65\nF 20.65\n${line}`);
    check(`skips ${JSON.stringify(line)}`, !p.error && sameVector(p.weights, topaz.weights), p.error);
  }
  const fluorite = parseOxidePercents("CaO 71.83, F 48.67");
  check("fluorite keeps no O", near(fluorite.weights.get("O"), 0, 0.02) && near(fluorite.total, 100, 0.03), vecText(fluorite.weights));

  // Known minerals, one dataset each.
  const made = await buildSearchIndex(
    ["CaMgSi2O6", "Fe2O3", "FeO", "FeS", "Fe", "CaCO3", "CaO", "Mg(OH)2", "MgO", "Ca3Fe2Si3O12", "Ca3Al2Si3O12", "KAl2AlSi3O10(OH)2", "KAlSi3O8"].map((formula, i) => ({
      recordType: "J", recordUuid: `u${i}`, mineralId: `m${i}`, mineralName: formula, empiricalFormula: formula, reference: "", downloadUrl: "", id: String(i),
    }))
  );
  const H = new Set(["H"]);
  const first = (text, options = { ignore: H }) => searchByOxides(made, text, options).matches[0];
  for (const [text, formula, addedO] of [
    [diopside, "CaMgSi2O6", 0],
    ["FeO 89.98", "Fe2O3", 10.02],
    ["FeO 100", "FeO", 0],
    ["CaO 56.03", "CaCO3", 31.97],
    ["CaO 100", "CaO", 0],
    ["MgO 69.11", "Mg(OH)2", null],
    ["CaO 33.10, FeO 28.28, SiO2 35.47", "Ca3Fe2Si3O12", 3.15],
    ["K2O 11.82, Al2O3 38.40, SiO2 45.25", "KAl2AlSi3O10(OH)2", null],
  ]) {
    const m = first(text);
    check(`${text} finds ${formula}`, m.formula === formula && (addedO === null || near(100 * m.addedOxygen || 0, addedO, 0.03)), `${m.formula} misfit ${m.misfit} O+${100 * m.addedOxygen}`);
  }
  check("FeO 89.98 as hematite is Fe2O3", fitToFormula(first("FeO 89.98").atoms, "Fe2O3").formula === "Fe_2_O_3_", fitToFormula(first("FeO 89.98").atoms, "Fe2O3").formula);
  check("Rescale: FeO 89.98 finds FeO", first("FeO 89.98", { rescale: true }).formula === "FeO" && first("FeO 89.98", { rescale: true }).misfit < 0.01);

  // The split of the missing share is the best one: no other does better.
  const q = searchByOxides(made, "CaO 40, SiO2 30", { ignore: H, limit: 100 });
  for (const m of q.matches) {
    let best = Infinity;
    for (let k = 0; k <= 1000; k++) {
      const t = (q.query.other * k) / 1000;
      const v = new Map(q.query.vector).set("O", q.query.vector.get("O") + t).set("Other", q.query.other - t);
      best = Math.min(best, 100 * Math.sqrt(squaredMisfit(v, m.vector)));
    }
    check(`best split for ${m.formula}`, m.misfit <= best + 1e-9 && near(m.misfit, best, 0.03), `${m.misfit} vs ${best}`);
  }

  // The calculator's own oxide table for a dataset finds that dataset.
  let tried = 0;
  const lost = [];
  const balanced = index.entries.filter((e) => !e.approximate);
  for (let i = 0; i < balanced.length; i += 97) {
    const e = balanced[i];
    let table;
    try {
      table = computeOxides(analyze(`x\t${toAppSyntax(e.formula)}`));
    } catch {
      continue;
    }
    if (!table) continue;
    // Oxides of one element at two valences are separate rows, which stay so.
    const text = table.rows.map((row) => `${row.formula}\t${row.percent.toFixed(4)}`).join("\n");
    const parsed = parseOxidePercents(text);
    if (parsed.error) {
      lost.push(`${e.formula}: ${parsed.error}`);
      continue;
    }
    tried++;
    const found = searchByOxides({ entries: [e] }, text, {}).matches[0];
    // Near-balanced formulas have slightly more or less O than their oxides.
    if (!(found.misfit < 0.5)) lost.push(`${e.mineralName} ${e.formula}: ${found.misfit}`);
  }
  console.log(`   ${tried} datasets' oxide tables searched`);
  check("oxide tables find their dataset", tried > 50 && lost.length === 0, `${tried} tried; ${lost.length} lost: ${lost.slice(0, 6).join(" | ")}`);
}

// --- 9. every dataset, and measured chemistry --------------------------------
if (runs(9)) {
  section("9. Every dataset, and measured chemistry");
  const H = new Set(HYDROGEN);
  const asText = (weights, digits, factor = () => 1) => [...weights].map(([s, x]) => `${s} ${(100 * x * factor()).toFixed(digits)}`).join(", ");
  const lost = { formula: [], weight: [], fit: [] };
  for (const e of index.entries) {
    const only = { entries: [e] };
    if (![...e.vector.keys()].every((s) => H.has(s))) {
      const r = searchByFormula(only, withoutNotes(e.formula), { ignore: H });
      if (!(r.matches?.[0]?.misfit < 1e-6)) lost.formula.push(`${e.mineralName} ${e.formula} ${r.error || ""}`);
    }
    // Two decimals, as an analysis is written.
    const r = searchByWeights(only, asText(weightVector(e.vector), 2));
    if (!(r.matches?.[0]?.misfit < 0.05)) lost.weight.push(`${e.mineralName} ${e.formula} ${r.error || ""}`);
    const fit = fitToFormula(e.vector, withoutNotes(e.formula));
    const back = fit && compositionVector(fit.formula);
    if (!back?.vector || 100 * Math.sqrt(squaredMisfit(back.vector, e.vector)) > 0.3) lost.fit.push(`${e.mineralName} ${e.formula}`);
  }
  for (const [kind, list] of Object.entries(lost)) check(`every dataset finds itself: ${kind}`, list.length === 0, `${list.length}: ${list.slice(0, 4).join(" | ")}`);

  let seed = 7;
  const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  const noise = () => 1 + 0.04 * (rand() - 0.5); // up to 2 % off either way
  const elsewhere = new Set(index.entries.filter((e) => e.type !== "R").map((e) => e.mineralId));
  const measured = index.entries.filter((e) => e.type === "R" && elsewhere.has(e.mineralId));
  const options = { ignore: H, types: new Set(["A", "J"]), onePerMineral: true, limit: 5 };
  let tried = 0;
  const found = { formula: 0, weight: 0 };
  for (let i = 0; i < measured.length; i += Math.ceil(measured.length / 150)) {
    const e = measured[i];
    tried++;
    const has = (r) => r.matches?.some((m) => m.mineralId === e.mineralId);
    if (has(searchByFormula(index, withoutNotes(e.formula), options))) found.formula++;
    if (has(searchByWeights(index, asText(weightVector(e.vector), 2, noise), options))) found.weight++;
  }
  console.log(`   of ${tried} measured RRUFF samples, mineral in the top 5: ${found.formula} by formula, ${found.weight} by weight % with noise`);
  check("measured chemistry: over 90% in the top 5", found.formula > 0.9 * tried && found.weight > 0.9 * tried, JSON.stringify(found));
}

// --- 10. input as people paste it ---------------------------------------------
if (runs(10)) {
  section("10. Pasted input");
  const none = { entries: [] };
  const read = (f) => searchByFormula(none, f).query?.vector;
  for (const [text, same] of [
    ["CaMgSi₂O₆", "CaMgSi2O6"], ["CaSO₄·2H₂O", "CaSO4·2H2O"], ["Fe³⁺₂O₃", "Fe2O3"], ["Mg₁.₅Fe₀.₅SiO₄", "Mg1.5Fe0.5SiO4"],
    ["CaSO4.2H2O", "CaSO4·2H2O"], ["CaSO4.0.5H2O", "CaSO4·0.5H2O"], ["CuSO4.5H2O", "CuSO4·5H2O"], ["Cu3(AsO4)2.5H2O", "Cu3(AsO4)2·5H2O"], ["Al2Si2O5(OH)4.2H2O", "Al2Si2O5(OH)4·2H2O"],
  ]) check(`${text} is ${same}`, read(text) && sameVector(read(text), read(same)), searchByFormula(none, text).error);
  const empirical = read("Mg.457Si.974O4.5H2O");
  check("a decimal count stays one next to other decimals", near(empirical.get("O") / empirical.get("Mg"), 5.5 / 0.457, 1e-6), vecText(empirical));
  check("weight percents in the formula box are an error", Boolean(searchByFormula(none, "SiO2 55.49, MgO 18.61").error) && Boolean(searchByFormula(none, "SiO2 55.49").error));

  const same = (parse, text, plain) => {
    const a = parse(text);
    const b = parse(plain);
    check(`reads ${JSON.stringify(text)}`, !a.error && sameVector(a.weights, b.weights) && [...a.weights.keys()].sort().join() === [...b.weights.keys()].sort().join(), a.error || vecText(a.weights));
  };
  const salt = "Na 39.34 Cl 60.66";
  for (const [text, plain] of [
    ["Na 39.34\nCl 60.66\nTotal 100.00", salt], ["Na 39.34 Cl 60.66 Sum: 100 %", salt], ["Element Wt%\nNa 39.34\nCl 60.66", salt], ["Element (wt.%) Na 39.34 Cl 60.66", salt],
    ["Na 39.34 wt%, Cl 60.66 wt%", salt], ["Na 39.34(5) Cl 60.66(3)", salt], ["Na 39.34±0.05 Cl 60.66 ± 0.1", salt],
    ["Na 39.34 Cl 60.66 K <0.01", `${salt} K 0`], ["Na 39.34 K bdl Cl 60.66", `${salt} K 0`], ["Na 39.34 K b.d.l. Cl 60.66", `${salt} K 0`],
    ["Na 39.34 K n.d. Cl 60.66", salt], ["Na 39.34 K - Cl 60.66", salt], ["Na 39.34 Cl 60.66 K –", salt], ["Nd 50 Sm 50", "Nd 50, Sm 50"],
  ]) same(parseWeightPercents, text, plain);
  const di = "SiO2 55.49 MgO 18.61 CaO 25.90";
  for (const [text, plain] of [
    ["Oxide wt%\nSiO2 55.49\nMgO 18.61\nCaO 25.90\nTotal 100.00", di], ["SiO2: 55.49, MgO: 18.61, CaO: 25.90, Sum: 100", di], ["SiO2 55.49(3) MgO 18.61(2) CaO 25.90(1)", di],
    ["SiO2 55.49 K2O <0.01 MgO 18.61 CaO 25.90", `${di} K2O 0`], ["SiO2 55.49 K2O - MgO 18.61 CaO 25.90 Na2O n.d.", di],
    ["Al2O3 60, H2O(+) 30, H2O(-) 10", "Al2O3 60, H2O+ 30, H2O- 10"], ["RE2O3 60 P2O5 40", "REE2O3 60 P2O5 40"], ["(NH4)2O 10, SO3 90", "SO3 90, (NH4)2O 10"],
    ["CaO 55.6 P2O5 42.2 F 3.77 Cl -\n- O=F2 -1.59\nTotal 99.98", "CaO 55.6 P2O5 42.2 F 3.77"], ["FeO(total) 50 SiO2 50", "FeO 50 SiO2 50"],
  ]) same(parseOxidePercents, text, plain);
  for (const bad of ["Na 39,34 Cl 60,66", "Na -5 Cl 60", "Na 39.34 Cl", "Total 100"]) check(`still an error: ${bad}`, Boolean(parseWeightPercents(bad).error));
  for (const bad of ["SiO2 55,49 MgO 18,61", "SiO2 -1 MgO 5", "LOI 2 SiO2 50", "Total 100"]) check(`still an error: ${bad}`, Boolean(parseOxidePercents(bad).error));

  // Cyrillic look-alikes, in the calculator and all three searches.
  // Every convertible letter written as an escape, so the test can't be
  // fooled by its own source having the wrong alphabet.
  for (const [cyrillic, latin] of [
    ["\u0410\u0412\u0415\u041a\u041c\u041d\u041e\u0420\u0421\u0422\u0423\u0425\u0406\u0405\u0408", "ABEKMHOPCTYXISJ"],
    ["\u0430\u0432\u0435\u043a\u043c\u043e\u0440\u0442\u0441\u0443\u0445\u0456\u0455\u0458", "abekmoptcyxisj"],
  ]) check(`Cyrillic as ${latin}`, toLatinLetters(cyrillic) === latin, toLatinLetters(cyrillic));
  // Centered dots that look like "·" (R050347.2 has U+0387), plain or formatted.
  for (const code of [0x0387, 0x2022, 0x2027, 0x2219, 0x22c5, 0x30fb, 0xff65]) {
    const dot = String.fromCharCode(code);
    for (const f of ["Be_3_Al_2_Si_6_O_18_·0.18Na", "Be3Al2Si6O18·0.18Na"]) {
      const read = toFormattedFormula(f.replace("·", dot));
      check(`dot U+${code.toString(16)} in ${f}`, read === "Be_3_Al_2_Si_6_O_18_·0.18Na", read);
    }
  }
  const amounts = (f) => JSON.stringify(analyze(`x\t${toFormattedFormula(f)}`).atoms.map((a) => [a.symbol, a.count, a.percent]));
  for (const [cyrillic, latin] of [["N\u0430Cl", "NaCl"], ["\u0421\u0430\u0421\u041e3", "CaCO3"], ["N\u0430_2_\u0421O_3_", "Na_2_CO_3_"]]) {
    check(`calculator: ${latin} with Cyrillic letters`, amounts(cyrillic) === amounts(latin) && toFormattedFormula(cyrillic) === toFormattedFormula(latin), amounts(cyrillic));
    check(`search: ${latin} with Cyrillic letters`, sameVector(read(cyrillic), read(latin)));
  }
  same(parseWeightPercents, "N\u0430 39.34 \u0421l 60.66", salt);
  same(parseOxidePercents, "SiO2 55.49 \u041cgO 18.61 \u0421\u0430\u041e 25.90", di);
  let refused = "";
  try {
    analyze("x\tF\u0433O");
  } catch (e) {
    refused = e.message;
  }
  check("a Cyrillic letter with no Latin look-alike is an error", /Cyrillic/.test(refused) && Boolean(searchByFormula(none, "F\u0433O").error), refused);
  const kasatkinite = index.entries.find((e) => e.mineralName === "Kasatkinite" && /[\u0400-\u04ff]/.test(e.formula));
  check("Kasatkinite has Na, not N", !kasatkinite || (kasatkinite.vector.has("Na") && !kasatkinite.vector.has("N")), kasatkinite && vecText(kasatkinite.vector));

  // The calculator: a leading number multiplies its own hydrate part only.
  const atomsOf = (f) => {
    const out = {};
    for (const a of analyze(`x\t${f}`).atoms) out[a.symbol] = Number(((out[a.symbol] || 0) + a.count).toFixed(6));
    return out;
  };
  for (const [f, want, scaled] of [
    ["3Zn(OH)_2_·ZnSO_4_·5H_2_O", { Zn: 4, O: 15, H: 16, S: 1 }, "6Zn(OH)_2_·2ZnSO_4_·10H_2_O"],
    ["2Ca_1.00_S_1.00_O_3_·H_2_O", { Ca: 2, S: 2, O: 7, H: 2 }, "4Ca_1.00_S_1.00_O_3_·2H_2_O"],
    ["6(Fe_0.9_S)·5[Mg(OH)_2_]", { Fe: 5.4, S: 6, Mg: 5, O: 10, H: 10 }, "12(Fe_0.9_S)·10[Mg(OH)_2_]"],
    ["CaSO_4_·2H_2_O", { Ca: 1, S: 1, O: 6, H: 4 }, "Ca_2_S_2_O_8_·4H_2_O"],
    ["CaSO_4_·H_2_O", { Ca: 1, S: 1, O: 5, H: 2 }, "Ca_2_S_2_O_8_·2H_2_O"],
    ["CaSO_4_·0.5H_2_O", { Ca: 1, S: 1, O: 4.5, H: 1 }, "Ca_2_S_2_O_8_·1H_2_O"],
    ["Mg_3_(SO_4_·2H_2_O)_2_·3NaCl·KCl", { Mg: 3, S: 2, O: 12, H: 8, Na: 3, Cl: 4, K: 1 }, null],
  ]) {
    const got = atomsOf(f);
    check(`calculator reads ${f}`, Object.keys({ ...got, ...want }).every((s) => got[s] === want[s]), JSON.stringify(got));
    const twice = scaleFormulaStr(f, 2);
    if (scaled) check(`scaled ×2: ${f}`, twice === scaled, twice);
    const doubled = atomsOf(twice);
    check(`×2 doubles every atom: ${f}`, Object.keys(want).every((s) => near(doubled[s], 2 * want[s], 1e-6)), `${twice} ${JSON.stringify(doubled)}`);
  }

  // The same through the calculator box, which converts what's typed first.
  for (const typed of ["3Zn(OH)2·ZnSO4·5H2O", "3Zn(OH)_2_·ZnSO_4_·5H_2_O", "_3_Zn(OH)_2_·ZnSO_4_·_5_H_2_O"]) {
    const box = toFormattedFormula(typed);
    const twice = scaleFormulaStr(box, 2);
    check(`calculator box: ${typed}`, JSON.stringify(atomsOf(box)) === JSON.stringify({ Zn: 4, O: 15, H: 16, S: 1 }), `${box} ${JSON.stringify(atomsOf(box))}`);
    check(`calculator box ×2: ${typed}`, twice === "6Zn(OH)_2_·2ZnSO_4_·10H_2_O", twice);
  }
  check("a leading number stays bare", toFormattedFormula("3Zn(OH)2·ZnSO4·5H2O") === "3Zn(OH)_2_·ZnSO_4_·5H_2_O", toFormattedFormula("3Zn(OH)2·ZnSO4·5H2O"));

  // Leave out H takes deuterium with it.
  const brucite = await buildSearchIndex([{ recordType: "A", recordUuid: "d", mineralId: "d", mineralName: "Brucite", empiricalFormula: "Mg O2 D2", reference: "", downloadUrl: "", id: "" }]);
  const deuterated = searchByFormula(brucite, "Mg(OH)2", { ignore: new Set(HYDROGEN) }).matches[0];
  check("Mg(OH)2 finds deuterated brucite", deuterated.misfit < 1e-6 && deuterated.notEntered.length === 0, String(deuterated.misfit));
}

// --- report -----------------------------------------------------------------
console.log(`\n${passed} passed, ${failures.length} failed`);
for (const f of failures) console.log(`  FAIL ${f}`);
process.exit(failures.length ? 1 : 0);
