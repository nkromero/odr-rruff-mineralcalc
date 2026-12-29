// Ported from ODR's odr_chemistry_plugin.js (RRUFF/ODR mineral database
// project) so plain, unformatted formulas — e.g. "Ni2+C31H32N4" — can be
// converted into this app's "_subscript_" / "^superscript^" syntax instead
// of requiring users to type the delimiters by hand. The original file also
// had jQuery-driven dialog wiring (ODR_runChemistryDialog,
// ODR_hasDuplicatedDelimiters) built around a specific popup widget that
// doesn't exist here — only the pure string-transform functions are needed,
// so those two are left out.

// Cyrillic letters that look like Latin ones, as the Latin letter. Formulas
// copied from some papers have them (RRUFF's Kasatkinite has "Nа" with a
// Cyrillic "а", which would read as nitrogen).
const CYRILLIC = "АВЕКМНОРСТУХІЅЈҮԚԜавекмортсухіѕјһӏԁԛԝ";
const AS_LATIN = "ABEKMHOPCTYXISJYQWabekmoptcyxisjhldqw";

// Characters that look like the hydrate dot "·" (U+00B7): the Greek ano teleia
// (U+0387, in some RRUFF beryls' Measured Chemistry), bullet, hyphenation
// point, bullet operator, dot operator, and the Katakana middle dots.
const DOT_LOOKALIKES = /[\u0387\u2022\u2027\u2219\u22c5\u30fb\uff65]/g;

/**
 * The formula with look-alike characters turned into the ones the app reads:
 * Cyrillic letters into Latin ones, and other centered dots into "·". A
 * Cyrillic letter without one (e.g. "г") is left as is; analyze() refuses it.
 *
 * @param {string} formula
 * @returns {string}
 */
export function toLatinLetters(formula) {
  return formula
    .replace(DOT_LOOKALIKES, "\u00b7")
    .replace(/[\u0400-\u052f]/g, (c) => AS_LATIN[CYRILLIC.indexOf(c)] || c);
}

/**
 * Takes a "plain" chemical formula...i.e. "Ni2+C31H32N4"...and attempts to convert it into a
 * formatted state...i.e. "Ni^2+^C_31_H_32_N_4_".  If the formula is already formatted, then this
 * will not return a sensible result.
 *
 * @param {string} input
 * @param {string} [subscript_delimiter]
 * @param {string} [superscript_delimiter]
 * @returns {string}
 */
export function parseChemicalFormula(input, subscript_delimiter = "_", superscript_delimiter = "^") {
  let output = "";
  let chars = [];

  input = toLatinLetters(input);

  // If the input has '<sub>' or '<sup>' HTML tags already, then suggest replacing them with the
  //  provided sub/superscript delimiters
  input = input
    .replaceAll("<sub>", subscript_delimiter)
    .replaceAll("</sub>", subscript_delimiter)
    .replaceAll("<sup>", superscript_delimiter)
    .replaceAll("</sup>", superscript_delimiter)
    .replaceAll("&nbsp;", " ");

  // A decimal subscript written without its leading zero (e.g. AMCSD-style
  // "Mg.27 Ca.12") starts with '.', which the numeric-sequence walk below
  // never recognizes as the start of a number — only an actual digit does.
  // Left alone, that '.' gets echoed as a literal character between the
  // element symbol and its subscript delimiter, breaking their adjacency;
  // the orphaned digits then misattribute to the *next* element instead,
  // cascading into wildly wrong counts for everything after it. Inserting
  // the implied '0' first (only where '.' isn't already preceded by a
  // digit, so a normal "2.58" is untouched) lets the walk see one clean
  // digit-led sequence per subscript, same as if it had been written out.
  input = input.replace(/(^|[^0-9])\.(?=[0-9])/g, "$10.");

  let len = input.length;
  for (let i = 0; i < len; i++) {
    chars[i] = input.charAt(i);
  }

  // A delimiter whose partner is missing (e.g. "_2(OH)" or "2_(OH)" with the
  // rest of the formula formatted) only gets the missing partner, not a
  // whole new pair. The output's delimiter count being odd means the last
  // one opened a pair that's still open; the delimiters from position j to
  // the end of the input being odd means the one at j closes a pair whose
  // opener is missing (each later pair is whole).
  const count = (text, d) => text.split(d).length - 1;
  const isOpen = (d) => count(output, d) % 2 === 1;
  const isStrayCloser = (j, d) => chars[j] === d && count(input.slice(j), d) % 2 === 1;

  for (let i = 0; i < len; i++) {
    let char = chars[i];
    let is_numeric = false;
    if (char >= "0" && char <= "9") is_numeric = true;

    if (is_numeric || char === "x" || char === "Σ") {
      // If this char is a number...
      let prev_char = "";
      if (i - 1 >= 0) prev_char = chars[i - 1];
      let next_char = "";
      if (i + 1 < len) next_char = chars[i + 1];
      let next_next_char = "";
      if (i + 2 < len) next_next_char = chars[i + 2];
      // A valence the user already wrapped, e.g. the "3+" in "Ne^3+^.68" —
      // its opening '^' is already in the output, so the "closed valence
      // right before this" check below has to let it through.
      let is_prewrapped_valence =
        prev_char === superscript_delimiter && next_next_char === superscript_delimiter;

      if (prev_char === "(" || prev_char === "[") {
        // ...due to being preceeded by an opening parenthesis or bracket, this is
        //  likely the start of some stupid math formula e.g. (x ≈ 1/7) or (2 < x < 4)
        let sequence = char;
        do {
          // Want to find the closing parenthesis or bracket
          // Note that it's not trying to match a '(' with a ')'...a properly formatted
          //  formula shouldn't have an unclosed '(' or '[' sequence
          if (next_char !== ")" && next_char !== "]") {
            sequence += next_char;
            i++;

            // Don't go past the end of the string
            if (i + 1 < len) next_char = chars[i + 1];
            else break;
          } else {
            break;
          }
        } while (i < len);

        // Done with this sequence, append to the output
        output += sequence;
      } else if (
        (next_char === "+" || next_char === "-") &&
        next_next_char !== "x" &&
        (is_prewrapped_valence || !output.endsWith(superscript_delimiter) || isOpen(superscript_delimiter))
      ) {
        // ...due to a '+' or '-' character that's not followed by an 'x', it's most
        //  likely a valence state  e.g.  Abelsonite: "Ni2+C31H32N4" => "Ni^2+^..."
        // The output-ends-with-'^' check excludes an element that already got a
        // valence immediately before this number — a real formula never assigns
        // two valences to the same occupant, so a number-sign-number run right
        // after a closed '^...^' is a range subscript instead, e.g.
        // "Fe3+3-6" => "Fe^3+^_3-6_", not "Fe^3+^^3-^_6_". Falls through to the
        // generic numeric-sequence branch below, which already knows how to
        // consume a dash as part of one subscript run.
        if (is_prewrapped_valence) {
          // It looks like this sequence is already wrapped with delimiters...don't
          //  duplicate them
          output += char + next_char + superscript_delimiter;
          i += 2; // skip ahead to the character after the closing superscript
        } else if (prev_char === superscript_delimiter && isOpen(superscript_delimiter)) {
          // Opened but not closed, e.g. "Pb^2+(": just close it
          output += char + next_char + superscript_delimiter;
          i++;
        } else if (isStrayCloser(i + 2, superscript_delimiter)) {
          // Closed but not opened, e.g. "Pb2+^": just open it
          output += superscript_delimiter + char + next_char + superscript_delimiter;
          i += 2;
        } else {
          // Wrap the sequence in delimiters
          output += superscript_delimiter + char + next_char + superscript_delimiter;
          i++;
        }
      } else {
        // ...otherwise, it's likely a numerical sequence of some sort
        let sequence = char;
        do {
          let next_char_is_numeric = false;
          if (next_char >= "0" && next_char <= "9") next_char_is_numeric = true;

          if (
            next_char_is_numeric ||
            next_char === "." ||
            next_char === "x" ||
            next_char === "-" ||
            next_char === "+" ||
            next_char === "=" ||
            next_char === "/"
          ) {
            sequence += next_char;
            i++;

            // Don't go past the end of the string
            if (i + 1 < len) next_char = chars[i + 1];
            else break;
          } else {
            break;
          }
        } while (i < len);

        // Done with this sequence, append to the output
        if (output.trim() === "" && /^[0-9.]+$/.test(sequence) && /[A-Z([{]/.test(next_char)) {
          // A number the formula starts with multiplies what follows it, e.g.
          //  Osakaite: "3Zn(OH)2·ZnSO4·5H2O"...it's not a subscript
          output += sequence;
        } else if (prev_char === subscript_delimiter && next_char === subscript_delimiter) {
          // It looks like this sequence is already wrapped with delimiters...don't
          //  dulicate them
          output += sequence + subscript_delimiter;
          i++; // skip over the closing subscript delimiter
        } else if (prev_char === subscript_delimiter && isOpen(subscript_delimiter)) {
          // Opened but not closed, e.g. "_2(OH)": just close it
          output += sequence + subscript_delimiter;
        } else if (isStrayCloser(i + 1, subscript_delimiter)) {
          // Closed but not opened, e.g. "2_(OH)": just open it
          output += subscript_delimiter + sequence + subscript_delimiter;
          i++;
        } else if (
          char === "x" &&
          i >= 3 &&
          chars[i - 3] === "[" &&
          chars[i - 2] === "b" &&
          chars[i - 1] === "o" &&
          next_char === "]"
        ) {
          // This triggered on the 'x' inside an existing '[box]' sequence...don't
          //  interrupt with delimiters
          output += sequence + "]";
          i++;
        } else {
          // Wrap the sequence in delimiters
          output += subscript_delimiter + sequence + subscript_delimiter;
        }
      }
    } else if (char === "·" || char === "⋅" || char === "•") {
      // U+00B7 "·" (MIDDLE DOT)
      // U+22C5 "⋅" (DOT OPERATOR)
      // U+2022 "•" (BULLET)
      // The first one is preferred, so convert the others into the first
      if (char === "⋅" || char === "•") char = "·";

      // This character is typically used to denote a collection of water molecules at the
      //  end of the formula...e.g. Abernathyite: "K(UO2)(AsO4)·3H2O"
      let next_char = "";
      if (i + 1 < len) next_char = chars[i + 1];

      let sequence = char;
      do {
        // Need to find the next non-numeric character, to prevent subscripts from being
        //  added around any subsequent number... i.e. don't want "·_3_H2O"
        let next_char_is_numeric = false;
        if (next_char >= "0" && next_char <= "9") next_char_is_numeric = true;

        if (next_char_is_numeric || next_char === "." || next_char === "-" || next_char === "x") {
          sequence += next_char;
          i++;

          // Don't go past the end of the string
          if (i + 1 < len) next_char = chars[i + 1];
          else break;
        } else {
          break;
        }
      } while (i < len);

      // Done with this sequence, append to the output
      output += sequence;
    } else if (char === "□" || char === "▢" || char === "◻" || char === "☐") {
      // U+25A1 "□" (WHITE SQUARE)
      // U+25A2 "▢" (WHITE SQUARE WITH ROUNDED CORNERS)
      // U+25FB "◻" (WHITE MEDIUM SQUARE)
      // U+2610 "☐" (BALLOT BOX)

      // Replace any instance of these characters with 'box', to keep unicode out of the "plain"
      //  formula it at all possible
      output += "[box]";
    } else if (char === " ") {
      // A stray space is far more likely to be copy/paste noise (extra
      // whitespace, a wrapped line) than an intentional vacancy-site marker,
      // so drop it and merge the characters on either side together. A real
      // vacancy site should be typed as one of the □/▢/◻/☐ glyphs (handled
      // above), which converts to "[box]" unambiguously — no guessing needed.
      let next_char = "";
      if (i + 1 < len) next_char = chars[i + 1];

      // Keep the space when it's separating a group before a parenthesis or
      // bracket — that's legitimate formatting, not noise to strip.
      if (next_char === "(" || next_char === "[") {
        output += " " + next_char;
        i++;
      }
      // Otherwise just drop this space — each character in a run of
      // consecutive spaces hits this branch on its own and is dropped the
      // same way, so nothing extra is needed to skip the whole run.
    } else {
      // Otherwise, just echo the character
      output += char;
    }
  }

  return output;
}

/**
 * The formula in this app's _subscript_ / ^superscript^ syntax: converted if
 * it's plain (e.g. "Fe2+2SiO4" -> "Fe^2+^_2_SiO_4_") or only partly
 * formatted, and returned as is if it's already formatted.
 *
 * @param {string} formula
 * @returns {string}
 */
export function toFormattedFormula(formula) {
  if (!formula || !formula.trim()) return formula;
  const latin = toLatinLetters(formula);
  return isFormulaFormatted(latin) ? latin : parseChemicalFormula(latin);
}

/**
 * Returns false if the value does not appear to be a "formatted" chemical formula...i.e. it has
 * a number, but no format characters.
 *
 * @param {string} formula
 * @param {string} [subscript_delimiter]
 * @param {string} [superscript_delimiter]
 * @returns {boolean}
 */
export function isFormulaFormatted(formula, subscript_delimiter = "_", superscript_delimiter = "^") {
  // A partly formatted formula, e.g. "Ne^3+^.68Ca.17", still has plain
  // counts that need converting. Strip the wrapped segments and any hydrate
  // or leading coefficient (bare in formatted syntax, e.g. "·3H_2_O") — a digit left
  // over is an unwrapped count, so the formula isn't fully formatted yet.
  const esc = (d) => d.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const sub = esc(subscript_delimiter);
  const sup = esc(superscript_delimiter);
  const leftover = formula
    .replace(new RegExp(`${sub}[^${sub}]*${sub}`, "g"), "")
    .replace(new RegExp(`${sup}[^${sup}]*${sup}`, "g"), "")
    .replace(/[·⋅•][0-9.x-]*/g, "")
    .replace(/^\s*[0-9.]+(?=[A-Z([{])/, "");
  if (/[0-9]/.test(leftover)) return false;

  let has_number = false;
  let has_format_char = false;
  for (let i = 0; i < formula.length; i++) {
    let char = formula.charAt(i);
    if (char === subscript_delimiter || char === superscript_delimiter) has_format_char = true;
    if (char >= "0" && char <= "9") has_number = true;
    if (has_format_char && has_number) break;
  }

  // The value is definitely not formatted if it has a number, but no formatting characters
  if (has_number && !has_format_char) return false;

  // Otherwise, assume it's formatted
  return true;
}
