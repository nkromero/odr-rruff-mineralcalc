// Shared theme tokens and helpers used across the main parser view,
// the detailed breakdown view, and the summary comparison view.

import { Fragment } from "react";
import { parseChemicalFormula } from "./odrChemistryFormat.js";

export const COLORS = {
  bg: "#ffffff",
  panel: "#f2f6f9",
  panelAlt: "#e3edf3",
  border: "#c5d6e0",
  text: "#16334d",
  textDim: "#77a8ca",
  // Between text and textDim: citations, which should read easier than
  // the dim labels but still sit back from the formulas.
  textMid: "#4a7a9e",
  accent: "#0088d1",
  accentSoft: "#d6e6ee",
  warn: "#c9672b",
  mono: "'JetBrains Mono', 'Menlo', 'Consolas', monospace",
};

export const tdStyle = {
  padding: "8px 14px",
  textAlign: "center",
  fontFamily: COLORS.mono,
  borderBottom: `1px solid ${COLORS.border}`,
};

export const backButtonStyle = {
  background: COLORS.panelAlt,
  border: `1px solid ${COLORS.border}`,
  color: COLORS.text,
  borderRadius: 8,
  padding: "6px 12px",
  fontSize: 12.5,
  cursor: "pointer",
};

// The formula to show right next to a mineral's name. A "modified ideal
// formula" result (multiple comma-separated site-sharing groups, collapsed
// to a leftmost-element stand-in for the calculation — see expandCommaGroup
// in MineralFormulaParser.jsx) still had the user's actual typed formula
// stashed as originalFormulaStr; that's the real formula and is what
// belongs next to the name, not the collapsed one used to compute the
// breakdown.
export function displayFormulaStr(result) {
  return result.isModifiedIdeal && result.originalFormulaStr ? result.originalFormulaStr : result.formulaStr;
}

// A net charge to 3 decimals, without the minus sign a tiny rounding error
// would leave on a zero ("-0.000").
export function formatCharge(charge) {
  return (Math.abs(charge) < 0.0005 ? 0 : charge).toFixed(3);
}

// Collapses a formula string's '^2+^' / '_2_' notation down to plain text
// for non-React output (e.g. the .txt report) — valence superscripts are
// dropped entirely and subscript digits are kept but unwrapped, e.g.
// "Pb^2+^_2_(CO_3_)_2_(OH)" -> "Pb2(CO3)2(OH)".
export function plainFormulaString(str) {
  let out = "";
  let i = 0;
  while (i < str.length) {
    const c = str[i];
    if (c === "^" || c === "_") {
      const end = str.indexOf(c, i + 1);
      if (end === -1) {
        out += str.slice(i);
        break;
      }
      if (c === "_") out += str.slice(i + 1, end);
      i = end + 1;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

// Renders a formula string's '^2+^' / '_2_' notation as real <sup>/<sub>
// elements, e.g. "Pb^2+^_2_" -> Pb, <sup>2+</sup>, <sub>2</sub>.
export function renderFormula(str, { boxGlyph = true } = {}) {
  const nodes = [];
  let buf = "";
  let key = 0;
  const flush = () => {
    if (buf) {
      nodes.push(buf);
      buf = "";
    }
  };
  let i = 0;
  while (i < str.length) {
    const c = str[i];
    if (c === "^" || c === "_") {
      const end = str.indexOf(c, i + 1);
      if (end === -1) {
        buf += str.slice(i);
        break;
      }
      flush();
      const raw = str.slice(i + 1, end);
      nodes.push(
        c === "^" ? <sup key={key++}>{raw}</sup> : <sub key={key++}>{raw}</sub>
      );
      // A formula has no spaces, so without this the browser treats it as
      // one unbreakable word and a long one runs off the page. A break
      // opportunity after each subscript lets it wrap only between whole
      // element/count units, never inside a symbol or number.
      if (c === "_") nodes.push(<wbr key={key++} />);
      i = end + 1;
      continue;
    }
    // The 'box' vacancy-site token — matched the same case-insensitive way
    // parseFormula recognizes it — reads better on screen as the empty-box
    // glyph than as literal text. Purely cosmetic: the underlying formula
    // string this renders from still has the literal word 'box' in it, so
    // batch search (which matches against that raw string, not this output)
    // still finds it by typing "box".
    if (boxGlyph && str.slice(i, i + 3).toLowerCase() === "box") {
      buf += "☐";
      i += 3;
      continue;
    }
    buf += c;
    i++;
  }
  flush();
  return nodes;
}

// A run of a name that reads as a chemical formula: element symbols and
// brackets, each optionally followed by a count of at most three digits and
// a valence sign, e.g. "(Fe3+)", "NH4", "AlSO4(OH)". It has to stand alone
// (not touch other letters or digits), so a polytype suffix such as the
// "4H" in "Berndtite-4H" or an IMA number like "IMA2009-079" never matches.
const NAME_FORMULA_RUN =
  /(?<![\w.])(?:(?:[A-Z][a-z]?|[()[\]])(?:\d{1,3}(?:\.\d+)?(?:[+-](?![\w]))?)?)+(?![\w.])/g;

// Mineral names use the same markup as formulas, e.g. "Cuatrocapaite-(NH_4_)"
// or "Ixiolite-(Mn^2+^)". A name typed without it, e.g. "Ixiolite-(Fe3+)",
// gets its formula-looking runs put through the ODR formatter first. A name
// that already has '_' / '^' markup is taken as written. <i>…</i> (used for
// polytype letters, e.g. "Wollastonite-2<i>M</i>") renders as italics, and a
// "box" inside a name is left as a word instead of the vacancy glyph.
export function renderMineralName(str) {
  if (!str) return [];
  const formatted = /[_^]/.test(str)
    ? str
    : str.replace(NAME_FORMULA_RUN, (run) => (/\d/.test(run) ? parseChemicalFormula(run) : run));
  return formatted.split(/<i>(.*?)<\/i>/i).map((part, i) => {
    const nodes = renderFormula(part, { boxGlyph: false });
    return i % 2 ? <em key={i}>{nodes}</em> : <Fragment key={i}>{nodes}</Fragment>;
  });
}
