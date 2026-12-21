// What a "Scale" box can hold, read as a factor to multiply every subscript
// of a formula by:
//   2, 0.5, 1/2, 15/(8.531+5.755)   a number or arithmetic (+ − × ÷, brackets)
//   S=6                             so the formula has 6 S
//   total=15 (or atoms=15)          so its atoms add up to 15
// counts: the formula's atoms per element (see atomCounts).
// → { factor } or { error }.
export function readScale(text, counts) {
  const s = (text || "").trim();
  if (!s) return { error: "Enter a scale, e.g. 2, 1/2, S=6 or total=15." };
  const target = s.match(/^([A-Za-z]+)\s*=\s*(.+)$/);
  if (target) {
    const value = evaluate(target[2]);
    if (!(value > 0)) return { error: `"${target[2].trim()}" isn't a number above 0.` };
    const name = target[1];
    if (/^(total|atoms)$/i.test(name)) {
      let total = 0;
      for (const n of counts.values()) total += n;
      if (!(total > 0)) return { error: "The formula has no atoms to scale." };
      return { factor: value / total };
    }
    const count = counts.get(name);
    if (!(count > 0)) return { error: `The formula has no ${name}.` };
    return { factor: value / count };
  }
  const factor = evaluate(s);
  if (!(factor > 0)) return { error: `"${s}" isn't a number above 0 (e.g. 2, 1/2, S=6 or total=15).` };
  return { factor };
}

// An analyze() result's atoms per element, H included (a range formula's
// first end-member).
export function atomCounts(result) {
  const counts = new Map();
  const atoms = result?.isRange ? result.columns[0].atoms : result?.atoms;
  for (const a of atoms || []) {
    if (a.symbol === "Bx" || !(a.count > 0)) continue;
    counts.set(a.symbol, (counts.get(a.symbol) || 0) + a.count);
  }
  return counts;
}

// + − * / and brackets over decimal numbers; NaN for anything else.
function evaluate(text) {
  const tokens = text.replace(/[×x]/g, "*").replace(/÷/g, "/").replace(/−/g, "-").match(/\d*\.?\d+|[-+*/()]|\S/g) || [];
  let i = 0;
  const peek = () => tokens[i];
  function primary() {
    const t = tokens[i++];
    if (t === "(") {
      const v = sum();
      return tokens[i++] === ")" ? v : NaN;
    }
    if (t === "-") return -primary();
    if (t === "+") return primary();
    return t !== undefined && /^\d*\.?\d+$/.test(t) ? Number(t) : NaN;
  }
  function product() {
    let v = primary();
    while (peek() === "*" || peek() === "/") v = tokens[i++] === "*" ? v * primary() : v / primary();
    return v;
  }
  function sum() {
    let v = product();
    while (peek() === "+" || peek() === "-") v = tokens[i++] === "+" ? v + product() : v - product();
    return v;
  }
  const value = sum();
  return i === tokens.length && Number.isFinite(value) ? value : NaN;
}
