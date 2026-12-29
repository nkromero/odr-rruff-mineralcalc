import React, { useState, useMemo, useCallback, useEffect, useRef, useLayoutEffect, memo } from "react";
import { loadMineralsFromFile, loadMineralsFromApi } from "./mineralDataSources.js";
import { COLORS, tdStyle, renderFormula, renderMineralName, backButtonStyle, displayFormulaStr, formatCharge } from "./shared.jsx";
import { SummaryView, SummaryDetail, FormulaHeader } from "./SummaryView.jsx";
import { formatDetailText, downloadTxt } from "./reportText.js";
import { toFormattedFormula, toLatinLetters } from "./odrChemistryFormat.js";
import { ELEMENTS, REE_ELEMENTS } from "./elements.js";
import { solveSiteFill } from "./siteFill.js";
import { readScale, atomCounts } from "./scaleInput.js";

// A subscript containing a letter is one of two very different things:
//   Type 1 — a clean numeric range, e.g. '_4.5-2.5_': the dash just
//     separates two plain numbers. The first becomes "column 1"'s count,
//     the second "column 2"'s (site-sharing between two end-member
//     compositions).
//   Type 2 — an algebraic expression in a single variable (almost always
//     'x', but sometimes 'y', 'z', 'n', etc. — the source data isn't
//     consistent), e.g. '_40-2x_' or '_x/2_'. The dash there is a minus
//     sign, not a range separator. This is only solvable because mineral
//     formulas conventionally state the variable's bound elsewhere in the
//     same string, e.g. '(0.2 ≤ x ≤ 0.5)' — see findVariableBounds below.
//     Resolving it turns the algebraic subscript into the same
//     { start, end, low, high } shape a Type 1 range produces, so every
//     column/mass/charge computation downstream doesn't need to know which
//     kind actually produced the range.
// A formula that depends on *more than one* distinct variable (e.g. both x
// and y, each with its own independent bound) is deliberately left
// unsupported: for a single variable, "column 1"/"column 2" just means
// "evaluate at each end of the stated interval," but with two independent
// variables there's no textual basis for knowing whether their extremes are
// meant to pair up (both low, both high) or vary independently — guessing
// would silently misrepresent the real end-member compositions, so this
// throws instead of picking an arbitrary pairing.
function isCleanRange(raw) {
  return /^\d+(?:\.\d+)?-\d+(?:\.\d+)?$/.test(raw);
}

// Parses a fraction like '1/3' (seen in bound clauses such as 'x ≤ 1/3') as
// well as a plain number; NaN if `raw` is neither.
function parseNum(raw) {
  const s = raw.trim();
  const frac = s.match(/^(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)$/);
  if (frac) return parseFloat(frac[1]) / parseFloat(frac[2]);
  return parseFloat(s);
}

// Decomposes an algebraic subscript's raw content into a sum of terms, each
// either a bare constant or a coefficient*variable[/divisor] — e.g.
// '18+x/2' -> [{value: 18}, {variable: 'x', value: 0.5}], read as
// 18 + 0.5*x. Returns null if `raw` doesn't cleanly decompose this way —
// e.g. stray text like 'max' (a transcription artifact seen in the source
// data) or a three-number typo like '0.4-0-8' — so the caller can hard-fail
// rather than silently guess at a malformed expression.
function parseLinearExpr(raw) {
  let s = raw.trim();
  if (s.length >= 2 && s[0] === "(" && s[s.length - 1] === ")") {
    s = s.slice(1, -1).trim();
  }
  const chunks = s.match(/[+-]?[^+-]+/g);
  if (!chunks) return null;
  const terms = [];
  for (const chunk of chunks) {
    const m = chunk.trim().match(/^([+-]?)\s*(\d+(?:\.\d+)?)?\s*([a-z])?(?:\s*\/\s*(\d+(?:\.\d+)?))?$/);
    if (!m || (m[2] === undefined && m[3] === undefined)) return null;
    const sign = m[1] === "-" ? -1 : 1;
    const coeff = m[2] !== undefined ? parseFloat(m[2]) : 1;
    const divisor = m[4] !== undefined ? parseFloat(m[4]) : 1;
    terms.push({ variable: m[3] || null, value: (sign * coeff) / divisor });
  }
  return terms;
}

function evalLinearExpr(terms, value) {
  return terms.reduce((sum, t) => sum + (t.variable ? t.value * value : t.value), 0);
}

// Finds every '_..._' subscript in the formula whose content isn't a clean
// Type 1 range but does contain a lowercase letter — i.e. every candidate
// Type 2 algebraic subscript — gathered up front (before the real
// recursive-descent parse below) so all of them can be resolved against a
// single shared variable bound looked up once per formula.
function findAlgebraicSubscripts(str) {
  const found = [];
  const re = /_([^_]*)_/g;
  let m;
  while ((m = re.exec(str))) {
    const raw = m[1];
    if (raw && /[a-z]/.test(raw) && !isCleanRange(raw)) {
      found.push({ raw, index: m.index });
    }
  }
  return found;
}

// Scans the *whole* formula string — an algebraic subscript's variable
// bound is almost always stated elsewhere in that same string, e.g. a
// trailing '(0.2 ≤ x ≤ 0.5)' — for a bound on `varName`. Recognizes the
// handful of notations actually seen in the source data:
//   - a double inequality, '0.2 ≤ x ≤ 0.5' (mixing '≤'/'≈'/'~' freely,
//     since they're used interchangeably as bound markers in practice, e.g.
//     '0.2 ≈ x ≤ 0.5');
//   - an '=' range, 'x = 0.05-0.08';
//   - a one-sided upper bound, 'x ≤ 0.5' or 'x ≤ 1/3', whose missing lower
//     bound defaults to 0 — these are always non-negative
//     substitution/occupancy fractions in this domain;
//   - a single approximate/exact value, 'x ~ 0.5', 'x ≈ 0.4', 'x = 0.43'.
// A strict '<' or '>' is treated exactly the same as its closed-interval
// sibling ('≤'/'≥') — '<' resolves a bound the same way '≤' does, and '>'
// is left unresolved the same way '≥' already is (see the one-sided lower
// bound note below).
// Anything else — the variable mentioned with no parseable bound nearby, or
// one mangled by a transcription typo like '0.4-0-8' or '0 ≤ x << 2' — is
// reported as 'malformed' or 'not_found' rather than guessed at.
function findVariableBounds(str, varName) {
  const NUM = "\\d+(?:\\.\\d+)?(?:\\s*/\\s*\\d+(?:\\.\\d+)?)?";
  const DBL_OP = "([<≤≦≈~])";
  // A captured number must end cleanly here -- whitespace, a closing
  // bracket, a separator, or the end of the string -- not run straight into
  // more digits/a dash. Required as a *trailing* check on the overall match
  // rather than a lookahead glued to the number itself, because a greedy
  // number that fails a glued lookahead can just backtrack to a shorter
  // prefix that dodges it (e.g. the typo 'x = 0.4-0-8' backtracking '0.4'
  // down to '0' and silently "resolving" x=0 instead of being rejected).
  const TERM = "(?=[\\s\\),;\\]]|$)";

  let m = str.match(new RegExp(`(${NUM})\\s*${DBL_OP}\\s*\\b${varName}\\b\\s*${DBL_OP}\\s*(${NUM})${TERM}`));
  if (m) {
    return { kind: "range", low: parseNum(m[1]), high: parseNum(m[4]) };
  }

  m = str.match(new RegExp(`\\b${varName}\\b\\s*=\\s*(\\d+(?:\\.\\d+)?)\\s*-\\s*(\\d+(?:\\.\\d+)?)${TERM}`));
  if (m) return { kind: "range", low: parseNum(m[1]), high: parseNum(m[2]) };

  m = str.match(new RegExp(`\\b${varName}\\b\\s*([<≤≦])\\s*(${NUM})${TERM}`));
  if (m) {
    return { kind: "range", low: 0, high: parseNum(m[2]) };
  }

  // A lower-only bound ('x > 0.5' / 'x ≥ 0.5') has no natural default upper
  // bound the way an upper-only bound's missing lower end defaults to 0 —
  // there's no sense in which an occupancy/substitution fraction in this
  // domain has an obvious ceiling, so it can't be resolved into a range
  // either way, whether written with '>' or '≥'. Left unmatched here so it
  // falls through to the generic 'malformed'/'not_found' handling below.

  m = str.match(new RegExp(`\\b${varName}\\b\\s*[~≈=]\\s*(${NUM})${TERM}`));
  if (m) return { kind: "point", value: parseNum(m[1]) };

  // Last resort: does `varName` show up anywhere outside a subscript at
  // all? Checked against the string with every '_..._' subscript blanked
  // out, so e.g. the 'x' in '_18+x/2_' — flanked by '+' and '/', so it
  // reads as a free-standing word — doesn't get mistaken for a bound note
  // that merely failed to parse; that formula truly has no bound stated.
  const outsideSubscripts = str.replace(/_[^_]*_/g, " ");
  if (new RegExp(`\\b${varName}\\b`).test(outsideSubscripts)) return { kind: "malformed" };
  return { kind: "not_found" };
}

// A count is either a plain number, or — for a Type 1 range subscript — a
// { low, high } pair. These two helpers let arithmetic (multiplying a group
// count into its sub-atoms, summing counts of merged atoms) work the same
// way regardless of which shape either side is.
// A single representative number for a count, whichever shape it's in —
// used only for weighting a group valence split across atoms (see the
// bracket branch of parseTerms), where exact low/high fidelity doesn't
// matter the way it does for the real mass/count math above.
function repCount(count) {
  return typeof count === "number" ? count : (count.low + count.high) / 2;
}

function mulCount(base, factor) {
  if (typeof base === "number" && typeof factor === "number") return base * factor;
  const bLow = typeof base === "number" ? base : base.low;
  const bHigh = typeof base === "number" ? base : base.high;
  const fLow = typeof factor === "number" ? factor : factor.low;
  const fHigh = typeof factor === "number" ? factor : factor.high;
  return { low: bLow * fLow, high: bHigh * fHigh };
}

function addCount(a, b) {
  if (typeof a === "number" && typeof b === "number") return a + b;
  const aLow = typeof a === "number" ? a : a.low;
  const aHigh = typeof a === "number" ? a : a.high;
  const bLow = typeof b === "number" ? b : b.low;
  const bHigh = typeof b === "number" ? b : b.high;
  return { low: aLow + bLow, high: aHigh + bHigh };
}

// ---------------------------------------------------------------------------
// Recursive-descent parser.
//   Element  := [A-Z][a-z]*
//   Valence  := '^' digits [+-]? '^'      (optional, right after an element)
//   Count    := '_' number '_'            (optional, after an element or ')')
//                number may be a decimal (e.g. '_1.5_'); a Type 1 range like
//                '_0.5-2.5_' produces a { low, high } count (see
//                isCleanRange above); a Type 2 algebraic subscript like
//                '_40-2x_' or '_x/2_' is resolved against a variable bound
//                stated elsewhere in the formula and produces the same
//                shape (see findVariableBounds) — unless the formula
//                depends on more than one variable, which throws instead.
//   Group    := ('(' Term* ')' | '[' Term* ']' | '{' Term* '}') Valence? Count?
//                bracket types are interchangeable in meaning but a closing
//                bracket must match the type it opened with, e.g. '[' ... ')'
//                throws a mismatched-bracket error. A Valence directly after
//                the closing bracket (e.g. '(AsS)^3-^') states the charge of
//                the whole enclosed complex ion, not any one atom in it. When
//                the atoms' ordinary valences add up to it (H3O+ = 3×H+1 +
//                O-2) those are used (see naturalGroupValences); otherwise it
//                is split across the group's atoms in proportion to their
//                own counts, so summing count*valence over the group still
//                totals exactly the stated group charge (see the bracket
//                branch of parseTerms below). This overrides whatever
//                valence — explicit or default — each atom would otherwise
//                have picked up on its own.
//   '·' is a hydrate/chain separator and is simply skipped.
//   A ',' anywhere in the formula throws, UNLESS it's immediately followed by
//   the literal 'REE' (e.g. '(Y,REE)') — that one case is resolved by
//   dropping the ',REE' and using whichever element sat to its left for the
//   actual weight/valence/count math. The displayed formula string is never
//   touched by this substitution, so the UI still shows 'Y,REE' as typed.
//   (A ',REE' after a non-REE element, e.g. '(Ca,REE)', is removed before
//   parsing ever starts — see dropOptionalRee.)
// ---------------------------------------------------------------------------
function parseFormula(str) {
  let i = 0;
  const n = str.length;
  // Every Type 1 range's exact position in `str`, so the caller can rebuild
  // a concrete formula string per end-member (see substituteRanges below).
  // A resolved Type 2 algebraic span (see readCount) is pushed in here too,
  // once evaluated down to concrete numbers — from this point on the two
  // types are indistinguishable to every downstream consumer.
  const rangeSpans = [];

  // Every algebraic (Type 2) subscript in a formula is resolved against the
  // same single variable, looked up once here — before the real parse below
  // — so readCount() can just evaluate each one directly instead of
  // threading bound-lookup state through the recursive descent.
  let resolvedVar = null;
  {
    const algebraicSubs = findAlgebraicSubscripts(str);
    if (algebraicSubs.length > 0) {
      const variables = new Set();
      for (const { raw, index } of algebraicSubs) {
        const terms = parseLinearExpr(raw);
        if (!terms) {
          throw new Error(
            `Malformed algebraic subscript '_${raw}_' at position ${index} — doesn't match a recognizable expression like '40-2x' or 'x/2'. Not supported.`
          );
        }
        for (const t of terms) if (t.variable) variables.add(t.variable);
      }
      if (variables.size > 1) {
        throw new Error(
          `Formula depends on multiple variables (${[...variables].sort().join(", ")}) — not supported yet.`
        );
      }
      const [varName] = variables;
      const bounds = findVariableBounds(str, varName);
      if (bounds.kind === "not_found") {
        throw new Error(
          `Formula depends on '${varName}', but no bounds for '${varName}' were found elsewhere in it (e.g. '(${varName} = 0.2-0.5)'). Not supported.`
        );
      }
      if (bounds.kind === "malformed") {
        throw new Error(
          `Found what looks like a bound on '${varName}' in the formula, but couldn't parse it into a clean range or value. Not supported.`
        );
      }
      resolvedVar = bounds;
    }
  }

  function readCount() {
    if (str[i] !== "_") return 1;
    const end = str.indexOf("_", i + 1);
    if (end === -1) throw new Error(`Unterminated '_' count at position ${i}`);
    const raw = str.slice(i + 1, end);
    const start = i + 1;

    if (isCleanRange(raw)) {
      const [lowStr, highStr] = raw.split("-");
      const low = parseFloat(lowStr);
      const high = parseFloat(highStr);
      rangeSpans.push({ start, end, low, high });
      i = end + 1;
      return { low, high };
    }

    if (/[a-z]/.test(raw)) {
      const terms = parseLinearExpr(raw);
      if (!terms) {
        throw new Error(
          `Malformed algebraic subscript '_${raw}_' at position ${i} — doesn't match a recognizable expression like '40-2x' or 'x/2'. Not supported.`
        );
      }
      i = end + 1;
      // A point-value bound (e.g. 'x ≈ 0.4') has no real low/high spread —
      // evaluating the expression at that same value for both ends still
      // reuses the exact Type 1 { low, high } span/substitution machinery
      // (rather than a second, formula-string-patching path of its own),
      // at the cost of the UI showing two identical columns instead of one.
      const low = evalLinearExpr(terms, resolvedVar.kind === "point" ? resolvedVar.value : resolvedVar.low);
      const high = evalLinearExpr(terms, resolvedVar.kind === "point" ? resolvedVar.value : resolvedVar.high);
      rangeSpans.push({ start, end, low, high });
      return { low, high };
    }

    if (raw.includes("-")) {
      throw new Error(
        `Range subscript '_${raw}_' at position ${i} is not supported yet.`
      );
    }
    // A plain fraction like '1/3' or '7/3' (no variable, no dash) — parseNum
    // resolves it to its decimal value; without this, parseFloat("1/3")
    // would silently read only the "1" and drop the "/3" entirely.
    const val = parseNum(raw);
    i = end + 1;
    return isNaN(val) ? 1 : val;
  }

  function readValence() {
    if (str[i] !== "^") return null;
    const start = i;
    const end = str.indexOf("^", i + 1);
    if (end === -1) throw new Error(`Unterminated '^' valence at position ${i}`);
    const raw = str.slice(i + 1, end);
    i = end + 1;
    const m = raw.match(/^(\d+)\s*([+-])$/);
    if (!m) {
      throw new Error(
        `Valence '^${raw}^' at position ${start} is missing its required trailing + or - sign (e.g. '^2+^' or '^3-^').`
      );
    }
    const num = parseInt(m[1], 10);
    return m[2] === "-" ? -num : num;
  }

  const BRACKET_PAIRS = { "(": ")", "[": "]", "{": "}" };
  const CLOSERS = new Set(Object.values(BRACKET_PAIRS));

  // stopAtDot: reading what a leading number multiplies, which ends at the
  // next hydrate dot ('3Zn(OH)_2_·ZnSO_4_·5H_2_O': the 3 is only Zn(OH)2's).
  function parseTerms(stopAtDot = false) {
    const atoms = [];
    while (i < n) {
      const c = str[i];
      if (CLOSERS.has(c)) break;

      if (BRACKET_PAIRS[c]) {
        const opener = c;
        const closer = BRACKET_PAIRS[c];
        const openPos = i;
        i++; // consume opening bracket
        const sub = parseTerms();
        if (str[i] === undefined) {
          throw new Error(`Expected '${closer}' to close '${opener}' opened at position ${openPos}, but reached end of formula`);
        }
        if (str[i] !== closer) {
          throw new Error(
            `Mismatched bracket: '${opener}' opened at position ${openPos} was closed with '${str[i]}' at position ${i} — expected '${closer}'`
          );
        }
        i++; // consume closing bracket
        const groupValence = readValence();
        const count = readCount();
        if (groupValence !== null) {
          const natural = naturalGroupValences(sub, groupValence);
          const totalInner = sub.reduce((s, a) => s + repCount(a.count), 0);
          const perUnitValence = totalInner ? groupValence / totalInner : 0;
          // A charge spread evenly over different elements isn't a real
          // valence for any of them (see boundedCandidates).
          const evenSplit = !natural && new Set(sub.map((a) => a.symbol)).size > 1;
          for (const a of sub) {
            const explicitValence = natural ? natural.get(a.symbol) : perUnitValence;
            atoms.push({ ...a, explicitValence, evenSplit: evenSplit || a.evenSplit, count: mulCount(a.count, count) });
          }
        } else {
          for (const a of sub) atoms.push({ ...a, count: mulCount(a.count, count) });
        }
        continue;
      }

      if (c === "\u00b7" || c === "." ) {
        if (stopAtDot) break;
        // hydrate dot separator, e.g. ·3H2O — just move on
        i++;
        continue;
      }

      if (c === ",") {
        const isReeComma = str.slice(i + 1, i + 4) === "REE" && !/[a-z]/.test(str[i + 4] || "");
        if (isReeComma) {
          const leftAtom = atoms[atoms.length - 1];
          if (!leftAtom) {
            throw new Error(`',REE' at position ${i} has no element to its left to stand in for it.`);
          }
          if (!REE_ELEMENTS.has(leftAtom.symbol)) {
            throw new Error(
              `'${leftAtom.symbol},REE' at position ${i} — '${leftAtom.symbol}' isn't a recognized REE element, so it can't be combined with REE this way.`
            );
          }
          i += 4; // skip ',REE' — the element already pushed stands in for the site
          // A subscript right after 'REE' (e.g. 'La,REE_2_') describes the
          // combined La+REE site, not a separate REE atom — fold it into
          // the left element's count the same way a bracket's count folds
          // into the atoms it closes over.
          const reeCount = readCount();
          leftAtom.count = mulCount(leftAtom.count, reeCount);
          continue;
        }
        throw new Error(
          "Our automated routine does not know how to interpret this formula because of the commas."
        );
      }

      if (str.slice(i, i + 3).toLowerCase() === "box") {
        i += 3;
        const explicitValence = readValence();
        const count = readCount();
        atoms.push({ symbol: "Bx", count, explicitValence });
        continue;
      }

      // 'REE' standing alone (not the ',REE' site-sharing form handled
      // above) is a generic-rare-earth placeholder in its own right, e.g.
      // 'Na_0.5_REE_0.25_Ca_0.25_' — every letter is uppercase, so the
      // ordinary [A-Z][a-z]* symbol scan below would only ever grab the
      // leading 'R'. Recognized here the same way 'box' is, before that
      // generic scan gets a chance to misread it.
      if (str.slice(i, i + 3) === "REE" && !/[a-z]/.test(str[i + 3] || "")) {
        i += 3;
        const explicitValence = readValence();
        const count = readCount();
        atoms.push({ symbol: "REE", count, explicitValence });
        continue;
      }

      if (/[A-Z]/.test(c)) {
        let j = i + 1;
        while (j < n && /[a-z]/.test(str[j])) j++;
        const symbol = str.slice(i, j);
        i = j;
        const explicitValence = readValence();
        const count = readCount();
        atoms.push({ symbol, count, explicitValence });
        continue;
      }

      // digits that show up outside underscores (e.g. a leading hydrate
      // multiplier like "3H2O" or "2.5-3.0H2O") get folded into the next
      // element's count. Matched as a full number-or-range token up front
      // so a decimal point here isn't mistaken for the hydrate dot below,
      // and a dash here is treated as the same Type 1 range as '_a-b_'.
      if (/[0-9]/.test(c)) {
        const m = str.slice(i).match(/^(\d+(?:\.\d+)?)(-(\d+(?:\.\d+)?))?/);
        let mult;
        if (m[2]) {
          const low = parseFloat(m[1]);
          const high = parseFloat(m[3]);
          rangeSpans.push({ start: i, end: i + m[0].length, low, high });
          mult = { low, high };
        } else {
          mult = parseFloat(m[1]);
        }
        i += m[0].length;
        // multiply everything up to the next hydrate dot
        const sub = parseTerms(true);
        for (const a of sub) atoms.push({ ...a, count: mulCount(a.count, mult) });
        continue;
      }

      // unknown / whitespace character — skip it
      i++;
    }
    return atoms;
  }

  const atoms = parseTerms();
  // parseTerms stops at any closer, so one left over here was never opened —
  // without this a stray ']' or '}' would quietly cut the formula short.
  if (i < n && CLOSERS.has(str[i])) {
    throw new Error(`Unmatched '${str[i]}' at position ${i}`);
  }
  return { atoms, rangeSpans };
}

// Rebuilds a concrete formula string for one end-member by replacing each
// Type 1 range span with just its low (or high) number, e.g. "Mg_4.5-2.5_"
// becomes "Mg_4.5_" for column 1 and "Mg_2.5_" for column 2. Spans are in
// left-to-right order since parseFormula only ever scans forward.
function substituteRanges(str, rangeSpans, which) {
  let out = "";
  let last = 0;
  for (const span of rangeSpans) {
    out += str.slice(last, span.start);
    out += String(span[which]);
    last = span.end;
  }
  out += str.slice(last);
  return out;
}

// A complex ion's stated charge (e.g. the 1+ of '(H_3_O)^1+^') as the
// ordinary valences of its own atoms, when they add up to it: H3O+ is
// H +1 and O -2 (3 - 2 = +1), NH4+ is N -3 and H +1. Each atom keeps a valence
// written on it; otherwise every valence its element can take is tried, one
// per symbol, most common first. Returns symbol -> valence, or null when no
// combination adds up exactly, or more than one element has a choice of
// valence (e.g. '(AsS)^2-^') — and the caller falls back
// to spreading the charge evenly. Without this an evenly spread +1 gave H3O's
// O a valence of +0.25, so it was counted as a cation.
function naturalGroupValences(sub, groupValence) {
  const groups = [];
  const bySymbol = new Map();
  for (const a of sub) {
    let g = bySymbol.get(a.symbol);
    if (!g) {
      const given = a.explicitValence !== null && a.explicitValence !== undefined ? [a.explicitValence] : null;
      const candidates = given || ELEMENTS[a.symbol]?.valences;
      if (!candidates || !candidates.length) return null;
      g = { symbol: a.symbol, count: 0, candidates };
      bySymbol.set(a.symbol, g);
      groups.push(g);
    } else if (a.explicitValence !== null && a.explicitValence !== undefined) {
      if (!g.candidates.includes(a.explicitValence)) return null;
      g.candidates = [a.explicitValence];
    }
    g.count += repCount(a.count);
  }
  // Only one element may be left to solve for. With two (e.g. As and S in
  // '(AsS)^2-^', really As-1 S-1) a sum can be hit by a chemically wrong
  // pair like As-3 S+1, so those keep the even split.
  if (groups.filter((g) => g.candidates.length > 1).length > 1) return null;
  const choice = new Array(groups.length);
  const found = (function search(idx, charge) {
    if (idx === groups.length) return Math.abs(charge - groupValence) < 1e-6;
    for (const v of groups[idx].candidates) {
      choice[idx] = v;
      if (search(idx + 1, charge + v * groups[idx].count)) return true;
    }
    return false;
  })(0, 0);
  return found ? new Map(groups.map((g, i) => [g.symbol, choice[i]])) : null;
}

function resolveAtom(atom) {
  const data = ELEMENTS[atom.symbol];
  if (!data) {
    return {
      ...atom,
      weight: null,
      valence: atom.explicitValence,
      known: false,
    };
  }
  if (atom.explicitValence !== null && atom.explicitValence !== undefined) {
    return { ...atom, weight: data.weight, valence: atom.explicitValence, known: true };
  }
  // An element with more than one listed valence and no explicit marker
  // (e.g. bare "SO4" — sulfur is sulfide -2 or sulfate +6, and RRUFF's own
  // source formulas mark Fe/Al/As/U explicitly but never S) can't be pinned
  // to valences[0] as a fixed default without guessing wrong for a large
  // share of real minerals. Left unresolved here (via ambiguousValences)
  // for resolveAmbiguousValences to settle once the whole formula/fragment
  // is known — same net-charge reasoning tryChargeBalanceSplit already uses
  // for a comma-shared site.
  if (data.valences.length > 1) {
    return { ...atom, weight: data.weight, valence: undefined, ambiguousValences: data.valences, known: true };
  }
  return { ...atom, weight: data.weight, valence: data.valences[0], known: true };
}

// Picks a valence for every atom left ambiguous by resolveAtom — one choice
// per element symbol (all of that symbol's unspecified sites share it,
// matching how a single bare "SO4" is one physical assumption, not several)
// — by trying every combination of candidate valences across every
// ambiguous element at once and keeping whichever combination brings the
// atoms' total net charge closest to zero. A formula with no ambiguous
// atoms (the overwhelmingly common case: single-valence elements, or an
// explicit '^n+^' on everything that needs one) is returned unchanged.
// Ties keep the element's first-listed (most common) valence, so this never
// changes behavior for a formula that was already balanced under the old
// fixed-default rule.
//
// valenceBounds (optional, see valenceBoundsOf) narrows an element's
// candidates to the [min, max] valence range the mineral's own ideal formula
// gives it — e.g. an empirical citation formula with a bare "Fe" for
// Aerinite, whose ideal formula only has Fe^2+^/Fe^3+^, shouldn't be
// "balanced" by reaching for Fe^4+^. An element the ideal formula doesn't
// mention, or whose bounds rule out every candidate, keeps its full list.
//
// A valence written in the formula itself (an explicit '^n+^', e.g. from an
// AMC file's atom labels) is never changed, and it also limits the element's
// bare atoms to the valence(s) given — so an AMC formula with some Mn sites
// labelled Mn2+ and the rest unlabelled stays all Mn2+, rather than the
// unlabelled part being turned into Mn3+ to balance the charge. This takes
// precedence over valenceBounds.
function resolveAmbiguousValences(atoms, valenceBounds) {
  const givenBySymbol = new Map();
  for (const a of atoms) {
    if (a.explicitValence === null || a.explicitValence === undefined) continue;
    if (!givenBySymbol.has(a.symbol)) givenBySymbol.set(a.symbol, []);
    if (!givenBySymbol.get(a.symbol).includes(a.explicitValence)) givenBySymbol.get(a.symbol).push(a.explicitValence);
  }
  const groups = [];
  const groupBySymbol = new Map();
  let fixedCharge = 0;
  for (const a of atoms) {
    const ambiguous = a.ambiguousValences || learnedOnlyValences(a, valenceBounds);
    if (!ambiguous) {
      fixedCharge += (a.valence || 0) * a.count;
      continue;
    }
    let g = groupBySymbol.get(a.symbol);
    if (!g) {
      const candidates =
        givenBySymbol.get(a.symbol) || boundedCandidates(a.symbol, ambiguous, valenceBounds);
      g = { symbol: a.symbol, count: 0, candidates };
      groupBySymbol.set(a.symbol, g);
      groups.push(g);
    }
    g.count += a.count;
  }
  if (groups.length === 0) return atoms;

  let best = null;
  const combo = new Array(groups.length);
  (function search(idx, chargeSoFar) {
    if (idx === groups.length) {
      const diff = Math.abs(chargeSoFar);
      if (!best || diff < best.diff - 1e-9) best = { diff, choice: combo.slice() };
      return;
    }
    for (const v of groups[idx].candidates) {
      combo[idx] = v;
      search(idx + 1, chargeSoFar + v * groups[idx].count);
    }
  })(0, fixedCharge);

  const chosenBySymbol = new Map(groups.map((g, i) => [g.symbol, best.choice[i]]));
  return atoms.map((a) =>
    chosenBySymbol.has(a.symbol) && (a.explicitValence === null || a.explicitValence === undefined)
      ? { ...a, valence: chosenBySymbol.get(a.symbol), ambiguousValences: undefined }
      : a
  );
}

// A bare atom of an element with a single listed valence is still open to
// the ideal formula's group valence when the ideal never gives it that one:
// whewellite's ideal Ca(C_2_)^6+^O_4_(H_2_O) has C+3, so a citation's plain
// CaC_2_O_4_·H_2_O is offered C+3 as well as C+4 (see boundedCandidates).
// Returns the element's own list, or null when there's nothing to choose.
function learnedOnlyValences(atom, valenceBounds) {
  if (!valenceBounds || atom.explicitValence !== null && atom.explicitValence !== undefined) return null;
  const own = ELEMENTS[atom.symbol]?.valences;
  if (!own || own.length !== 1) return null;
  const bounds = valenceBounds[atom.symbol];
  if (!bounds || own[0] >= bounds.min && own[0] <= bounds.max) return null;
  return own;
}

//
// A bonded group in the ideal formula gives its atoms a valence that isn't
// on the element's own list: pyrite Fe^2+^(S_2_)^2-^ has S-1, arsenopyrite
// Fe^3+^(AsS)^3-^ has As-1.5 and S-1.5. Those are learned from the ideal and
// offered too, so a citation's plain FeS_2_ or FeAsS balances the same way
// instead of falling back to S-2 / As-3 S+1. An element the ideal doesn't
// have at all, but that can be an anion (As standing in for S in a pyrite),
// is offered the ideal's group valences as well, after its own, so it can
// sit on the group's site. They go last, so a tie keeps the element's usual
// valence. A bonded cation group works the same way: whewellite's
// (C_2_)^6+^ gives C+3, where the element table only has C+4.
function boundedCandidates(symbol, candidates, valenceBounds) {
  if (!valenceBounds) return candidates;
  const bounds = valenceBounds[symbol];
  if (!bounds) {
    const groupValues = valenceBounds[GROUP_VALENCES] || [];
    if (!groupValues.length || !candidates.some((v) => v < 0)) return candidates;
    return [...candidates, ...groupValues.filter((v) => !candidates.includes(v))];
  }
  const inRange = candidates.filter((v) => v >= bounds.min && v <= bounds.max);
  // A group valence is learned only with a sign the element can take
  // (S-1 in (S_2_)^2-^, C+3 in (C_2_)^6+^): a charge spread evenly over a
  // whole group (Mn-0.2 in Bahariyaite's (MnO_4_)^1-^) isn't a real valence.
  // A positive one also has to come from a group that isn't such an even
  // split over different elements (N, C and H at +1/17 each in
  // tsaregorodtsevite's (N(CH_3_)_4_)^1+^).
  const learned = (bounds.values || []).filter(
    (v) =>
      !candidates.includes(v) &&
      candidates.some((c) => Math.sign(c) === Math.sign(v)) &&
      (v < 0 || !(bounds.evenSplit || []).includes(v))
  );
  // With none of its own valences in range, the learned one goes first (a tie
  // follows the ideal) but its own stay available, so a formula that only
  // balances the usual way still can.
  if (!inRange.length) return [...learned, ...candidates];
  return [...inRange, ...learned];
}

// Key in a valenceBounds object for the ideal formula's group valences (the
// negative ones that aren't on their element's own list), as a sorted list.
const GROUP_VALENCES = "__groupValences";

// A citation's oxyanion groups, written (XO_n_) with no valence on X, pin X
// to the cation valence it has there: the highest one on its list that's at
// most 2n-1 (a group's charge is at least 1-), so AsO4 As5+, SO4 S6+, SO3
// S4+, SeO3 Se4+, NO3 N5+, IO3 I5+. Without it, the closest-to-zero search
// was free to balance the formula by making them anions (Benauite's AsO4 and
// SO4 came out As3- and S2-). Only for an element that can be an anion
// (otherwise there's nothing to go wrong) and that the ideal formula doesn't
// already give a valence. Only applies with valenceBounds, i.e. to the
// citation formulas checked against an ideal one.
function withOxyanionCenters(formulaStr, valenceBounds) {
  if (!valenceBounds) return valenceBounds;
  let out = valenceBounds;
  for (const [, symbol, n] of formulaStr.matchAll(/\(([A-Z][a-z]?)O_(\d+)_\)/g)) {
    if (valenceBounds[symbol]) continue;
    const own = ELEMENTS[symbol]?.valences;
    if (!own || !own.some((v) => v < 0)) continue;
    const fit = own.filter((v) => v > 0 && v <= 2 * Number(n) - 1);
    if (!fit.length) continue;
    const v = Math.max(...fit);
    if (out === valenceBounds) out = { ...valenceBounds };
    const b = out[symbol];
    // Two groups of the same element (SO4 and SO3) keep both valences.
    if (b) out[symbol] = { min: Math.min(b.min, v), max: Math.max(b.max, v), values: [...new Set([...b.values, v])] };
    else out[symbol] = { min: v, max: v, values: [v] };
  }
  return out;
}

// Collects the valence range each element takes in an analyze() result
// (both end-member columns, for a range formula) as { [symbol]: { min, max } }
// — meant to be taken from a mineral's ideal formula and handed to
// analyze()'s valenceBounds option for its empirical citation formulas.
// Each entry also lists the exact valences seen (`values`), those that came
// from a group charge spread evenly over different elements (`evenSplit`),
// and the
// GROUP_VALENCES key collects the ideal's group valences — see
// boundedCandidates.
export function valenceBoundsOf(results) {
  const bounds = {};
  const groupValues = new Set();
  for (const result of results) {
    const atomLists = result.isRange ? result.columns.map((c) => c.atoms) : [result.atoms];
    for (const atoms of atomLists) {
      for (const a of atoms) {
        if (typeof a.valence !== "number") continue;
        const b = bounds[a.symbol];
        if (!b) bounds[a.symbol] = { min: a.valence, max: a.valence, values: [a.valence] };
        else {
          b.min = Math.min(b.min, a.valence);
          b.max = Math.max(b.max, a.valence);
          if (!b.values.includes(a.valence)) b.values.push(a.valence);
        }
        if (a.evenSplit) {
          const b2 = bounds[a.symbol];
          if (!b2.evenSplit) b2.evenSplit = [];
          if (!b2.evenSplit.includes(a.valence)) b2.evenSplit.push(a.valence);
        }
        const own = ELEMENTS[a.symbol]?.valences;
        if (a.valence < 0 && own && own.some((v) => v < 0) && !own.includes(a.valence)) groupValues.add(a.valence);
      }
    }
  }
  if (groupValues.size) bounds[GROUP_VALENCES] = [...groupValues].sort((x, y) => y - x);
  return bounds;
}

// Combines atoms that share both symbol and valence into a single entry
// with summed count, so e.g. two separately-parsed O^-2^ sites become one row.
function mergeAtoms(atoms) {
  const merged = [];
  const indexBySignature = new Map();
  for (const a of atoms) {
    const key = `${a.symbol} ${a.valence}`;
    const idx = indexBySignature.get(key);
    if (idx === undefined) {
      indexBySignature.set(key, merged.length);
      merged.push({ ...a });
    } else {
      merged[idx].count = addCount(merged[idx].count, a.count);
    }
  }
  return merged;
}

// True only when every recognized element present can *never* carry a
// negative valence per ELEMENTS' table — e.g. native metals like Cu or Au.
// Those aren't ionic compounds, so reporting a "net charge" or a per-atom
// valence for them is meaningless — this flag tells the views to hide both
// and show only atomic weight percents. A formula containing even one
// unrecognized element is treated conservatively (not metallic), since
// there's no data to rule out a negative valence for it.
function isMetallicFormula(atoms) {
  return atoms.every((a) => {
    const data = ELEMENTS[a.symbol];
    if (!data) return false;
    return !data.valences.some((v) => v < 0);
  });
}

// A net charge this close to zero counts as balanced here (same as
// BALANCE_TOLERANCE in formulaMetrics.js).
const REBALANCE_TOLERANCE = 0.01;

const netChargeOf = (atoms) => atoms.reduce((s, a) => s + (a.valence || 0) * a.count, 0);

// resolveAmbiguousValences for a whole formula. When the ideal formula's
// valences can't balance it, one element at a time may take its other valences
// of the same sign: bornite's ideal Cu_5_FeS_4_ has Fe3+, but Cu_4_Fe_2_S_4_
// balances with Fe2+. Only used if the formula then does balance; otherwise
// the ideal's valences stay. Never two elements at once, since a formula with
// many elements could then balance by coincidence.
function resolveBalancedValences(rawAtoms, valenceBounds) {
  const byIdeal = resolveAmbiguousValences(rawAtoms, valenceBounds);
  if (!valenceBounds || Math.abs(netChargeOf(byIdeal)) <= REBALANCE_TOLERANCE) return byIdeal;

  let best = null;
  for (const { symbol, ambiguousValences } of rawAtoms) {
    const b = valenceBounds[symbol];
    if (!b || !ambiguousValences) continue;
    const sameSign = ambiguousValences.filter((v) => (v > 0 && b.max > 0) || (v < 0 && b.min < 0));
    const widened = { ...b, min: Math.min(b.min, ...sameSign), max: Math.max(b.max, ...sameSign) };
    const atoms = resolveAmbiguousValences(rawAtoms, { ...valenceBounds, [symbol]: widened });
    const diff = Math.abs(netChargeOf(atoms));
    if (diff <= REBALANCE_TOLERANCE && (!best || diff < best.diff - 1e-9)) best = { diff, atoms };
  }
  return best ? best.atoms : byIdeal;
}

function computeMassAndPct(rawAtoms, valenceBounds) {
  // Merged again once resolved, so a bare atom that took the same valence as
  // an explicit one (e.g. bare Mn next to Mn^2+^) shares its row.
  const atoms = mergeAtoms(resolveBalancedValences(rawAtoms, valenceBounds));
  const totalMass = atoms.reduce((s, a) => s + (a.weight || 0) * a.count, 0);
  const netCharge = netChargeOf(atoms);
  const withPct = atoms.map((a) => ({
    ...a,
    totalMass: (a.weight || 0) * a.count,
    percent: totalMass ? ((a.weight || 0) * a.count * 100) / totalMass : 0,
  }));
  return { atoms: withPct, totalMass, netCharge, isMetallic: isMetallicFormula(atoms) };
}

// Finds every plain (non-REE) comma in the formula, together with its
// innermost enclosing bracket group — a '(...)'/'[...]'/'{...}' span, or the
// whole formula string if the comma isn't inside any bracket at all (the
// same "smallest enclosing group" search findVariableBounds's sibling used
// to use for its old two-way split). Commas are bucketed by that group's
// [start, end) span so a caller can tell whether every comma in the formula
// belongs to the very same group — e.g. all three commas in '(Fe,Mg,Ca)' —
// or whether they're spread across more than one, e.g. '(Fe,Mg)(Ca,Na)' or a
// bare comma sitting outside a bracketed group, which is what
// expandCommaGroup below refuses to guess at.
function commaGroups(str) {
  const OPENERS = new Set(["(", "[", "{"]);
  const CLOSERS = new Set([")", "]", "}"]);
  const groups = [];
  for (let i = 0; i < str.length; i++) {
    if (str[i] !== ",") continue;
    const isReeComma = str.slice(i + 1, i + 4) === "REE" && !/[a-z]/.test(str[i + 4] || "");
    if (isReeComma) continue; // handled separately, inline, by parseFormula

    const stack = [];
    for (let j = 0; j < i; j++) {
      if (OPENERS.has(str[j])) stack.push(j);
      else if (CLOSERS.has(str[j])) stack.pop();
    }
    const start = stack.length ? stack[stack.length - 1] + 1 : 0;

    let end = str.length;
    if (stack.length) {
      let depth = 1;
      for (let j = i + 1; j < str.length; j++) {
        if (OPENERS.has(str[j])) depth++;
        else if (CLOSERS.has(str[j])) {
          depth--;
          if (depth === 0) {
            end = j;
            break;
          }
        }
      }
    }

    let group = groups.find((g) => g.start === start && g.end === end);
    if (!group) {
      group = { start, end, commaIdxs: [] };
      groups.push(group);
    }
    group.commaIdxs.push(i);
  }
  return groups;
}

// Matches one comma-separated token in a site-sharing group: a bare element
// symbol, optionally with its own explicit '^n+^' valence — e.g. 'Fe' or
// 'Fe^2+^'. Anything with more than one atom (like the 'OH' in '(O,OH)') has
// no single valence to compare against its neighbors, so it isn't matched
// here and expandCommaGroup reports it as unsupported instead of guessing.
const COMMA_TOKEN_RE = /^([A-Z][a-z]*)(?:\^(\d+)([+-])\^)?$/;

// A dash literally between two underscores in the batch search box, '_-_',
// is a dedicated token for "a numeric range subscript" — i.e. any '_..._'
// that has a '-' in it, like '_4.5-2.5_' or the '_0-0.5_' a comma
// site-sharing group expands to. '!_-_' excludes every formula with a range
// subscript; the bare '_-_' (no '!') keeps only rows that have one.
const RANGE_DASH_RE = /_[^_]*-[^_]*_/;

// Rewrites the one allowed comma-separated site-sharing group in a formula
// (see commaGroups above) into the equivalent '_low-high_' range subscripts
// the parser already understands for plain numeric ranges, so the rest of
// the pipeline — column splitting, formula-mass columns, the "(1)"/"(2)"
// UI — treats it exactly like any other Type 1 range instead of needing a
// parallel code path of its own. The leftmost element gets '_1-0.5_' (fully
// occupying the site in column 1, down to half in column 2); every other
// element splits the remaining half evenly across column 2, e.g. two other
// elements each get '_0-0.25_'. Returns the formula unchanged if it has no
// plain commas at all.
// Rounds away float noise (e.g. 7.600000000000001) and drops a trailing
// ".0" so the rewritten formula string reads the way a person would type it.
function formatSplitNum(n) {
  const rounded = Math.round(n * 1e9) / 1e9;
  return String(rounded);
}

// Sums valence*count over a plain (comma-free) formula fragment — used to
// find the net charge contributed by "everything outside the comma group",
// which is what pins down a heterovalent split (see tryChargeBalanceSplit).
// Range counts (Type 1/2) are collapsed to their representative value since
// exact low/high fidelity doesn't matter for this charge estimate.
function netChargeOfFragment(str, valenceBounds) {
  const { atoms } = parseFormula(str);
  const resolved = resolveAmbiguousValences(
    atoms
      .map(resolveAtom)
      .filter((a) => a.symbol !== "Bx")
      .map((a) => ({ ...a, count: repCount(a.count) })),
    valenceBounds
  );
  return resolved.reduce((s, a) => s + (a.valence || 0) * a.count, 0);
}

// The same sum with every element at its usual (first-listed) valence
// instead of whichever brings the fragment closest to 0, or null if the
// fragment doesn't parse.
function usualChargeOfFragment(str) {
  try {
    return parseFormula(str)
      .atoms.map(resolveAtom)
      .filter((a) => a.symbol !== "Bx")
      .reduce((s, a) => s + (a.valence ?? a.ambiguousValences?.[0] ?? 0) * repCount(a.count), 0);
  } catch {
    return null;
  }
}

// The split of a shared site that follows the IMA's listing order: occupants
// are listed most to least abundant, so counts can't go up along the list
// (for '(Ti,Zr,Nb)_5_', Ti >= Zr >= Nb). Among the splits that fill N places
// with a total charge of `charge`, picks the one that gives as much as
// possible to the first occupant, then the second, and so on — e.g. Ti_5_
// when that alone balances. valences are the occupants' charges in listed
// order. Returns the counts, or null when no ordered split balances.
//
// Written as differences d_j = c_j - c_(j+1) >= 0, the counts are
// c_i = sum of d_j for j >= i, which leaves two equations (sum of
// (j+1)*d_j = N, sum of d_j*V_j = charge, V_j = sum of the first j+1
// valences) over non-negative d. The best split is a corner of that region,
// where at most two d's aren't 0, so every single d and pair of d's is tried.
function orderedSiteSplit(valences, N, charge) {
  const k = valences.length;
  const V = valences.map((_, j) => valences.slice(0, j + 1).reduce((s, v) => s + v, 0));
  const EPS = 1e-9;
  const candidates = [];
  const countsOf = (d) => valences.map((_, i) => d.slice(i).reduce((s, x) => s + x, 0));
  for (let j = 0; j < k; j++) {
    const dj = N / (j + 1);
    if (Math.abs(V[j] * dj - charge) < 1e-6) {
      const d = new Array(k).fill(0);
      d[j] = dj;
      candidates.push(countsOf(d));
    }
    for (let m = j + 1; m < k; m++) {
      // (j+1)*a + (m+1)*b = N and V[j]*a + V[m]*b = charge
      const det = (j + 1) * V[m] - (m + 1) * V[j];
      if (Math.abs(det) < EPS) continue;
      const a = (N * V[m] - (m + 1) * charge) / det;
      const b = ((j + 1) * charge - V[j] * N) / det;
      if (a < -EPS || b < -EPS) continue;
      const d = new Array(k).fill(0);
      d[j] = Math.max(a, 0);
      d[m] = Math.max(b, 0);
      candidates.push(countsOf(d));
    }
  }
  if (candidates.length === 0) return null;
  // Most to the first occupant, then the next.
  candidates.sort((x, y) => {
    for (let i = 0; i < k; i++) if (Math.abs(x[i] - y[i]) > 1e-9) return y[i] - x[i];
    return 0;
  });
  return candidates[0];
}

// A site-sharing group (e.g. '(Si,Al)_8_') with a stated total site count
// has exactly one split that brings the whole formula's net charge to zero
// as soon as its occupants fall into two *different*, unambiguous valences
// — unlike a same-valence group (e.g. '(Fe,Mg)'), where any split leaves
// the charge unchanged and the generic 50% guess below is the best that can
// be done. Occupants are grouped into valence "classes" first — e.g. in
// '(Ca,Th^4+^,Ce^4+^)', Ca is its own 2+ class while Th and Ce share a 4+
// class — and the charge-balance equation is solved for each CLASS's total
// occupancy, not per occupant. With exactly two classes that pins down a
// unique split (e.g. Brockite's Ca_.5_Th^4+^_.25_Ce^4+^_.25_, from a 2+
// class of one and a 4+ class of two). A class with more than one member
// still isn't fully determined on its own — any blend of Th and Ce that
// sums to their class's share balances the same equation — so this divides
// a class's total evenly across its members rather than picking a favorite;
// every listed occupant stays in the result. Three or more distinct
// valences leaves even the per-class equation underdetermined, and this
// returns null rather than guess further.
// Returns { formulaStr, isModifiedIdeal } on success, or null if no
// physically-valid split is determinable — in which case the caller falls
// back to the generic range split.
function tryChargeBalanceSplit(formulaStr, group, parsedTokens, valenceBounds, { ordered = false } = {}) {
  const { start, end } = group;

  // The group must actually be bracketed (not a bare comma spanning the
  // whole formula). A count right after the closing bracket (e.g. the
  // '_8_' in '(Si,Al)_8_') pins the site's total occupancy; with none, the
  // site defaults to 1, same as any bracketed group or bare atom with no
  // subscript of its own.
  const openIdx = start - 1;
  if (openIdx < 0 || !"([{".includes(formulaStr[openIdx])) return null;
  const afterCloser = end + 1;
  const countMatch = formulaStr.slice(afterCloser).match(/^_(\d+(?:\.\d+)?)_/);
  const N = countMatch ? parseFloat(countMatch[1]) : 1;
  const afterGroup = countMatch ? afterCloser + countMatch[0].length : afterCloser;

  const rest = formulaStr.slice(0, openIdx) + formulaStr.slice(afterGroup);
  let restCharge;
  try {
    restCharge = netChargeOfFragment(rest, valenceBounds);
  } catch {
    return null; // rest of the formula isn't parseable on its own; bail out
  }

  // Every occupant needs a single, pinned-down valence (an explicit
  // '^n+^', or an element with just one possible valence to begin with) to
  // be placed in a class — one that could still be more than one thing
  // (e.g. bare 'Fe') can't be assigned a share with any confidence, so the
  // whole split is left undetermined rather than guessed at.
  if (parsedTokens.some((t) => !t.valenceSet || t.valenceSet.length !== 1)) return null;

  if (ordered) {
    // On its own, the rest of the formula takes whatever valences bring it
    // closest to 0, which can be wrong without the site (Taramellite's bare
    // Cl comes out +7, not -1), so its usual valences are tried too. The
    // split is kept only if the whole formula then balances.
    for (const charge of new Set([restCharge, usualChargeOfFragment(rest)])) {
      if (charge === null) continue;
      const counts = orderedSiteSplit(parsedTokens.map((t) => t.valenceSet[0]), N, -charge);
      if (!counts) continue;
      // An occupant left at 0 is dropped ('(Ti,Zr,Nb)_5_' -> 'Ti_5_').
      const replacement = parsedTokens
        .map((t, k) => (counts[k] > 1e-9 ? `${t.raw}_${formatSplitNum(counts[k])}_` : ""))
        .join("");
      const split = formulaStr.slice(0, openIdx) + replacement + formulaStr.slice(afterGroup);
      try {
        if (Math.abs(netChargeOfFragment(split, valenceBounds)) < 1e-6) return { formulaStr: split, isModifiedIdeal: true };
      } catch {
        // try the next charge
      }
    }
    return null;
  }

  // Group occupants by their pinned valence, in the order each valence
  // first appears in the list.
  const classes = [];
  for (const t of parsedTokens) {
    const v = t.valenceSet[0];
    let cls = classes.find((c) => c.valence === v);
    if (!cls) {
      cls = { valence: v, tokens: [] };
      classes.push(cls);
    }
    cls.tokens.push(t);
  }
  if (classes.length !== 2) return null; // only a two-class split is solvable from charge alone

  // Solve v0*a + v1*b = -restCharge, a + b = N, for the two classes' totals.
  const [c0, c1] = classes;
  const a = (-restCharge - c1.valence * N) / (c0.valence - c1.valence);
  const b = N - a;
  const EPS = 1e-9;
  if (!Number.isFinite(a) || a < -EPS || b < -EPS) return null;

  const clampedA = Math.min(Math.max(a, 0), N);
  const clampedB = N - clampedA;
  const shareOf = (total, cls) => total / cls.tokens.length;
  const shareA = shareOf(clampedA, c0);
  const shareB = shareOf(clampedB, c1);
  const replacement = parsedTokens
    .map((t) => `${t.raw}_${formatSplitNum(c0.tokens.includes(t) ? shareA : shareB)}_`)
    .join("");

  return {
    formulaStr: formulaStr.slice(0, openIdx) + replacement + formulaStr.slice(afterGroup),
    isModifiedIdeal: parsedTokens.length > 2,
  };
}

// Parses one comma-separated occupant. A bare element symbol (optionally
// with its own explicit valence, e.g. 'Fe' or 'Pb^2+^') is the common case.
// Anything else is tried as a self-contained multi-atom fragment instead —
// e.g. 'N^3-^H_4_' for ammonium, or 'OH' for hydroxide — using the same
// grammar the rest of the formula parses with, so a comma-shared site can
// list a complex ion as one of its candidates. isComplex marks that case,
// since it changes how the token can be substituted back into the formula
// (see collapseMultipleCommaGroupsToLeftmost).
function parseCommaToken(raw) {
  const m = raw.match(COMMA_TOKEN_RE);
  if (m) {
    const symbol = m[1];
    const explicitValence = m[2] ? (m[3] === "-" ? -parseInt(m[2], 10) : parseInt(m[2], 10)) : null;
    // The set used for tryChargeBalanceSplit's charge-balance solve, which
    // needs a single definite valence per token: just the explicit one if
    // it wrote one, otherwise every valence the element is known to take
    // (which only pins one down when the element has just a single
    // possibility to begin with, e.g. Al).
    const valenceSet =
      explicitValence !== null ? [explicitValence] : ELEMENTS[symbol] ? ELEMENTS[symbol].valences : null;
    // The set used for the "is this a plausible shared site" compatibility
    // check below: always every valence the element can take, even when
    // this token wrote an explicit one. An explicit '^3+^' on Fe pins down
    // what Fe actually is *if it's the one kept*, but a group like
    // '(Fe^3+^,Mg)' is still a real shared site — Fe can be 2+, matching
    // Mg — so narrowing to just the written valence here would reject
    // pairings the element could plausibly support.
    const fullValenceSet = ELEMENTS[symbol] ? ELEMENTS[symbol].valences : null;
    return { raw, symbol, valenceSet, fullValenceSet, isComplex: false };
  }

  // Not a bare element symbol — try it as a fragment on its own. Its
  // "valence" for the compatibility check is just its own net charge as a
  // complex ion (e.g. NH4 -> -3 + 4×1 = +1) — there's no list of alternate
  // possibilities the way a bare element has, just the one value its own
  // explicit valences (or defaults) resolve to.
  let netCharge;
  try {
    netCharge = netChargeOfFragment(raw);
  } catch {
    throw new Error(
      "Our automated routine does not know how to interpret this formula because of the commas."
    );
  }
  return { raw, symbol: raw, valenceSet: [netCharge], fullValenceSet: [netCharge], isComplex: true };
}

// Splits one comma group's raw inner text (e.g. 'Fe,Mg' from '(Fe,Mg)')
// into parsed tokens — shared by both the single-group range expansion
// below and the multi-group leftmost-pick collapse.
function parseCommaTokens(inner) {
  const tokens = inner.split(",");
  if (tokens.some((t) => !t)) {
    throw new Error(
      "Our automated routine does not know how to interpret this formula because of the commas."
    );
  }
  return tokens.map((raw) => parseCommaToken(raw));
}

// True when every occupant of a comma group is a bare element symbol
// (optionally with its own explicit valence) — the only shape the
// single-group numeric-range split can work with, since splitting appends a
// fresh trailing subscript directly onto each token; a multi-atom occupant
// already has its own subscript notation baked in.
function isSimpleCommaGroup(formulaStr, group) {
  const inner = formulaStr.slice(group.start, group.end);
  return inner.split(",").every((raw) => COMMA_TOKEN_RE.test(raw));
}

// True if every token in a comma group could plausibly carry the same
// valence (their fullValenceSets overlap) — the "shared site" requirement a
// comma group needs to be resolved without an arbitrary guess. A token with
// no known valence (an unrecognized element) doesn't rule anything out on
// its own, same as everywhere else in this file.
function commaGroupHasCommonValence(parsedTokens) {
  const knownSets = parsedTokens.map((t) => t.fullValenceSet).filter(Boolean);
  if (knownSets.length < 2) return true;
  const common = knownSets.reduce((acc, s) => acc.filter((v) => s.includes(v)));
  return common.length > 0;
}

// A comma-separated site collapses to one flat "modified ideal formula"
// rather than the numeric-range split a single simple group gets — either
// because there's more than one such site in the formula (e.g.
// '(Fe,Mg)(Ca,Na)', which has no telling how the two sites' occupancies
// should pair up), or because a site lists a multi-atom occupant (e.g.
// '(N^3-^H_4_,K,Na)', which can't be split by a trailing subscript the way
// a bare element can).
//
// Each group is resolved on its own merits, independent of how any other
// group in the formula turns out: a same-valence group (every occupant
// could plausibly carry the same charge) always collapses to its leftmost
// (first-listed, i.e. dominant) occupant, since picking among same-valence
// occupants never changes the formula's net charge no matter what else is
// going on elsewhere. A heterovalent group (like '(Ca,Ce^3+^,Sr,La)') can't
// be collapsed that way — but once every other group has been resolved to
// something concrete, it's in exactly the position a lone heterovalent
// group would be, so it gets the same charge-balance split (see
// tryChargeBalanceSplit) against the now-known rest-of-formula charge. That
// only pins down a unique answer when it's the one heterovalent group left;
// two or more at once leaves the balance equation underdetermined, and the
// whole formula is rejected rather than guessed at.
function collapseMultipleCommaGroupsToLeftmost(formulaStr, groups, valenceBounds, options) {
  // Phase 0: every site at its first (dominant) occupant. Whatever comes
  // after a comma is optional, so when that alone is charge-balanced it's
  // the answer — e.g. Zirconolite's '(Ca,Y)Zr(Ti,Mg,Al)_2_O_7_' is just
  // CaZrTi_2_O_7_, even though both sites mix valences.
  const allLeftmost = collapseEveryGroupToLeftmost(formulaStr, groups);
  try {
    if (Math.abs(netChargeOfFragment(allLeftmost, valenceBounds)) < 1e-6) return allLeftmost;
  } catch {
    // not parseable on its own; carry on with the per-group handling below
  }

  // Phase 1: collapse every same-valence group straight to its leftmost
  // occupant. Right-to-left so each earlier group's start/end offsets stay
  // valid as later (rightward) groups get replaced first; a heterovalent
  // group is left untouched (and its offsets stay valid too) for phase 2.
  const sorted = [...groups].sort((a, b) => b.start - a.start);
  let result = formulaStr;
  let anyHeterovalent = false;
  for (const { start, end } of sorted) {
    const inner = result.slice(start, end);
    const parsedTokens = parseCommaTokens(inner);
    if (!commaGroupHasCommonValence(parsedTokens)) {
      anyHeterovalent = true;
      continue;
    }
    const leftmost = parsedTokens[0];
    // A bare element's own trailing subscript is read directly after the
    // symbol, so the group's wrapping bracket can be dropped along with the
    // rest of the comma list — e.g. '(Fe,Mg)_2_' collapses to 'Fe_2_'
    // rather than leaving a redundant '(Fe)_2_' behind. A multi-atom
    // occupant already carries its own subscript notation, so the bracket
    // has to stay: it's what lets a trailing count right after the group
    // (the '_9_' in '(N^3-^H_4_,...)_9_') still apply to the whole kept
    // fragment instead of being silently dropped as stray text.
    const openIdx = start - 1;
    const hasBracket = openIdx >= 0 && "([{".includes(result[openIdx]);
    const stripBracket = hasBracket && !leftmost.isComplex;
    const spanStart = stripBracket ? openIdx : start;
    const spanEnd = stripBracket ? end + 1 : end;
    result = result.slice(0, spanStart) + leftmost.raw + result.slice(spanEnd);
  }
  if (!anyHeterovalent) return rebalanceCollapsed(formulaStr, groups, result, valenceBounds, options);

  // Phase 2: re-locate whatever heterovalent group(s) are left in the now
  // partially-collapsed string (their offsets shifted as phase 1 replaced
  // text around them) and, if exactly one remains, try the same
  // charge-balance split a lone heterovalent group gets.
  const remaining = commaGroups(result);
  if (remaining.length === 1 && isSimpleCommaGroup(result, remaining[0])) {
    const parsedTokens = parseCommaTokens(result.slice(remaining[0].start, remaining[0].end));
    const balanced = tryChargeBalanceSplit(result, remaining[0], parsedTokens, valenceBounds, options);
    if (balanced !== null) return balanced.formulaStr;
  }

  // More than one mixed-valence site: fill them all at once (see
  // fillCommaSites), closest to the cited analyses' average when there is one.
  const filled = fillCommaSites(formulaStr, groups, valenceBounds, options?.siteAverage);
  if (filled) return filled;

  throw new Error(
    "Our automated routine does not know how to interpret this formula because of the commas."
  );
}

// Every comma site filled with charge-balanced amounts as close as possible
// to a target (see solveSiteFill), e.g. Vesuvianite's
// '(Ca,Na)_19_(Al,Mg,Fe^3+^)_13_(SiO_4_)_10_(Si_2_O_7_)_4_(OH,F,O)_10_' ->
// '(Ca_19_)(Al_10_Mg_3_)...((OH)_10_)' when the target is each site's first
// occupant. siteAverage ({ symbol: count }, the average of the mineral's
// cited analyses at the ideal formula's size) sets the target instead, when
// it has any of a site's occupants. Each site needs its own bracket with a
// count after it ('(Ca,Na)_19_'; no count means 1). Returns the filled
// formula, or null when it can't be filled.
function fillCommaSites(formulaStr, groups, valenceBounds, siteAverage) {
  const sorted = [...groups].sort((a, b) => a.start - b.start);
  const sites = [];
  for (const g of sorted) {
    const open = g.start - 1;
    if (open < 0 || !"([{".includes(formulaStr[open]) || !")]}".includes(formulaStr[g.end])) return null;
    const countMatch = /^_(\d+(?:\.\d+)?)_/.exec(formulaStr.slice(g.end + 1));
    let tokens;
    try {
      tokens = parseCommaTokens(formulaStr.slice(g.start, g.end));
    } catch {
      return null;
    }
    const occupants = tokens.map((t) => {
      // An element with no written valence takes its usual one, written out
      // so the filled formula is read the same way.
      const v = t.isComplex ? t.valenceSet[0] : t.valenceSet?.[0];
      const pin = !t.isComplex && ELEMENTS[t.symbol]?.valences.length > 1 && !t.raw.includes("^");
      return { ...t, valence: v, raw: pin ? `${t.symbol}^${Math.abs(v)}${v < 0 ? "-" : "+"}^` : t.raw };
    });
    if (occupants.some((o) => typeof o.valence !== "number")) return null;
    sites.push({
      spanStart: open,
      spanEnd: g.end + 1 + (countMatch ? countMatch[0].length : 0),
      count: countMatch ? parseFloat(countMatch[1]) : 1,
      occupants,
    });
  }

  // The rest of the formula, its charge and atoms.
  let fixed = formulaStr;
  for (const site of [...sites].reverse()) fixed = fixed.slice(0, site.spanStart) + fixed.slice(site.spanEnd);
  let fixedCharge = 0;
  const fixedAtoms = {};
  try {
    if (fixed.trim()) {
      fixedCharge = netChargeOfFragment(fixed, valenceBounds);
      for (const a of parseFormula(fixed).atoms.map(resolveAtom)) {
        fixedAtoms[a.symbol] = (fixedAtoms[a.symbol] || 0) + repCount(a.count);
      }
    }
  } catch {
    return null;
  }

  const targets = siteTargets(sites, fixedAtoms, siteAverage);
  const fill = solveSiteFill(
    sites.map((site) => ({ count: site.count, valences: site.occupants.map((o) => o.valence) })),
    targets,
    -fixedCharge
  );
  if (!fill) return null;

  let result = formulaStr;
  sites.forEach((site, s) => (site.amounts = fill[s]));
  // A multi-atom occupant gets brackets so its count covers all of it
  // (unless it's already bracketed, like '[box]'); a count of 1 is left off;
  // a site left with one occupant loses its own brackets ('(Mn^2+^_1_)' ->
  // 'Mn^2+^').
  const written = (o, amount) => {
    const raw = o.isComplex && !/^[([{].*[)\]}]$/.test(o.raw) ? `(${o.raw})` : o.raw;
    return amount === 1 ? raw : `${raw}_${formatSplitNum(amount)}_`;
  };
  for (const site of [...sites].reverse()) {
    const parts = site.occupants.map((o, k) => [o, site.amounts[k]]).filter(([, amount]) => amount > 0);
    const text = parts.length === 1 ? written(...parts[0]) : `(${parts.map((p) => written(...p)).join("")})`;
    result = result.slice(0, site.spanStart) + text + result.slice(site.spanEnd);
  }
  try {
    if (Math.abs(netChargeOfFragment(result, valenceBounds)) > 1e-6) return null;
  } catch {
    return null;
  }
  return result;
}

// Each site's target amounts for fillCommaSites: from siteAverage when it
// has any of the site's occupants, scaled to the site's count, otherwise
// the whole site on its first occupant. An element's average is what's
// left after the rest of the formula's share (O in (SiO_4_) isn't on an
// anion site) and a multi-atom occupant's share (the O of OH). A multi-atom
// occupant's own amount is read from an atom only it has (the H of OH).
function siteTargets(sites, fixedAtoms, siteAverage) {
  const leftmost = sites.map((site) => site.occupants.map((_, k) => (k === 0 ? site.count : 0)));
  if (!siteAverage) return leftmost;
  const bare = new Set(sites.flatMap((site) => site.occupants.filter((o) => !o.isComplex).map((o) => o.symbol)));
  const used = {};
  const raw = sites.map((site) =>
    site.occupants.map((o) => {
      if (!o.isComplex) return null;
      let atoms;
      try {
        atoms = parseFormula(o.raw).atoms.map(resolveAtom);
      } catch {
        return 0;
      }
      const key = atoms.find((a) => !bare.has(a.symbol) && !fixedAtoms[a.symbol]);
      if (!key) return 0;
      const amount = Math.max(0, (siteAverage[key.symbol] || 0) / repCount(key.count));
      for (const a of atoms) used[a.symbol] = (used[a.symbol] || 0) + amount * repCount(a.count);
      return amount;
    })
  );
  return sites.map((site, s) => {
    const amounts = site.occupants.map((o, k) =>
      o.isComplex
        ? raw[s][k]
        : Math.max(0, (siteAverage[o.symbol] || 0) - (fixedAtoms[o.symbol] || 0) - (used[o.symbol] || 0))
    );
    const total = amounts.reduce((t, v) => t + v, 0);
    return total > 0 ? amounts.map((v) => (v * site.count) / total) : leftmost[s];
  });
}

// Every comma group replaced by its first occupant, same-valence or not.
// A bare element drops its bracket ('(Fe,Mg)_2_' -> 'Fe_2_'); a multi-atom
// one keeps it so a trailing count still applies to the whole fragment.
function collapseEveryGroupToLeftmost(formulaStr, groups) {
  let result = formulaStr;
  for (const { start, end } of [...groups].sort((a, b) => b.start - a.start)) {
    const leftmost = parseCommaTokens(result.slice(start, end))[0];
    const openIdx = start - 1;
    const hasBracket = openIdx >= 0 && "([{".includes(result[openIdx]);
    const stripBracket = hasBracket && !leftmost.isComplex;
    const spanStart = stripBracket ? openIdx : start;
    const spanEnd = stripBracket ? end + 1 : end;
    result = result.slice(0, spanStart) + leftmost.raw + result.slice(spanEnd);
  }
  return result;
}

// Collapsing every same-valence group to its leftmost occupant can still
// leave the formula out of charge balance when those occupants only share a
// valence on paper — e.g. Stefanweissite's '(Nb,Ti)(Ti,Nb)_2_', where Nb and
// Ti can both be 4+ but are really Nb5+ and Ti4+, so Nb + Ti_2_ comes out
// one charge short. Any occupant listed after a comma is a legitimate
// choice, so this keeps every other group at its leftmost occupant and
// charge-balances one group's split instead (same solve tryChargeBalanceSplit
// does for a lone heterovalent site), trying the rightmost group first. Each
// occupant is taken at its explicit valence, or else the valence it resolves
// to when it fills the whole site on its own (so Nb comes out 5+ and Ti 4+
// in Stefanweissite, while Re and Mo in Tarkianite both come out 4+ and the
// site is left alone), and that valence is written into the split so the
// rest of the pipeline can't re-resolve it into imbalance. Returns the plain
// leftmost collapse if it was already balanced, if the formula has a range or
// variable subscript, or if no group can be split to balance it.
function rebalanceCollapsed(formulaStr, groups, collapsed, valenceBounds, options) {
  const EPS = 1e-6;
  let collapsedCharge;
  try {
    collapsedCharge = netChargeOfFragment(collapsed, valenceBounds);
  } catch {
    return collapsed;
  }
  if (Math.abs(collapsedCharge) < EPS) return collapsed;
  // A range/variable formula's charge moves with its subscripts, so a single
  // fixed split can't balance it; leave it to the range machinery.
  if (parseFormula(collapsed).rangeSpans.length > 0) return collapsed;

  // The valence an occupant would resolve to if it filled the whole site on
  // its own (str is the formula with the site already collapsed to it).
  const resolvedValenceIn = (str, symbol) => {
    const atoms = resolveAmbiguousValences(
      parseFormula(str)
        .atoms.map(resolveAtom)
        .filter((a) => a.symbol !== "Bx")
        .map((a) => ({ ...a, count: repCount(a.count) })),
      valenceBounds
    );
    const atom = atoms.find((a) => a.symbol === symbol);
    return atom ? atom.valence : undefined;
  };
  const pinToken = (t, str, group) => {
    if (t.isComplex || !t.valenceSet) return null;
    let v = t.valenceSet.length === 1 ? t.valenceSet[0] : undefined;
    if (v === undefined) {
      const alone = str.slice(0, group.start) + t.raw + str.slice(group.end);
      try {
        v = resolvedValenceIn(alone, t.symbol);
      } catch {
        return null;
      }
    }
    if (typeof v !== "number") return null;
    const raw = `${t.symbol}^${Math.abs(v)}${v < 0 ? "-" : "+"}^`;
    return { ...t, raw, valenceSet: [v] };
  };

  const byPosition = [...groups].sort((a, b) => a.start - b.start);
  for (let k = byPosition.length - 1; k >= 0; k--) {
    const target = byPosition[k];
    if (!isSimpleCommaGroup(formulaStr, target)) continue;
    // Collapse every other group to its leftmost occupant (right to left, so
    // earlier offsets stay valid), shifting the target's offsets past any
    // group collapsed before it.
    let str = formulaStr;
    let shift = 0;
    for (const g of [...byPosition].reverse()) {
      if (g === target) continue;
      const leftmost = parseCommaTokens(str.slice(g.start, g.end))[0];
      const openIdx = g.start - 1;
      const hasBracket = openIdx >= 0 && "([{".includes(str[openIdx]);
      const stripBracket = hasBracket && !leftmost.isComplex;
      const spanStart = stripBracket ? openIdx : g.start;
      const spanEnd = stripBracket ? g.end + 1 : g.end;
      str = str.slice(0, spanStart) + leftmost.raw + str.slice(spanEnd);
      if (g.start < target.start) shift += leftmost.raw.length - (spanEnd - spanStart);
    }
    const shifted = { ...target, start: target.start + shift, end: target.end + shift };
    const pinned = parseCommaTokens(str.slice(shifted.start, shifted.end)).map((t) => pinToken(t, str, shifted));
    if (pinned.some((t) => !t)) continue;
    const balanced = tryChargeBalanceSplit(str, shifted, pinned, valenceBounds, options);
    if (balanced === null) continue;
    try {
      if (Math.abs(netChargeOfFragment(balanced.formulaStr, valenceBounds)) < EPS) return balanced.formulaStr;
    } catch {
      // fall through to the next group
    }
  }
  return collapsed;
}

// The REE half of '(X,REE)' is optional, so when X isn't itself a rare earth
// (e.g. Stefanweissite's '(Ca,REE)_2_') the site is just taken as X: the
// ',REE' is dropped, along with the bracket if X is then all that's left in
// it ('(Ca,REE)_2_' -> 'Ca_2_'). A ',REE' after an actual rare earth (e.g.
// '(Y,REE)') is left alone for parseFormula, where that element stands in
// for the whole site. Returns { formulaStr, changed }.
function dropOptionalRee(formulaStr) {
  const re = /([A-Z][a-z]*)(\^\d+[+-]\^)?,REE(?![a-z])/g;
  let changed = false;
  let out = formulaStr.replace(re, (match, symbol, valence = "") => {
    if (REE_ELEMENTS.has(symbol)) return match;
    changed = true;
    return symbol + valence;
  });
  if (changed) out = out.replace(/\(([A-Z][a-z]*(?:\^\d+[+-]\^)?)\)/g, "$1");
  return { formulaStr: out, changed };
}

// Rewrites a formula's comma-separated site-sharing group(s) — see
// commaGroups above — into syntax the rest of the pipeline already
// understands, before the real parse starts. Returns { formulaStr,
// isModifiedIdeal }: isModifiedIdeal flags a result that came from the
// multi-group leftmost-pick collapse rather than the formula the user
// actually typed, so the UI can label it as such.
// options.ordered: split a heterovalent site in listed order (see
// orderedSiteSplit) rather than evenly within each valence; used for each
// end of a range formula (see rangeEndsBalanced).
function expandCommaGroup(formulaStr, valenceBounds, options = {}) {
  const groups = commaGroups(formulaStr);
  if (groups.length === 0) return { formulaStr, isModifiedIdeal: false };
  // The numeric-range split below only works when there's exactly one
  // comma group and every occupant in it is a bare element symbol — see
  // isSimpleCommaGroup and collapseMultipleCommaGroupsToLeftmost.
  if (groups.length > 1 || !isSimpleCommaGroup(formulaStr, groups[0])) {
    return {
      formulaStr: collapseMultipleCommaGroupsToLeftmost(formulaStr, groups, valenceBounds, options),
      isModifiedIdeal: true,
    };
  }

  const { start, end } = groups[0];
  const inner = formulaStr.slice(start, end);
  const parsedTokens = parseCommaTokens(inner);

  // A heterovalent site (different valences per element, like Si/Al) can
  // have a single charge-balanced split instead of an arbitrary range — try
  // that first, and only fall through to the generic split/validation below
  // if no unique valid solution exists.
  const balanced = tryChargeBalanceSplit(formulaStr, groups[0], parsedTokens, valenceBounds, options);
  if (balanced !== null) return balanced;

  if (!commaGroupHasCommonValence(parsedTokens)) {
    throw new Error(
      "Our automated routine does not know how to interpret this formula because of the commas."
    );
  }

  const shareCount = parsedTokens.length - 1;
  const otherHigh = shareCount > 0 ? 0.5 / shareCount : 0;
  const expanded = parsedTokens
    .map((t, idx) => (idx === 0 ? `${t.raw}_1-0.5_` : `${t.raw}_0-${otherHigh}_`))
    .join("");
  return { formulaStr: formulaStr.slice(0, start) + expanded + formulaStr.slice(end), isModifiedIdeal: false };
}

// Parses and computes one concrete formula string — no name attached, no
// comma-splitting — either a plain result or, if it carries its own Type 1/2
// numeric range, the same two-column { low, high } shape analyze() has
// always returned for ranges.
function analyzeOne(formulaStr, valenceBounds) {
  const { atoms: rawAtoms, rangeSpans } = parseFormula(formulaStr);
  // 'box'/Bx is a vacancy placeholder, not a real atom — it's allowed in the
  // typed formula so people can note a vacant site, but it has no mass and
  // shouldn't contribute to net charge or appear as a row in any view, so
  // it's dropped here before anything downstream (totals, Summary/Detail
  // views, exported text) ever sees it.
  const atoms = mergeAtoms(rawAtoms.map(resolveAtom)).filter((a) => a.symbol !== "Bx");

  // A resolved point-value variable (e.g. 'x=3') still produces a
  // { low, high } count shape — see readCount's point-value comment — but
  // with low === high there's no actual spread to show as two columns.
  const isRange = atoms.some((a) => typeof a.count === "object" && a.count.low !== a.count.high);
  if (!isRange) {
    const flatAtoms = atoms.map((a) => ({
      ...a,
      count: typeof a.count === "number" ? a.count : a.count.low,
    }));
    return { formulaStr, isRange: false, ...computeMassAndPct(flatAtoms, valenceBounds) };
  }

  // Type 1 range subscript(s) present: compute the two end-member
  // compositions ("column 1" from each subscript's first number, "column 2"
  // from its second), sharing the same element/valence rows in the same
  // order, each paired with its own concrete (range-resolved) formula string.
  const columnOf = (which) => ({
    ...computeMassAndPct(
      atoms.map((a) => ({
        ...a,
        count: typeof a.count === "number" ? a.count : a.count[which],
      })),
      valenceBounds
    ),
    formulaStr: substituteRanges(formulaStr, rangeSpans, which),
  });

  return {
    formulaStr,
    isRange: true,
    columns: [columnOf("low"), columnOf("high")],
  };
}

// The formula with every count multiplied by `factor` — e.g. 2 turns
// 'Ca_9.5_(SiO_4_)_5_O' into 'Ca_19_(SiO_4_)_10_O_2_'. Only the top-level
// counts change (an atom's own, or a bracket group's trailing one), since a
// group's inside is already multiplied by its trailing count. A bare leading
// number (the '11' in '·11H_2_O') multiplies everything up to the next '·' in
// the parser, so it's scaled instead and that part is left as is. Weight percents
// come out the same; only the formula is written at a different scale.
// Throws for what can't be scaled by rewriting counts: a variable subscript
// ('_x_', '_40-2x_') or a comma outside any bracket.
export function scaleFormulaStr(str, factor) {
  if (!(factor > 0)) throw new Error("The scale has to be a number above 0.");
  // A leading number typed as a count ('_3_Zn', '·_5_H_2_O') is still one.
  str = str.replace(/(^|·)_(\d+(?:\.\d+)?)_/g, "$1$2");
  const [variable] = findAlgebraicSubscripts(str);
  if (variable) throw new Error(`Can't scale a formula with the variable subscript '_${variable.raw}_'.`);
  const num = (n) => String(Math.round(n * factor * 1e6) / 1e6);
  const scaledCount = (raw) => {
    // A count the parser can't read as a number, like the site total
    // '_Σ6_', counts as 1 there, so it does here too.
    if (raw === null || (!raw.includes("-") && isNaN(parseNum(raw)))) return factor === 1 ? (raw === null ? "" : `_${raw}_`) : `_${num(1)}_`;
    const out = raw.includes("-") ? raw.split("-").map((p) => num(parseNum(p))).join("-") : num(parseNum(raw));
    return out === "1" ? "" : `_${out}_`;
  };
  // A valence and count right after position j: returns [text, end].
  const tail = (j) => {
    let valence = "";
    if (str[j] === "^") {
      const end = str.indexOf("^", j + 1);
      if (end === -1) return [str.slice(j), str.length];
      valence = str.slice(j, end + 1);
      j = end + 1;
    }
    let raw = null;
    if (str[j] === "_") {
      const end = str.indexOf("_", j + 1);
      if (end !== -1) {
        raw = str.slice(j + 1, end);
        j = end + 1;
      }
    }
    return [valence + scaledCount(raw), j];
  };
  // Where the hydrate part running from j ends: the next '·' outside
  // brackets, counts and valences, or the end of the formula.
  const partEnd = (j) => {
    let nested = 0;
    let mark = "";
    for (; j < str.length; j++) {
      const c = str[j];
      if (mark) {
        if (c === mark) mark = "";
      } else if (c === "_" || c === "^") mark = c;
      else if ("([{".includes(c)) nested++;
      else if (")]}".includes(c)) nested--;
      else if (nested === 0 && (c === "·" || c === ".")) break;
    }
    return j;
  };
  let out = "";
  let depth = 0;
  let i = 0;
  while (i < str.length) {
    const c = str[i];
    if (depth === 0 && /[0-9]/.test(c)) {
      const m = str.slice(i).match(/^(\d+(?:\.\d+)?)(?:-(\d+(?:\.\d+)?))?/);
      out += m[2] ? `${num(parseFloat(m[1]))}-${num(parseFloat(m[2]))}` : num(parseFloat(m[1]));
      const end = partEnd(i + m[0].length);
      out += str.slice(i + m[0].length, end);
      i = end;
      continue;
    }
    if ("([{".includes(c)) {
      // A top-level bracket with no count or valence of its own and no
      // brackets or commas inside, like the site '(Ce_2.72_Ca_0.68_)', gets
      // the numbers inside it scaled ('(Ce_0.68_Ca_0.17_)') instead of a
      // new trailing count ('(Ce_2.72_Ca_0.68_)_0.25_').
      if (depth === 0) {
        const close = str.indexOf({ "(": ")", "[": "]", "{": "}" }[c], i + 1);
        const inner = close === -1 ? "" : str.slice(i + 1, close);
        const after = str[close + 1];
        if (inner && !/[([{)\]},]/.test(inner) && after !== "_" && after !== "^") {
          out += c + scaleFormulaStr(inner, factor) + str[close];
          i = close + 1;
          continue;
        }
      }
      depth++;
      out += c;
      i++;
      continue;
    }
    // A valence out of place (after a count, as in 'Fe_5_^2+^') is copied as
    // is, so its digit isn't read as a leading multiplier.
    if (c === "^") {
      const end = str.indexOf("^", i + 1);
      const stop = end === -1 ? str.length : end + 1;
      out += str.slice(i, stop);
      i = stop;
      continue;
    }
    if (")]}".includes(c)) {
      depth--;
      out += c;
      i++;
      if (depth === 0) {
        const [text, end] = tail(i);
        out += text;
        i = end;
      }
      continue;
    }
    if (depth > 0) {
      out += c;
      i++;
      continue;
    }
    if (c === ",") throw new Error("Can't scale a formula with a comma outside brackets.");
    const symbol =
      str.slice(i, i + 3).toLowerCase() === "box" ? str.slice(i, i + 3)
      : str.slice(i, i + 3) === "REE" && !/[a-z]/.test(str[i + 3] || "") ? "REE"
      : /[A-Z]/.test(c) ? str.slice(i).match(/^[A-Z][a-z]*/)[0]
      : null;
    if (!symbol) {
      // '·' adds a hydrate with no number: it needs the factor written in.
      if ((c === "·" || c === ".") && factor !== 1 && /[A-Z([{]/.test(str[i + 1] || "")) {
        const end = partEnd(i + 1);
        out += c + num(1) + str.slice(i + 1, end);
        i = end;
        continue;
      }
      out += c;
      i++;
      continue;
    }
    const [text, end] = tail(i + symbol.length);
    out += symbol + text;
    i = end;
  }
  return out;
}

// valenceBounds (optional, see valenceBoundsOf) limits which valence an
// element without an explicit '^n+^' can be resolved to, unless only another
// one balances the formula (see resolveBalancedValences).
export function analyze(rawInput, { valenceBounds: idealBounds, siteAverage } = {}) {
  // Allow "Name<TAB>Formula" pasted straight from the source list.
  const parts = rawInput.split("\t");
  const name = parts.length > 1 ? parts[0].trim() : "";
  let formulaStr = toLatinLetters((parts.length > 1 ? parts[1] : parts[0]).trim());
  if (!formulaStr) return null;
  // The parser skips characters it doesn't know, which would drop the letter.
  const cyrillic = /[\u0400-\u052f]/.exec(formulaStr);
  if (cyrillic) throw new Error(`"${cyrillic[0]}" is a Cyrillic letter: type the element symbol in Latin letters.`);
  const valenceBounds = withOxyanionCenters(formulaStr, idealBounds);
  // Kept alongside the (possibly collapsed) formulaStr below so a modified
  // ideal formula's UI can still show the actual formula the user typed
  // next to the name, rather than the leftmost-element-per-group stand-in
  // used for the calculation.
  const originalFormulaStr = formulaStr;

  // A comma-separated site-sharing group (e.g. '(Fe,Mg)') is rewritten into
  // ordinary '_low-high_' range subscripts before the real parse — see
  // expandCommaGroup — so it flows through the same Type 1 range machinery
  // as any other range formula from here on. Left as the original text (and
  // whatever "not supported" error parseFormula's own comma handling throws
  // for the ',REE' case) if there's no plain comma to expand. More than one
  // comma group instead collapses to a single leftmost-element-per-group
  // "modified ideal formula" — isModifiedIdeal flags that for the UI.
  const { formulaStr: reeDroppedStr, changed: droppedRee } = dropOptionalRee(formulaStr);
  const { formulaStr: expandedFormulaStr, isModifiedIdeal } = expandCommaGroup(reeDroppedStr, valenceBounds, { siteAverage });
  const result = analyzeOne(expandedFormulaStr, valenceBounds);

  // A shared site is split once for the whole range, which can leave both
  // ends unbalanced (Belyankinite's 'Ca_1-2_(Ti,Zr,Nb)_5_' split at Ca1.5
  // comes out -1 at Ca1 and +1 at Ca2). Then each end is split on its own.
  if (result.isRange && result.columns.some((c) => Math.abs(c.netCharge) > 1e-6)) {
    const ends = rangeEndsBalanced(reeDroppedStr, valenceBounds);
    if (ends) return { name, isModifiedIdeal: true, originalFormulaStr, ...ends };
  }

  return {
    name,
    isModifiedIdeal: isModifiedIdeal || droppedRee,
    originalFormulaStr,
    ...result,
  };
}

// Each end of a range formula with a shared site, its site split in listed
// order (see orderedSiteSplit): two columns when both ends balance, one plain
// result when only one does (Belyankinite: Ca1 can't balance with
// Ti >= Zr >= Nb, so only Ca_2_Ti_5_O_12_·9H_2_O is left), or null when
// neither does or the formula has no shared site.
function rangeEndsBalanced(formulaStr, valenceBounds) {
  if (commaGroups(formulaStr).length === 0) return null;
  const RANGE = /_(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?)_/g;
  if (!formulaStr.match(RANGE)) return null;
  const balanced = [];
  for (const which of [1, 2]) {
    const endStr = formulaStr.replace(RANGE, (m, low, high) => `_${which === 1 ? low : high}_`);
    try {
      const { formulaStr: split } = expandCommaGroup(endStr, valenceBounds, { ordered: true });
      const end = analyzeOne(split, valenceBounds);
      if (!end.isRange && Math.abs(end.netCharge) < 1e-6) balanced.push(end);
    } catch {
      // this end can't be read on its own
    }
  }
  if (balanced.length === 0) return null;
  if (balanced.length === 1) return balanced[0];
  return { isRange: true, columns: balanced };
}

// Picks out a single end-member column from a ranged analyze() result and
// reshapes it into a plain (non-range) result, so DetailedView renders just
// that one column instead of both — used once a specific "(1)"/"(2)" has
// been picked out of the summary rather than showing the whole range.
export function pickColumn(result, idx) {
  if (!result.isRange) return result;
  const col = result.columns[idx];
  return {
    name: result.name,
    isModifiedIdeal: result.isModifiedIdeal,
    originalFormulaStr: result.originalFormulaStr,
    formulaStr: col.formulaStr,
    isRange: false,
    atoms: col.atoms,
    totalMass: col.totalMass,
    netCharge: col.netCharge,
    isMetallic: col.isMetallic,
  };
}

// Finds where each unknown element symbol sits in the raw formula text, so
// the editor can highlight just that text instead of the whole box. Walks
// the string with the same element-symbol tokenizing rules parseTerms uses
// (skipping 'box' and standalone 'REE' the same way) rather than reusing
// positions from the real parse, since expandCommaGroup can rewrite the
// string it hands to parseFormula — a comma-expanded position wouldn't line
// up with what the user actually typed in the box. Whether a symbol is
// "unknown" only depends on the symbol text itself (is it in ELEMENTS,
// modulo the 'box'/'REE' special cases), not where it appears, so scanning
// the original text separately and matching by symbol name is safe.
function findUnknownElementSpans(text, unknownSymbols) {
  if (!unknownSymbols || unknownSymbols.size === 0) return [];
  const spans = [];
  const n = text.length;
  let i = 0;
  while (i < n) {
    if (text.slice(i, i + 3).toLowerCase() === "box") {
      i += 3;
      continue;
    }
    if (text.slice(i, i + 3) === "REE" && !/[a-z]/.test(text[i + 3] || "")) {
      i += 3;
      continue;
    }
    if (/[A-Z]/.test(text[i])) {
      let j = i + 1;
      while (j < n && /[a-z]/.test(text[j])) j++;
      const symbol = text.slice(i, j);
      if (unknownSymbols.has(symbol)) spans.push({ start: i, end: j });
      i = j;
      continue;
    }
    i++;
  }
  return spans;
}

// Splits formula text into plain-text / highlighted-span pieces for the
// overlay backdrop, given the spans findUnknownElementSpans found.
function renderWithHighlights(text, spans) {
  if (spans.length === 0) return text;
  const nodes = [];
  let last = 0;
  spans.forEach((s, idx) => {
    if (s.start > last) nodes.push(text.slice(last, s.start));
    nodes.push(
      <mark
        key={idx}
        style={{
          background: "#fbeee5",
          color: COLORS.warn,
          borderRadius: 3,
        }}
      >
        {text.slice(s.start, s.end)}
      </mark>
    );
    last = s.end;
  });
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

// ---------------------------------------------------------------------------
// UI
// ---------------------------------------------------------------------------
export const EXAMPLES = [
  "Abellaite\tNaPb^2+^_2_(CO_3_)_2_(OH)",
  "Abenakiite-(Ce)\tNa_26_Ce^3+^_6_(SiO_3_)_6_(PO_4_)_6_(CO_3_)_6_(S^4+^O_2_)O",
  "Abernathyite\tK(U^6+^O_2_)As^5+^O_4_·3H_2_O",
  "Abhurite\tSn^2+^_21_O_6_(OH)_14_Cl_16_",
];

// The API loader is wired up and ready (see mineralDataSources.js), but
// there's no live database to point it at yet — flip this on once there is.
const SHOW_API_LOADER = false;

// The elements in a formula, sorted, to tell whether two formulas have the
// same ones.
const elementsKey = (formulaStr) => [...new Set(formulaStr.match(/[A-Z][a-z]?/g) || [])].sort().join(" ");

export default function MineralFormulaParser({ initialName, initialFormula, initialValenceBounds, onBack } = {}) {
  const [nameInput, setNameInput] = useState(() => {
    if (initialName) return initialName;
    const params = new URLSearchParams(window.location.search);
    return params.get("mineral") || EXAMPLES[0].split("\t")[0];
  });
  const [formulaInput, setFormulaInput] = useState(() => {
    if (initialFormula) return initialFormula;
    const params = new URLSearchParams(window.location.search);
    return params.get("formula") || EXAMPLES[0].split("\t")[1];
  });
  // The box takes a plain formula (e.g. "Fe2+2SiO4", copied straight out of
  // a paper) as well as this app's _subscript_ / ^superscript^ syntax: a
  // plain one is converted on every keystroke and analyzed in that form, and
  // the formatted heading under the box shows how it was read. While typing,
  // the box keeps exactly what was typed — rewriting it mid-word would move
  // the cursor and turn a half-typed "Fe2" into "Fe_2_" before the "+"
  // arrives — so it's only rewritten when the Format formula button is
  // clicked (see formatFormula).
  const formattedFormula = useMemo(() => toFormattedFormula(formulaInput), [formulaInput]);
  const input = `${nameInput}\t${formattedFormula}`;
  const [error, setError] = useState(null);
  const [batchRows, setBatchRows] = useState(null); // [{name, formulaStr}] from the active data source
  const [batchFileName, setBatchFileName] = useState("");
  const [batchSearch, setBatchSearch] = useState("");
  // Which rows the batch list shows alongside the text search: every row,
  // only the ones that parsed cleanly, or only the ones that errored.
  const [batchErrorFilter, setBatchErrorFilter] = useState("all"); // "all" | "no-errors" | "only-errors"
  // Which batch rows are checked for the "print selected" export, keyed by
  // each row's stable index into batchResults (not its position in the
  // currently-filtered/search view, which shifts as the user types).
  const [selectedBatchIds, setSelectedBatchIds] = useState(() => new Set());
  // Bumped on reset to force the (uncontrolled) file input to remount, so
  // its internal value clears too — otherwise re-selecting the same file
  // wouldn't fire onChange a second time.
  const [fileInputKey, setFileInputKey] = useState(0);
  const [apiUrl, setApiUrl] = useState("");
  const [apiLoading, setApiLoading] = useState(false);
  const [apiError, setApiError] = useState(null);
  // Which summary column ("(1)"/"(2)") — if any — has been opened into its
  // full detail, for the single-formula box's result (shared by both the
  // typed formula and any mineral picked from the batch list below). Custom
  // Formula always starts on the full detail (with valences), since that's
  // what building a formula needs; "Back to summary" still shows the
  // summary table.
  const [topOpenColumnIndex, setTopOpenColumnIndex] = useState(0);

  // The ideal formula's valences the opened citation was read with (see
  // buildEmpiricalRows), so it reads the same here as on the result page.
  // They apply while the box holds a formula of the same elements: a
  // different chemistry isn't that mineral any more.
  const openedElements = useMemo(
    () => (initialValenceBounds ? elementsKey(toFormattedFormula(initialFormula || "")) : null),
    [initialValenceBounds, initialFormula]
  );

  const result = useMemo(() => {
    try {
      setError(null);
      const sameElements = openedElements !== null && elementsKey(formattedFormula) === openedElements;
      return analyze(input, sameElements ? { valenceBounds: initialValenceBounds } : {});
    } catch (e) {
      setError(e.message);
      return null;
    }
  }, [input, formattedFormula, openedElements, initialValenceBounds]);

  // Every unrecognized element symbol the parsed formula contains. Only
  // used to highlight those symbols in the formula textarea once the user
  // clicks away from it (see formulaFocused below) — highlighting on every
  // keystroke would flash the error color while a valid symbol is still
  // half-typed.
  const unknownSymbols = useMemo(() => {
    const set = new Set();
    if (!result) return set;
    const atomLists = result.isRange
      ? [result.columns[0].atoms, result.columns[1].atoms]
      : [result.atoms];
    atomLists.forEach((atoms) => atoms.forEach((a) => { if (a.known === false) set.add(a.symbol); }));
    return set;
  }, [result]);
  const [formulaFocused, setFormulaFocused] = useState(false);
  const formulaHighlightSpans = useMemo(
    () => (formulaFocused ? [] : findUnknownElementSpans(formulaInput, unknownSymbols)),
    [formulaInput, unknownSymbols, formulaFocused]
  );
  const formulaBackdropRef = useRef(null);

  // A problem from the Scale formula or Format formula button (e.g. a bad
  // factor).
  const [plainFormulaNotice, setPlainFormulaNotice] = useState(null);
  // Rewrites a plain formula in the box in the _ / ^ syntax it was read as.
  const formatFormula = useCallback(() => {
    if (!formulaInput.trim()) return;
    if (formattedFormula === formulaInput) {
      setPlainFormulaNotice("Formula is already formatted.");
      return;
    }
    setFormulaInput(formattedFormula);
    setPlainFormulaNotice(null);
  }, [formulaInput, formattedFormula]);

  // Rewrites the formula at another scale (see scaleFormulaStr), e.g. ×2 to
  // match a paper that uses twice the formula unit. "1/2" or 0.5 halves it.
  const [scaleInput, setScaleInput] = useState("2");
  // { original, scaled }: the formula before the first scale, and the latest
  // scaled one. Reset is offered only while the box still holds `scaled` —
  // once the formula is edited by hand (or another mineral is picked), it
  // would throw those edits away.
  const [scaleOrigin, setScaleOrigin] = useState(null);
  const canResetScale = scaleOrigin !== null && formulaInput === scaleOrigin.scaled;
  const applyScale = useCallback(() => {
    let counts = new Map();
    try {
      counts = atomCounts(analyze(`x\t${formattedFormula}`));
    } catch {
      // read below as a plain number only
    }
    const { factor, error } = readScale(scaleInput, counts);
    if (error) {
      setPlainFormulaNotice(error);
      return;
    }
    try {
      // Scaled from the converted form, since scaleFormulaStr only reads
      // _count_ syntax; the box then holds the formatted, scaled formula.
      const scaled = scaleFormulaStr(formattedFormula, factor);
      setScaleOrigin({ original: canResetScale ? scaleOrigin.original : formulaInput, scaled });
      setFormulaInput(scaled);
      setPlainFormulaNotice(null);
    } catch (e) {
      setPlainFormulaNotice(e.message);
    }
  }, [formulaInput, formattedFormula, scaleInput, canResetScale, scaleOrigin]);
  const resetScale = useCallback(() => {
    if (!canResetScale) return;
    setFormulaInput(scaleOrigin.original);
    setScaleOrigin(null);
    setPlainFormulaNotice(null);
  }, [canResetScale, scaleOrigin]);


  const topSummaryRows = useMemo(() => {
    if (!result) return null;
    if (!result.isRange) return [{ formulaStr: result.formulaStr, result, isIdealRow: true }];
    // A range column's own result doesn't carry isModifiedIdeal (that flag
    // lives on the outer analyze() result) — copy it down so each row can
    // still show the "modified ideal formula" label regardless of range.
    return [
      { formulaStr: result.columns[0].formulaStr, result: { ...result.columns[0], isModifiedIdeal: result.isModifiedIdeal }, isIdealRow: true },
      { formulaStr: result.columns[1].formulaStr, result: { ...result.columns[1], isModifiedIdeal: result.isModifiedIdeal }, isIdealRow: true },
    ];
  }, [result]);

  const batchResults = useMemo(() => {
    if (!batchRows) return null;
    return batchRows.map((row, id) => {
      // Lowercased once here rather than on every keystroke's filter pass —
      // with a several-thousand-row list, redoing toLowerCase() on every
      // row for every character typed was the main source of filter lag.
      // A plain formula in the file is converted the same way as one typed
      // into the box (see formattedFormula), so files don't have to use this
      // app's _subscript_ / ^superscript^ syntax. Search matches either form.
      const formulaStr = toFormattedFormula(row.formulaStr);
      const searchText = `${row.name} ${row.formulaStr} ${formulaStr}`.toLowerCase();
      try {
        return {
          id,
          name: row.name,
          formulaStr,
          result: analyze(`${row.name}\t${formulaStr}`),
          error: null,
          searchText,
        };
      } catch (e) {
        return { id, name: row.name, formulaStr, result: null, error: e.message, searchText };
      }
    });
  }, [batchRows]);

  // Debounced so filtering (and the BatchTable re-render it triggers) runs
  // once shortly after typing pauses, instead of on every keystroke.
  const [debouncedBatchSearch, setDebouncedBatchSearch] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setDebouncedBatchSearch(batchSearch), 150);
    return () => clearTimeout(t);
  }, [batchSearch]);

  // Any '!term' token (there can be several, e.g. "!box !REE") is pulled out
  // as something the row must NOT contain; whatever's left of the query,
  // once those are stripped out, is matched as the ordinary "must contain"
  // substring — so "iron !oxide !hydrate" means "contains iron, but neither
  // oxide nor hydrate".
  const filteredBatchResults = useMemo(() => {
    if (!batchResults) return null;
    let excludeRangeDash = false;
    let includeRangeDash = false;
    const withoutRangeDashToken = debouncedBatchSearch.replace(/(!)?_-_/g, (_, bang) => {
      if (bang) excludeRangeDash = true;
      else includeRangeDash = true;
      return " ";
    });
    const excludeTerms = [];
    const positive = withoutRangeDashToken
      .replace(/!(\S+)/g, (_, term) => {
        excludeTerms.push(term.toLowerCase());
        return " ";
      })
      .trim()
      .toLowerCase()
      .replace(/\s+/g, " ");
    return batchResults.filter((r) => {
      if (batchErrorFilter === "no-errors" && r.error) return false;
      if (batchErrorFilter === "only-errors" && !r.error) return false;
      if (positive && !r.searchText.includes(positive)) return false;
      if (excludeTerms.some((t) => r.searchText.includes(t))) return false;
      if (excludeRangeDash && RANGE_DASH_RE.test(r.formulaStr)) return false;
      if (includeRangeDash && !RANGE_DASH_RE.test(r.formulaStr)) return false;
      return true;
    });
  }, [batchResults, debouncedBatchSearch, batchErrorFilter]);

  const errorRows = useMemo(() => {
    if (!batchResults) return null;
    return batchResults.filter((r) => r.error);
  }, [batchResults]);

  // Clicking a mineral in the batch list loads it into the single-formula
  // box above, so its summary/detail is handled by the one shared view at
  // the bottom of the page rather than a separate copy inside the list.
  const handleRowClick = useCallback((r) => {
    if (r.error) return;
    setNameInput(r.name);
    setFormulaInput(r.formulaStr);
    // A different mineral opens on its first column's full detail, the same
    // as Custom Formula itself.
    setTopOpenColumnIndex(0);
  }, []);

  function handleBatchSearchChange(e) {
    setBatchSearch(e.target.value);
  }

  async function handleFileUpload(e) {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    setBatchFileName(file.name);
    setApiError(null);
    const parsed = await loadMineralsFromFile(file);
    setBatchRows(parsed);
    setSelectedBatchIds(new Set());
  }

  // Clears the uploaded batch entirely, back to the empty "no file uploaded"
  // state — including the search/filter and selection tied to it, and the
  // file input itself (via fileInputKey) so the same file can be re-uploaded.
  function handleResetUpload() {
    setBatchRows(null);
    setBatchFileName("");
    setBatchSearch("");
    setBatchErrorFilter("all");
    setSelectedBatchIds(new Set());
    setFileInputKey((k) => k + 1);
  }

  // Loads the mineral list from a database/REST API instead of a file.
  // Points at whatever JSON endpoint the user has available today; once a
  // real database is online, this is the only call that needs to change.
  async function handleApiLoad() {
    if (!apiUrl.trim()) return;
    setApiLoading(true);
    setApiError(null);
    try {
      const parsed = await loadMineralsFromApi(apiUrl.trim());
      setBatchFileName(apiUrl.trim());
      setBatchRows(parsed);
      setSelectedBatchIds(new Set());
    } catch (e) {
      setApiError(e.message);
    } finally {
      setApiLoading(false);
    }
  }

  const handleToggleSelect = useCallback((id) => {
    setSelectedBatchIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  // Selects/deselects every row currently visible under the search filter
  // (not the whole, possibly several-thousand-row, unfiltered list).
  const handleToggleSelectAllVisible = useCallback((rows) => {
    setSelectedBatchIds((prev) => {
      const allVisibleSelected = rows.length > 0 && rows.every((r) => prev.has(r.id));
      if (allVisibleSelected) {
        const next = new Set(prev);
        for (const r of rows) next.delete(r.id);
        return next;
      }
      const next = new Set(prev);
      for (const r of rows) next.add(r.id);
      return next;
    });
  }, []);

  return (
    <div
      style={{
        minHeight: "100%",
        background: COLORS.bg,
        color: COLORS.text,
        fontFamily: "'Inter', system-ui, sans-serif",
        padding: "32px 20px",
      }}
    >
      <div style={{ maxWidth: 780, margin: "0 auto" }}>
        <div
          style={{
            marginBottom: 22,
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
          }}
        >
          <h1 style={{ fontSize: 24, fontWeight: 700, margin: 0 }}>
            Formula Weights
          </h1>
          {onBack && (
            <button onClick={onBack} style={{ ...backButtonStyle, flexShrink: 0 }}>
              ← Back
            </button>
          )}
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 4, marginBottom: 12 }}>
          <label style={{ color: COLORS.textDim, fontSize: 12, fontWeight: 600 }}>Name</label>
          <input
            value={nameInput}
            onChange={(e) => setNameInput(e.target.value)}
            spellCheck={false}
            placeholder="Mineral name…"
            style={{
              width: "100%",
              boxSizing: "border-box",
              background: COLORS.panel,
              border: `1px solid ${COLORS.border}`,
              borderRadius: 8,
              padding: "10px 14px",
              color: COLORS.text,
              fontFamily: COLORS.mono,
              fontSize: 14.5,
              outline: "none",
            }}
          />
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 12 }}>
            <label style={{ color: COLORS.textDim, fontSize: 12, fontWeight: 600 }}>
              Formula: plain, eg Fe2+2SiO4, or with subscripts inside of pairs of underscores, eg _2_, and superscripts inside of a pair of carets, eg ^2+^
            </label>
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
              <span
                style={{ display: "flex", alignItems: "center", gap: 4, color: COLORS.textMid, fontSize: 12.5 }}
                title="Multiplies every subscript in the formula: by a number (2, 1/2, 15/(8.531+5.755)), so an element has a count (S=6), or so the atoms add up to a total (total=15). Weight percents don't change."
              >
                Scale
                <input
                  value={scaleInput}
                  onChange={(e) => setScaleInput(e.target.value)}
                  onFocus={(e) => e.target.select()}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") applyScale();
                  }}
                  aria-label="Formula scale factor"
                  placeholder="2, S=6, total=15"
                  style={{ width: 130, fontSize: 12.5, padding: "4px 6px", fontFamily: COLORS.mono, color: COLORS.text }}
                />
              </span>
              <button
                type="button"
                onClick={applyScale}
                style={{ ...backButtonStyle, padding: "4px 10px", fontSize: 11.5 }}
              >
                Scale formula
              </button>
              {canResetScale && (
                <button
                  type="button"
                  onClick={resetScale}
                  title="Puts the formula back the way it was before scaling"
                  style={{ ...backButtonStyle, padding: "4px 10px", fontSize: 11.5 }}
                >
                  Reset
                </button>
              )}
              <button
                type="button"
                onClick={formatFormula}
                title="Rewrites a plain formula (e.g. Fe2+2SiO4) in this app's _subscript_ / ^superscript^ syntax"
                style={{ ...backButtonStyle, padding: "4px 10px", fontSize: 11.5 }}
              >
                Format formula
              </button>
            </div>
          </div>
          {plainFormulaNotice && (
            <div style={{ color: COLORS.warn, fontSize: 11.5 }}>{plainFormulaNotice}</div>
          )}
          <div style={{ position: "relative" }}>
            {/* Visible backdrop: renders the same text as the textarea below
                it, with any unknown element symbols marked. Perfectly
                overlaid so it reads as highlighting inside the box, since a
                plain <textarea> can't style individual characters itself. */}
            <div
              ref={formulaBackdropRef}
              aria-hidden="true"
              style={{
                position: "absolute",
                inset: 0,
                boxSizing: "border-box",
                border: `1px solid ${COLORS.border}`,
                borderRadius: 8,
                background: COLORS.panel,
                padding: "12px 14px",
                color: COLORS.text,
                fontFamily: COLORS.mono,
                fontSize: 14.5,
                lineHeight: 1.4,
                whiteSpace: "pre-wrap",
                wordBreak: "break-word",
                overflow: "hidden",
                pointerEvents: "none",
              }}
            >
              {renderWithHighlights(formulaInput, formulaHighlightSpans)}
            </div>
            <textarea
              value={formulaInput}
              onChange={(e) => {
                setFormulaInput(e.target.value);
                setPlainFormulaNotice(null);
              }}
              onFocus={() => setFormulaFocused(true)}
              onBlur={() => setFormulaFocused(false)}
              onScroll={(e) => {
                if (formulaBackdropRef.current) {
                  formulaBackdropRef.current.scrollTop = e.target.scrollTop;
                  formulaBackdropRef.current.scrollLeft = e.target.scrollLeft;
                }
              }}
              rows={2}
              spellCheck={false}
              placeholder="Pb^2+^_2_(CO_3_)_2_(OH)"
              style={{
                position: "relative",
                zIndex: 1,
                width: "100%",
                boxSizing: "border-box",
                background: "transparent",
                border: "1px solid transparent",
                borderRadius: 8,
                padding: "12px 14px",
                color: "transparent",
                caretColor: COLORS.text,
                fontFamily: COLORS.mono,
                fontSize: 14.5,
                lineHeight: 1.4,
                resize: "vertical",
                outline: "none",
              }}
            />
          </div>
        </div>

        {error && (
          <div style={{ marginTop: 18 }}>
            <FormulaHeader title={nameInput} formulaStr={formattedFormula} />
            <div
              style={{
                padding: "12px 14px",
                borderRadius: 8,
                background: "#fbeee5",
                border: `1px solid ${COLORS.warn}`,
                color: COLORS.warn,
                fontSize: 13.5,
                fontFamily: COLORS.mono,
              }}
            >
              {error}
            </div>
          </div>
        )}

        {result && !error && (
          topOpenColumnIndex !== null ? (
            <SummaryDetail
              // Clamped because an edit can turn a two-column range formula
              // into a single one while the detail view stays open.
              result={pickColumn(result, Math.min(topOpenColumnIndex, topSummaryRows.length - 1))}
              row={topSummaryRows[Math.min(topOpenColumnIndex, topSummaryRows.length - 1)]}
              onBack={() => setTopOpenColumnIndex(null)}
            />
          ) : (
            <SummaryView
              title={result.name}
              formulaStr={displayFormulaStr(result)}
              rows={topSummaryRows}
              onSelect={setTopOpenColumnIndex}
            />
          )
        )}
      </div>

      {/* The batch list gets its own, wider container than the rest of the
          page — its rows carry much longer formula text than the single
          name/formula inputs above ever need to, so it benefits from more
          horizontal room than the 780px the rest of the page is capped at. */}
      <div style={{ maxWidth: 1200, margin: "0 auto" }}>
        <div
          style={{
            marginTop: 40,
            padding: "14px 16px",
            borderRadius: 10,
            border: `1px solid ${COLORS.border}`,
            background: COLORS.panel,
          }}
        >
          <p style={{ color: COLORS.textDim, fontSize: 13, margin: "0 0 10px" }}>
            Upload an excel or CSV file with a list of minerals and their chemical formulas, plain or formatted, to check them all at once.
          </p>
          <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
            <label
              style={{
                background: COLORS.panelAlt,
                border: `1px solid ${COLORS.border}`,
                color: COLORS.text,
                borderRadius: 8,
                padding: "8px 14px",
                fontSize: 13,
                cursor: "pointer",
              }}
            >
              Upload .xlsx / .csv
              <input
                key={fileInputKey}
                type="file"
                accept=".xlsx,.xls,.csv"
                onChange={handleFileUpload}
                style={{ display: "none" }}
              />
            </label>
            {batchFileName && (
              <span style={{ color: COLORS.textDim, fontSize: 12.5, fontFamily: COLORS.mono }}>
                {batchFileName} · {batchRows ? batchRows.length : 0} minerals
                {errorRows && errorRows.length > 0 && (
                  <span style={{ color: COLORS.warn }}> · {errorRows.length} errors</span>
                )}
              </span>
            )}
            {batchFileName && (
              <button
                onClick={handleResetUpload}
                title="Remove the uploaded file and start over"
                style={{
                  background: "#fbeee5",
                  border: `1px solid ${COLORS.warn}`,
                  color: COLORS.warn,
                  fontWeight: 600,
                  borderRadius: 8,
                  padding: "8px 14px",
                  fontSize: 13,
                  cursor: "pointer",
                }}
              >
                Clear file
              </button>
            )}
            {batchRows && batchRows.length > 0 && (
              <button
                onClick={() =>
                  printSelectedTxt(
                    batchResults.filter((r) => selectedBatchIds.has(r.id)),
                    "mineral-details.txt"
                  )
                }
                disabled={selectedBatchIds.size === 0}
                style={{
                  background: COLORS.panelAlt,
                  border: `1px solid ${COLORS.border}`,
                  color: COLORS.text,
                  borderRadius: 8,
                  padding: "8px 14px",
                  fontSize: 13,
                  cursor: selectedBatchIds.size === 0 ? "default" : "pointer",
                  opacity: selectedBatchIds.size === 0 ? 0.6 : 1,
                }}
              >
                Print List Report (.txt){selectedBatchIds.size > 0 ? ` (${selectedBatchIds.size})` : ""}
              </button>
            )}
            {batchRows && batchRows.length > 0 && (
              // Same selection as "Print selected", but skips the computed
              // breakdown entirely — just "Name Formula" one per line.
              <button
                onClick={() =>
                  printNoSolutionsTxt(
                    batchResults.filter((r) => selectedBatchIds.has(r.id)),
                    "mineral-list.txt"
                  )
                }
                disabled={selectedBatchIds.size === 0}
                title="Print just the selected rows' name and valence formula, with no computed breakdown"
                style={{
                  background: COLORS.panelAlt,
                  border: `1px solid ${COLORS.border}`,
                  color: COLORS.text,
                  borderRadius: 8,
                  padding: "8px 14px",
                  fontSize: 13,
                  cursor: selectedBatchIds.size === 0 ? "default" : "pointer",
                  opacity: selectedBatchIds.size === 0 ? 0.6 : 1,
                }}
              >
                Print formulas (.txt){selectedBatchIds.size > 0 ? ` (${selectedBatchIds.size})` : ""}
              </button>
            )}
            {batchRows && batchRows.length > 0 && (
              // Clears the whole selection at once (not just visible rows) —
              // styled in the same warn color as error states so it reads as
              // a step-back action, distinct from the neutral buttons beside
              // it, since undoing an accidental click means re-checking every
              // row by hand.
              <button
                onClick={() => setSelectedBatchIds(new Set())}
                disabled={selectedBatchIds.size === 0}
                title="Clear the entire selection, including rows not currently visible"
                style={{
                  background: "#fbeee5",
                  border: `1px solid ${COLORS.warn}`,
                  color: COLORS.warn,
                  fontWeight: 600,
                  borderRadius: 8,
                  padding: "8px 14px",
                  fontSize: 13,
                  cursor: selectedBatchIds.size === 0 ? "default" : "pointer",
                  opacity: selectedBatchIds.size === 0 ? 0.5 : 1,
                }}
              >
                Deselect all
              </button>
            )}
            {batchRows && (
              <div style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 8 }}>
                <select
                  value={batchErrorFilter}
                  onChange={(e) => setBatchErrorFilter(e.target.value)}
                  style={{
                    background: COLORS.panelAlt,
                    border: `1px solid ${COLORS.border}`,
                    borderRadius: 8,
                    padding: "7px 10px",
                    color: COLORS.text,
                    fontSize: 13,
                    fontFamily: COLORS.mono,
                    outline: "none",
                  }}
                >
                  <option value="all">All rows</option>
                  <option value="no-errors">No errors</option>
                  <option value="only-errors">Only errors</option>
                </select>
                <input
                  value={batchSearch}
                  onChange={handleBatchSearchChange}
                  placeholder="Filter by name or formula… (!term to exclude)"
                  title="Type '!term' to exclude rows containing it — e.g. '!box !REE' excludes both. '!_-_' excludes any range subscript like '_4.5-2.5_'; bare '_-_' keeps only rows that have one."
                  style={{
                    background: COLORS.panelAlt,
                    border: `1px solid ${COLORS.border}`,
                    borderRadius: 8,
                    padding: "7px 12px",
                    color: COLORS.text,
                    fontSize: 13,
                    fontFamily: COLORS.mono,
                    outline: "none",
                    minWidth: 220,
                  }}
                />
              </div>
            )}
          </div>

          {SHOW_API_LOADER && (
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginTop: 10 }}>
            <input
              value={apiUrl}
              onChange={(e) => setApiUrl(e.target.value)}
              placeholder="Or load from a database API URL…"
              style={{
                flex: "1 1 260px",
                background: COLORS.panelAlt,
                border: `1px solid ${COLORS.border}`,
                borderRadius: 8,
                padding: "8px 12px",
                color: COLORS.text,
                fontSize: 13,
                fontFamily: COLORS.mono,
                outline: "none",
              }}
            />
            <button
              onClick={handleApiLoad}
              disabled={apiLoading || !apiUrl.trim()}
              style={{
                background: COLORS.panelAlt,
                border: `1px solid ${COLORS.border}`,
                color: COLORS.text,
                borderRadius: 8,
                padding: "8px 14px",
                fontSize: 13,
                cursor: apiLoading || !apiUrl.trim() ? "default" : "pointer",
                opacity: apiLoading || !apiUrl.trim() ? 0.6 : 1,
              }}
            >
              {apiLoading ? "Loading…" : "Load from API"}
            </button>
          </div>
          )}
          {SHOW_API_LOADER && apiError && (
            <div style={{ marginTop: 8, color: COLORS.warn, fontSize: 12.5, fontFamily: COLORS.mono }}>
              {apiError}
            </div>
          )}

          {filteredBatchResults && (
            <BatchTable
              rows={filteredBatchResults}
              onRowClick={handleRowClick}
              selectedIds={selectedBatchIds}
              onToggleSelect={handleToggleSelect}
              onToggleSelectAll={handleToggleSelectAllVisible}
            />
          )}

          {errorRows && errorRows.length > 0 && (
            <ErrorsPanel rows={errorRows} onDownload={downloadErrorsTxt} />
          )}
        </div>
      </div>
    </div>
  );
}

// A batch row that's a Type 1/2 range (or the new comma site-sharing split)
// has no single detail view of its own — print both end-member columns,
// each flattened into the same shape formatDetailText expects via
// pickColumn, the same way SummaryView's "(1)"/"(2)" drill-down does.
function formatMineralDetailText(r) {
  if (r.error || !r.result) {
    return `${r.name}\t${r.formulaStr}\n(Could not be parsed: ${r.error || "unknown error"})`;
  }
  if (r.result.isRange) {
    return [
      `(1) ${formatDetailText(pickColumn(r.result, 0))}`,
      "",
      `(2) ${formatDetailText(pickColumn(r.result, 1))}`,
    ].join("\n");
  }
  return formatDetailText(r.result);
}

function printSelectedTxt(rows, filename) {
  const content = rows.map(formatMineralDetailText).join("\n\n" + "=".repeat(60) + "\n\n");
  downloadTxt(content, filename);
}

// No computed breakdown, no mass/charge — just "Name Formula" one per line,
// for when all that's wanted is the plain list back out (e.g. to hand off,
// or to diff against another source) rather than the full parsed detail.
function printNoSolutionsTxt(rows, filename) {
  const content = rows.map((r) => `${r.name} ${r.formulaStr}`).join("\n");
  downloadTxt(content, filename);
}

function downloadErrorsTxt(rows, filename) {
  const content = rows
    .map((r) => `${r.name}\t${r.formulaStr}\t${r.error || "Could not be parsed (no specific reason given)."}`)
    .join("\n");
  downloadTxt(content, filename);
}
// Memoized so that unrelated state changes elsewhere in the app (e.g.
// picking a formula, which only updates the single-result view below) don't
// force React to re-diff every row of what can be a several-thousand-row
// mineral list — that reconciliation cost was the source of the lag.
// Shared between the frozen header table and the scrolling body table so
// their columns land at the same pixel boundaries — table-layout:fixed
// makes each <col> width authoritative regardless of that table's own
// content (a lone header table would otherwise auto-size differently than
// the body table sitting below it).
const BATCH_COL_WIDTHS = ["6%", "54%", "22%", "18%"];

// A single cached canvas 2D context, reused for every row's text-width
// measurement below — canvas.measureText() doesn't force a layout reflow
// the way reading a real DOM element's width would, so this stays cheap
// even across several thousand rows.
let measureCtx = null;
function getMeasureCtx() {
  if (!measureCtx) measureCtx = document.createElement("canvas").getContext("2d");
  return measureCtx;
}

// Strips the '^...^'/'_..._' delimiters down to their plain characters for
// width measurement. The real rendered <sup>/<sub> glyphs are smaller than
// this measures them at, so the estimate is conservative — it may shrink a
// row's font a little more than strictly necessary, but never leaves a row
// too wide to fit (which is what would force it to wrap or clip).
function plainFormulaText(str) {
  return str.replace(/[_^]/g, "");
}

const BATCH_ROW_MAX_FONT_SIZE = 14.5;
const BATCH_ROW_MIN_FONT_SIZE = 9;

// Picks the largest font size, up to the max, at which `text` fits on one
// line within `maxWidth` px — so a short formula keeps the normal size, and
// a long one shrinks just enough to still land on a single line instead of
// wrapping onto a second/third line of its own.
function fitFontSize(text, maxWidth, fontWeight = 400) {
  if (!maxWidth || !text) return BATCH_ROW_MAX_FONT_SIZE;
  const ctx = getMeasureCtx();
  ctx.font = `${fontWeight} ${BATCH_ROW_MAX_FONT_SIZE}px ${COLORS.mono}`;
  const width = ctx.measureText(text).width;
  if (width <= maxWidth) return BATCH_ROW_MAX_FONT_SIZE;
  return Math.max(BATCH_ROW_MIN_FONT_SIZE, (BATCH_ROW_MAX_FONT_SIZE * maxWidth) / width);
}

function BatchColgroup() {
  return (
    <colgroup>
      {BATCH_COL_WIDTHS.map((w, i) => (
        <col key={i} style={{ width: w }} />
      ))}
    </colgroup>
  );
}

const BatchTable = memo(function BatchTable({ rows, onRowClick, selectedIds, onToggleSelect, onToggleSelectAll }) {
  const allVisibleSelected = rows.length > 0 && rows.every((r) => selectedIds.has(r.id));
  const scrollRef = useRef(null);
  const [scrollbarWidth, setScrollbarWidth] = useState(0);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const measure = () => setScrollbarWidth(el.offsetWidth - el.clientWidth);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [rows.length]);

  // The "Mineral" column's own content width (its <th>'s width minus the
  // cell's own left/right padding) — measured once here and reused for
  // every row's fitFontSize() call below, rather than measuring each row's
  // cell individually.
  const mineralColRef = useRef(null);
  const [mineralColWidth, setMineralColWidth] = useState(0);

  useLayoutEffect(() => {
    const el = mineralColRef.current;
    if (!el) return;
    const measure = () => setMineralColWidth(el.clientWidth - 28);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const headerThStyle = {
    padding: "9px 14px",
    color: COLORS.textDim,
    fontWeight: 600,
    fontSize: 11,
    letterSpacing: "0.06em",
    textTransform: "uppercase",
    borderBottom: `1px solid ${COLORS.border}`,
    background: COLORS.panelAlt,
  };

  return (
    <div
      style={{
        marginTop: 14,
        border: `1px solid ${COLORS.border}`,
        borderRadius: 10,
        overflow: "hidden",
      }}
    >
      <div style={{ paddingRight: scrollbarWidth, background: COLORS.panelAlt }}>
        <table style={{ width: "100%", borderCollapse: "collapse", tableLayout: "fixed", fontSize: 13 }}>
          <BatchColgroup />
          <thead>
            <tr>
              <th style={{ ...headerThStyle, textAlign: "center" }}>
                <input
                  type="checkbox"
                  checked={allVisibleSelected}
                  onChange={() => onToggleSelectAll(rows)}
                  title="Select all visible"
                  style={{ cursor: "pointer" }}
                />
              </th>
              {["Mineral", "Formula mass", "Net charge"].map((h, idx) => (
                <th
                  key={h}
                  ref={idx === 0 ? mineralColRef : undefined}
                  style={{ ...headerThStyle, textAlign: idx === 0 ? "left" : "center" }}
                >
                  {h}
                </th>
              ))}
            </tr>
          </thead>
        </table>
      </div>
      <div ref={scrollRef} style={{ maxHeight: 420, overflowY: "auto", transform: "translateZ(0)" }}>
        <table style={{ width: "100%", borderCollapse: "collapse", tableLayout: "fixed", fontSize: 13 }}>
          <BatchColgroup />
          <tbody>
            {rows.map((r, idx) => (
              <tr
                key={idx}
                onClick={() => onRowClick(r)}
                style={{
                  background: idx % 2 ? "transparent" : "rgba(0,0,0,0.025)",
                  cursor: "pointer",
                }}
              >
                <td style={{ ...tdStyle, textAlign: "center" }} onClick={(e) => e.stopPropagation()}>
                  <input
                    type="checkbox"
                    checked={selectedIds.has(r.id)}
                    onChange={() => onToggleSelect(r.id)}
                    style={{ cursor: "pointer" }}
                  />
                </td>
                <td style={{ ...tdStyle, textAlign: "left" }}>
                  <div style={{ fontWeight: 600, fontSize: BATCH_ROW_MAX_FONT_SIZE }}>
                    {r.name && renderMineralName(r.name)}
                    {r.name && ","}
                  </div>
                  <div
                    style={{
                      color: COLORS.textDim,
                      fontSize: fitFontSize(plainFormulaText(r.formulaStr), mineralColWidth),
                      whiteSpace: "nowrap",
                      overflow: "hidden",
                      marginTop: 2,
                    }}
                  >
                    {renderFormula(r.formulaStr)}
                  </div>
                </td>
                {r.error ? (
                  <td colSpan={2} style={{ ...tdStyle, color: COLORS.warn }}>
                    {r.error}
                  </td>
                ) : r.result.isRange ? (
                  <>
                    <td style={tdStyle}>
                      {r.result.columns[0].totalMass.toFixed(3)}–
                      {r.result.columns[1].totalMass.toFixed(3)} g/mol
                    </td>
                    <td style={tdStyle}>
                      {r.result.columns[0].isMetallic
                        ? "—"
                        : `${formatCharge(r.result.columns[0].netCharge)}–${formatCharge(r.result.columns[1].netCharge)}`}
                    </td>
                  </>
                ) : (
                  <>
                    <td style={tdStyle}>{r.result.totalMass.toFixed(3)} g/mol</td>
                    <td
                      style={{
                        ...tdStyle,
                        color:
                          !r.result.isMetallic && Math.abs(r.result.netCharge) > 0.001
                            ? COLORS.warn
                            : COLORS.text,
                      }}
                    >
                      {r.result.isMetallic ? "—" : formatCharge(r.result.netCharge)}
                    </td>
                  </>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rows.length === 0 && (
        <div style={{ padding: 16, color: COLORS.textDim, fontSize: 13 }}>No matches.</div>
      )}
    </div>
  );
});

const ErrorsPanel = memo(function ErrorsPanel({ rows, onDownload }) {
  const [hidden, setHidden] = useState(false);

  if (hidden) {
    return (
      <div style={{ marginTop: 14 }}>
        <button
          onClick={() => setHidden(false)}
          style={{
            background: "transparent",
            border: `1px solid ${COLORS.warn}`,
            color: COLORS.warn,
            borderRadius: 6,
            padding: "4px 10px",
            fontSize: 11.5,
            cursor: "pointer",
          }}
        >
          Show {rows.length} error{rows.length === 1 ? "" : "s"}
        </button>
      </div>
    );
  }

  return (
    <div
      style={{
        marginTop: 14,
        padding: "12px 14px",
        borderRadius: 8,
        background: "#fbeee5",
        border: `1px solid ${COLORS.warn}`,
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
          marginBottom: 6,
        }}
      >
        <div style={{ color: COLORS.warn, fontSize: 12.5, fontWeight: 600 }}>
          {rows.length} mineral{rows.length === 1 ? "" : "s"} could not be parsed:
        </div>
        <div style={{ display: "flex", gap: 8, flexShrink: 0 }}>
          <button
            onClick={() => onDownload(rows, "mineral-errors.txt")}
            style={{
              background: "transparent",
              border: `1px solid ${COLORS.warn}`,
              color: COLORS.warn,
              borderRadius: 6,
              padding: "4px 10px",
              fontSize: 11.5,
              cursor: "pointer",
            }}
          >
            Download (.txt)
          </button>
          <button
            onClick={() => setHidden(true)}
            style={{
              background: "transparent",
              border: `1px solid ${COLORS.warn}`,
              color: COLORS.warn,
              borderRadius: 6,
              padding: "4px 10px",
              fontSize: 11.5,
              cursor: "pointer",
            }}
          >
            Hide
          </button>
        </div>
      </div>
      <div
        style={{
          color: COLORS.text,
          fontSize: 12.5,
          fontFamily: COLORS.mono,
          lineHeight: 1.7,
        }}
      >
        {rows.map((r, i) => (
          <React.Fragment key={r.id ?? i}>
            {i > 0 && ", "}
            {renderMineralName(r.name || "")}
          </React.Fragment>
        ))}
      </div>
    </div>
  );
});

