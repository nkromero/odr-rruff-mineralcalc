import React, { useEffect, useMemo, useState } from "react";
import { COLORS, tdStyle, backButtonStyle, renderFormula, renderMineralName } from "./shared.jsx";
import { loadAllCellparamsRecords, loadImaMineralList } from "./cellparamsLoader.js";
import { buildSearchIndex, searchByFormula, toAppSyntax, DATASET_TYPES } from "./chemistrySearch.js";

// Reverse chemistry search, opened from the calculator's "Search by
// Chemistry" link as a view of its own (like Custom Formula, no new page or
// URL): type a formula, get the datasets
// whose chemistry is closest to it by least squares on the atom-fraction
// vector (see chemistrySearch.js). The datasets are RRUFF's cellparams
// records, the same ones the metrics page counts; each result opens in the
// calculator with ?UUID=.

const RESULT_LIMIT = 50;

// The index is built once per page load and kept for later searches.
// Along with it, each IMA mineral's ideal (valence) formula by mineral ID,
// from the IMA list: the formula its Formula Weights button opens.
let indexPromise = null;
function loadIndex(onProgress) {
  if (!indexPromise) {
    indexPromise = Promise.all([loadAllCellparamsRecords(), loadImaMineralList()]).then(async ([records, imaList]) => {
      const index = await buildSearchIndex(records, onProgress);
      index.idealById = new Map(imaList.filter((m) => m.valenceFormula).map((m) => [m.mineralId, m]));
      return index;
    });
    indexPromise.catch(() => {
      indexPromise = null;
    });
  }
  return indexPromise;
}

const pct = (x) => (100 * x).toFixed(2);

// "Ca 10.00 · Mg 10.00 · Si 20.00 · O 60.00", largest first.
function VectorText({ vector }) {
  return [...vector]
    .sort((a, b) => b[1] - a[1])
    .map(([symbol, x]) => `${symbol} ${pct(x)}`)
    .join(" · ");
}

// The elements that differ most between the dataset and the query, in atom
// percent: "+2.10 Fe · −2.05 Mg" (dataset minus query).
function largestDifferences(query, vector, count = 3) {
  const symbols = new Set([...query.keys(), ...vector.keys()]);
  return [...symbols]
    .map((symbol) => [symbol, (vector.get(symbol) || 0) - (query.get(symbol) || 0)])
    .filter(([, d]) => Math.abs(d) >= 0.00005)
    .sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))
    .slice(0, count)
    .map(([symbol, d]) => `${d > 0 ? "+" : "−"}${pct(Math.abs(d))} ${symbol}`)
    .join(" · ");
}

// Safe to render: a formula the app syntax converter can't handle is shown
// as typed.
function FormulaText({ formula }) {
  try {
    return renderFormula(toAppSyntax(formula));
  } catch {
    return formula;
  }
}

function datasetLabel(m) {
  if (m.type === "R") return m.rruffId ? `RRUFF ${m.rruffId}` : "RRUFF";
  return DATASET_TYPES[m.type] || m.type;
}

const th = { ...tdStyle, textAlign: "left", fontFamily: "inherit", fontWeight: 600, background: COLORS.panel };
const td = { ...tdStyle, textAlign: "left", verticalAlign: "top" };
const checkboxLabel = { display: "inline-flex", alignItems: "center", gap: 6, fontSize: 13.5, cursor: "pointer" };

export default function ChemistrySearchPage({ onBack, initialFormula = "" }) {
  const [index, setIndex] = useState(null);
  const [status, setStatus] = useState("Loading RRUFF data…");
  const [loadError, setLoadError] = useState(null);

  const [formula, setFormula] = useState(initialFormula);
  const [submitted, setSubmitted] = useState(initialFormula);
  const [ignoreH, setIgnoreH] = useState(true);
  const [types, setTypes] = useState(() => new Set(Object.keys(DATASET_TYPES)));
  const [onePerMineral, setOnePerMineral] = useState(false);

  useEffect(() => {
    let cancelled = false;
    loadIndex((done, total) => {
      if (!cancelled) setStatus(`Reading dataset formulas… ${done.toLocaleString()} of ${total.toLocaleString()}`);
    })
      .then((built) => !cancelled && setIndex(built))
      .catch((e) => !cancelled && setLoadError(e.message));
    return () => {
      cancelled = true;
    };
  }, []);

  const result = useMemo(() => {
    if (!index || !submitted.trim()) return null;
    return searchByFormula(index, submitted, {
      ignore: new Set(ignoreH ? ["H"] : []),
      types,
      onePerMineral,
      limit: RESULT_LIMIT,
    });
  }, [index, submitted, ignoreH, types, onePerMineral]);

  const submit = (e) => {
    e.preventDefault();
    setSubmitted(formula);
  };

  const toggleType = (type) =>
    setTypes((prev) => {
      const next = new Set(prev);
      next.has(type) ? next.delete(type) : next.add(type);
      return next;
    });

  // A dataset of an IMA mineral (keyed by its 28-character mineral ID) opens
  // as its record. AMCSD phases that aren't IMA minerals (synthetics like
  // "Pyroxene-ideal", keyed by name) have no IMA mineral for ?UUID= to find,
  // so they open as their own formula.
  const calculatorHref = (m) => {
    const url = new URL(window.location.href);
    url.search = /^[0-9a-f]{28}$/.test(m.mineralId)
      ? `?UUID=${encodeURIComponent(m.recordUuid)}`
      : `?mineral=${encodeURIComponent(m.mineralName)}&formula=${encodeURIComponent(toAppSyntax(m.formula))}`;
    return url.toString();
  };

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
      <div style={{ maxWidth: 1200, margin: "0 auto" }}>
        <button type="button" onClick={onBack} style={backButtonStyle}>
          ← Calculator
        </button>
        <h1 style={{ fontSize: 24, fontWeight: 700, margin: "16px 0 6px" }}>Search by Chemistry</h1>
        <p style={{ fontSize: 13.5, color: COLORS.textMid, margin: "0 0 16px", lineHeight: 1.5, maxWidth: 820 }}>
          Enter a formula, e.g. <code>NaPb2(CO3)2(OH)</code> or <code>Na.96Ca.04Pb1.98(CO3)2(OH)</code>, to find the datasets with the
          closest chemistry. Lower misfit means a closer match.
        </p>

        <form onSubmit={submit} style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center" }}>
          <input
            type="text"
            value={formula}
            onChange={(e) => setFormula(e.target.value)}
            placeholder="Chemical formula, e.g. NaPb2(CO3)2(OH)"
            spellCheck={false}
            style={{
              flex: "1 1 360px",
              padding: "9px 12px",
              border: `1px solid ${COLORS.border}`,
              borderRadius: 8,
              fontSize: 15,
              fontFamily: COLORS.mono,
            }}
          />
          <button
            type="submit"
            style={{
              background: COLORS.accent,
              border: "none",
              color: "#ffffff",
              borderRadius: 8,
              padding: "10px 24px",
              fontSize: 14,
              fontWeight: 600,
              cursor: "pointer",
            }}
          >
            Search
          </button>
        </form>

        <div style={{ display: "flex", flexWrap: "wrap", gap: 18, margin: "12px 0 0" }}>
          <label style={checkboxLabel} title="Microprobe analyses don't measure H, and many formulas leave it out">
            <input type="checkbox" checked={ignoreH} onChange={(e) => setIgnoreH(e.target.checked)} />
            Leave out H
          </label>
          {Object.entries(DATASET_TYPES).map(([type, label]) => (
            <label key={type} style={checkboxLabel}>
              <input type="checkbox" checked={types.has(type)} onChange={() => toggleType(type)} />
              {label}
            </label>
          ))}
          <label style={checkboxLabel}>
            <input type="checkbox" checked={onePerMineral} onChange={(e) => setOnePerMineral(e.target.checked)} />
            Best dataset per mineral only
          </label>
        </div>

        <div style={{ marginTop: 20 }}>
          {loadError ? (
            <div style={{ color: COLORS.warn, fontSize: 14 }}>Couldn't load RRUFF data: {loadError}</div>
          ) : !index ? (
            <div style={{ fontSize: 14 }}>{status}</div>
          ) : !result ? (
            <div style={{ fontSize: 13, color: COLORS.textDim }}>
              {index.entries.length.toLocaleString()} datasets ready to search
              {index.unreadable > 0 && ` (${index.unreadable.toLocaleString()} more have a formula the calculator can't read)`}.
            </div>
          ) : result.error ? (
            <div style={{ color: COLORS.warn, fontSize: 14 }}>Couldn't read that formula: {result.error}</div>
          ) : (
            <Results result={result} calculatorHref={calculatorHref} idealById={index.idealById} typedFormula={submitted.trim()} />
          )}
        </div>
      </div>
    </div>
  );
}

// The calculator in a new tab, with the mineral's ideal formula and the typed
// one side by side (LandingPage's &compare=).
function compareHref(ideal, typedFormula) {
  const url = new URL(window.location.href);
  url.search =
    `?mineral=${encodeURIComponent(ideal.mineralName)}` +
    `&formula=${encodeURIComponent(ideal.valenceFormula)}` +
    `&compare=${encodeURIComponent(typedFormula)}`;
  return url.toString();
}

function Results({ result, calculatorHref, idealById, typedFormula }) {
  const { query, matches } = result;
  return (
    <>
      <div style={{ fontSize: 13.5, marginBottom: 12, lineHeight: 1.5 }}>
        <span style={{ color: COLORS.textMid }}>Your formula in atom %: </span>
        <span style={{ fontFamily: COLORS.mono }}>
          <VectorText vector={query.vector} />
        </span>
        {query.approximate && (
          <div style={{ color: COLORS.warn, fontSize: 12.5 }}>
            It has a range or shared site, so the middle of its two end-members is used.
          </div>
        )}
      </div>
      {matches.length === 0 ? (
        <div style={{ fontSize: 14 }}>No datasets of the chosen types.</div>
      ) : (
        <div style={{ overflowX: "auto", border: `1px solid ${COLORS.border}` }}>
          <table style={{ width: "100%", fontSize: 13.5, borderCollapse: "collapse" }}>
            <thead>
              <tr>
                <th style={{ ...th, textAlign: "right" }}>#</th>
                <th style={{ ...th, textAlign: "right" }} title="Square root of the summed squared differences, in atom %">
                  Misfit
                </th>
                <th style={th}>Mineral</th>
                <th style={th}>Ideal formula</th>
                <th style={th}>Dataset formula</th>
                <th style={th} title="Dataset minus your formula, in atom %">
                  Largest differences
                </th>
                <th style={th}>Dataset</th>
              </tr>
            </thead>
            <tbody>
              {matches.map((m, i) => (
                <tr key={m.recordUuid}>
                  <td style={{ ...td, textAlign: "right", color: COLORS.textDim }}>{i + 1}</td>
                  <td style={{ ...td, textAlign: "right", fontWeight: 600 }}>{m.misfit.toFixed(2)}</td>
                  <td style={{ ...td, fontFamily: "inherit" }}>
                    <a href={calculatorHref(m)} target="_blank" rel="noopener noreferrer" style={{ color: COLORS.accent }}>
                      {renderMineralName(m.mineralName)}
                    </a>
                    {m.alsoListedAs.length > 0 && (
                      <div style={{ fontSize: 12, color: COLORS.textMid }}>
                        also listed as{" "}
                        {m.alsoListedAs.map((name, k) => (
                          <span key={name}>
                            {k > 0 && ", "}
                            {renderMineralName(name)}
                          </span>
                        ))}
                      </div>
                    )}
                  </td>
                  <td style={{ ...td, overflowWrap: "anywhere", minWidth: 160 }}>
                    {idealById.get(m.mineralId) ? (
                      <>
                        {renderFormula(idealById.get(m.mineralId).valenceFormula)}
                        <div style={{ marginTop: 4, fontFamily: "inherit", fontSize: 12.5 }}>
                          <a
                            href={compareHref(idealById.get(m.mineralId), typedFormula)}
                            target="_blank"
                            rel="noopener noreferrer"
                            title="Open your formula next to this ideal formula in the calculator, in a new tab"
                            style={{ color: COLORS.accent }}
                          >
                            Compare with yours
                          </a>
                        </div>
                      </>
                    ) : (
                      <span style={{ color: COLORS.textDim, fontFamily: "inherit", fontSize: 12.5 }}>not an IMA mineral</span>
                    )}
                  </td>
                  <td style={{ ...td, overflowWrap: "anywhere", minWidth: 220 }}>
                    <FormulaText formula={m.formula} />
                    {m.approximate && (
                      <div style={{ fontSize: 11.5, color: COLORS.warn, fontFamily: "inherit" }}>range or shared site: middle used</div>
                    )}
                  </td>
                  <td style={{ ...td, fontSize: 12.5, whiteSpace: "nowrap" }}>{largestDifferences(query.vector, m.vector)}</td>
                  <td style={{ ...td, fontFamily: "inherit", fontSize: 12.5, color: COLORS.textMid }}>
                    <div style={{ color: COLORS.text }}>{datasetLabel(m)}</div>
                    {m.type !== "R" && m.reference}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
