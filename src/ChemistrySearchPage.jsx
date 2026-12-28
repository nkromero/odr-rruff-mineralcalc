import React, { useEffect, useMemo, useState } from "react";
import { COLORS, tdStyle, backButtonStyle, renderFormula, renderMineralName } from "./shared.jsx";
import { loadAllCellparamsRecords, loadImaMineralList } from "./cellparamsLoader.js";
import { rruffSampleSearchUrl, cellParamSearchUrl, amcsdSearchUrl } from "./amcsd/searchLink.js";
import { loadOdrRecord, getRecordField } from "./mineralDataSources.js";
import { buildSearchIndex, searchByFormula, searchByWeights, searchByOxides, fitToFormula, toAppSyntax, DATASET_TYPES, HYDROGEN } from "./chemistrySearch.js";

// Reverse chemistry search, opened from the calculator's "Search by
// Chemistry" link as a view of its own (like Custom Formula, no new page or
// URL): type a formula, element or oxide weight percents, get the datasets whose
// chemistry is closest by least squares on the atom-fraction or
// weight-fraction vector (see chemistrySearch.js). The datasets are RRUFF's cellparams
// records, the same ones the metrics page counts; each result opens in the
// calculator with ?UUID=.

const RESULT_LIMIT = 50;

// The three kinds of search, with what the page says for each.
const MODES = {
  formula: {
    label: "Formula",
    unit: "atom %",
    search: searchByFormula,
    placeholder: "Chemical formula, e.g. NaPb2(CO3)2(OH)",
    intro: (
      <>
        Enter a formula, e.g. <code>NaPb2(CO3)2(OH)</code>, to find the datasets with the closest chemistry. Lower misfit is a closer match.
      </>
    ),
  },
  weights: {
    label: "Element weight %",
    unit: "weight %",
    search: searchByWeights,
    placeholder: "Element weight %, e.g. Na 4.00, Pb 72.14, C 4.18, O 19.50, H 0.18",
    intro: (
      <>
        Enter element weight %, e.g. <code>Na 4.00, Pb 72.14, C 4.18, O 19.50, H 0.18</code>, to find the datasets with the closest
        chemistry. Lower misfit is a closer match.
      </>
    ),
  },
  oxides: {
    label: "Oxide weight %",
    unit: "element weight %",
    search: searchByOxides,
    placeholder: "Oxide weight %, e.g. SiO2 55.49, MgO 18.61, CaO 25.90",
    intro: (
      <>
        Enter oxide weight %, e.g. <code>SiO2 55.49, MgO 18.61, CaO 25.90</code>, to find the datasets with the closest chemistry. Enter F,
        Cl and S as elements. Lower misfit is a closer match.
      </>
    ),
  },
};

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
    .filter(([symbol, x]) => symbol !== "Other" || x >= 0.00005)
    .sort((a, b) => b[1] - a[1])
    .map(([symbol, x]) => `${symbol} ${pct(x)}`)
    .join(" · ");
}

// The elements that differ most between the dataset and the query, in atom
// or weight percent: "+2.10 Fe · −2.05 Mg" (dataset minus query).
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

export default function ChemistrySearchPage({ onBack }) {
  const [index, setIndex] = useState(null);
  const [status, setStatus] = useState("Loading RRUFF data…");
  const [loadError, setLoadError] = useState(null);

  const [mode, setMode] = useState("formula");
  // What's typed in each mode's box, and the search last run: { mode, text }.
  const [typed, setTyped] = useState({ formula: "", weights: "", oxides: "" });
  const [submitted, setSubmitted] = useState(null);
  const [ignoreH, setIgnoreH] = useState(true);
  const [types, setTypes] = useState(() => new Set(Object.keys(DATASET_TYPES)));
  const [onePerMineral, setOnePerMineral] = useState(false);
  const [rescale, setRescale] = useState(false);
  const [onlyEntered, setOnlyEntered] = useState(false);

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
    if (!index || !submitted?.text.trim()) return null;
    return MODES[submitted.mode].search(index, submitted.text, {
      ignore: new Set(ignoreH ? HYDROGEN : []),
      types,
      onePerMineral,
      rescale,
      onlyEntered,
      limit: RESULT_LIMIT,
    });
  }, [index, submitted, ignoreH, types, onePerMineral, rescale, onlyEntered]);

  const submit = (e) => {
    e.preventDefault();
    setSubmitted({ mode, text: typed[mode] });
  };

  // Switching modes shows that mode's last search, if any.
  const switchMode = (next) => {
    setMode(next);
    setSubmitted(typed[next].trim() ? { mode: next, text: typed[next] } : null);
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
        <div role="tablist" style={{ display: "flex", gap: 6, margin: "4px 0 12px" }}>
          {Object.entries(MODES).map(([key, { label }]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={mode === key}
              onClick={() => switchMode(key)}
              style={{
                background: mode === key ? COLORS.accent : "transparent",
                color: mode === key ? "#ffffff" : COLORS.accent,
                border: `1px solid ${COLORS.accent}`,
                borderRadius: 999,
                padding: "5px 14px",
                fontSize: 13.5,
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              {label}
            </button>
          ))}
        </div>
        <p style={{ fontSize: 13.5, color: COLORS.textMid, margin: "0 0 16px", lineHeight: 1.5, maxWidth: 820 }}>{MODES[mode].intro}</p>

        <form onSubmit={submit} style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center" }}>
          <input
            type="text"
            value={typed[mode]}
            onChange={(e) => setTyped({ ...typed, [mode]: e.target.value })}
            placeholder={MODES[mode].placeholder}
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
          <label style={checkboxLabel} title="Microprobe analyses don't measure H (or deuterium), and many formulas leave it out">
            <input type="checkbox" checked={ignoreH} onChange={(e) => setIgnoreH(e.target.checked)} />
            Leave out H
          </label>
          {Object.entries(DATASET_TYPES).map(([type, label]) => (
            <label key={type} style={checkboxLabel}>
              <input type="checkbox" checked={types.has(type)} onChange={() => toggleType(type)} />
              {label}
            </label>
          ))}
          {mode !== "formula" && (
            <label style={checkboxLabel} title="Scale your weight percents to add up to 100%, for an analysis where every element was measured">
              <input type="checkbox" checked={rescale} onChange={(e) => setRescale(e.target.checked)} />
              Rescale to 100%
            </label>
          )}
          <label style={checkboxLabel}>
            <input type="checkbox" checked={onePerMineral} onChange={(e) => setOnePerMineral(e.target.checked)} />
            Best dataset per mineral only
          </label>
          <label style={checkboxLabel} title="Leave out datasets that have an element you didn't enter">
            <input type="checkbox" checked={onlyEntered} onChange={(e) => setOnlyEntered(e.target.checked)} />
            Only datasets with no elements I didn't enter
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
            <div style={{ color: COLORS.warn, fontSize: 14 }}>
              Couldn't read that {submitted.mode === "formula" ? "formula" : "analysis"}: {result.error}
            </div>
          ) : (
            <Results
              result={result}
              mode={submitted.mode}
              rescaled={rescale}
              ignore={new Set(ignoreH ? HYDROGEN : [])}
              calculatorHref={calculatorHref}
              idealById={index.idealById}
              typedFormula={result.query.formula}
            />
          )}
        </div>
      </div>
    </div>
  );
}

// The calculator in a new tab, with the mineral's ideal formula and the typed
// one side by side (LandingPage's &compare=).
// `formula` is the search's chemistry as this mineral's formula (see
// fitToFormula); `total`, for weight percents, what they added up to, and
// `addedOxygen`, for oxides, the weight % of O added for this match.
function compareHref(ideal, formula, total, addedOxygen = 0) {
  const url = new URL(window.location.href);
  url.search =
    `?mineral=${encodeURIComponent(ideal.mineralName)}` +
    `&formula=${encodeURIComponent(ideal.valenceFormula)}` +
    `&compare=${encodeURIComponent(formula)}` +
    (total != null && Math.abs(total - 100) >= 0.005 ? `&total=${Number(total.toFixed(2))}` : "") +
    (addedOxygen >= 0.005 ? `&addedO=${Number(addedOxygen.toFixed(2))}` : "");
  return url.toString();
}

// AMCSD codes already looked up, by record UUID.
const amcsdCodes = new Map();

// A dataset's record on the site, in a new tab, as the calculator's citations
// link theirs: a RRUFF sample's RRUFF Samples search, a journal record's
// Chemistry & Cell Parameters search, and an AMCSD record's AMCSD search. The
// search data has no AMCSD code, so that one is read from the ODR record on
// click (the tab opens first so it isn't blocked as a popup).
function DatasetLink({ m }) {
  const [error, setError] = useState(null);
  const [code, setCode] = useState(() => amcsdCodes.get(m.recordUuid) || null);
  const label = datasetLabel(m);
  const href =
    m.type === "R" && m.rruffId
      ? rruffSampleSearchUrl(m.rruffId)
      : m.type === "J" && m.cellParamId
        ? cellParamSearchUrl(m.cellParamId)
        : m.type === "A" && code
          ? amcsdSearchUrl(code)
          : null;
  const title = {
    R: "Open this RRUFF sample in a new tab",
    J: "Open this record in the RRUFF Chemistry & Cell Parameters search, in a new tab",
    A: "Open this record in the AMCSD search, in a new tab",
  }[m.type];
  const openAmcsd = async (e) => {
    e.preventDefault();
    setError(null);
    const tab = window.open("", "_blank");
    try {
      const record = await loadOdrRecord(m.recordUuid);
      const found = getRecordField(record, "database_code_amcsd")?.trim();
      if (!found) throw new Error("The record has no AMCSD code.");
      amcsdCodes.set(m.recordUuid, found);
      setCode(found);
      if (tab) {
        tab.opener = null;
        tab.location.href = new URL(amcsdSearchUrl(found), window.location.origin).toString();
      }
    } catch (err) {
      tab?.close();
      setError(err.message || String(err));
    }
  };
  if (!href && !(m.type === "A" && m.recordUuid)) return label;
  return (
    <>
      <a
        href={href || "#"}
        onClick={href ? undefined : openAmcsd}
        target="_blank"
        rel="noopener noreferrer"
        title={title}
        style={{ color: COLORS.accent }}
      >
        {label}
      </a>
      {error && <div style={{ fontSize: 11.5, color: COLORS.warn }}>Couldn't open it: {error}</div>}
    </>
  );
}

function Results({ result, mode, rescaled, ignore, calculatorHref, idealById, typedFormula }) {
  const { query, matches } = result;
  // The search's chemistry as each match's formula: the IMA ideal formula,
  // or the dataset's own when it isn't an IMA mineral.
  const fitted = (m) => fitToFormula(m.atoms || query.atoms, idealById.get(m.mineralId)?.valenceFormula || m.formula, ignore);
  const unit = MODES[mode].unit;
  return (
    <>
      <div style={{ fontSize: 13.5, marginBottom: 12, lineHeight: 1.5 }}>
        <span style={{ color: COLORS.textMid }}>{mode === "formula" ? "Your formula" : "Your analysis"} in {unit}: </span>
        <span style={{ fontFamily: COLORS.mono }}>
          <VectorText vector={query.vector} />
        </span>
        {mode !== "formula" && (query.total > 100.005 || (rescaled && Math.abs(query.total - 100) >= 0.005)) && (
          <span style={{ color: COLORS.textMid }}> (entered total {query.total.toFixed(2)}%, rescaled to 100%)</span>
        )}
        {mode === "weights" && query.other >= 0.00005 && (
          <div style={{ color: COLORS.textMid, fontSize: 12.5 }}>
            Other is the {pct(query.other)}% missing from your total, taken as elements you didn't enter. Enter 0 for an element that isn't
            there.
          </div>
        )}
        {mode === "oxides" && query.other >= 0.00005 && (
          <div style={{ color: COLORS.textMid, fontSize: 12.5 }}>
            Other is the {pct(query.other)}% missing from your total, taken as extra O (e.g. unmeasured H2O) or elements you didn't enter.
          </div>
        )}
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
                <th style={{ ...th, textAlign: "right" }} title={`Square root of the summed squared differences, in ${unit}`}>
                  Misfit
                </th>
                <th style={th}>Mineral</th>
                <th style={th}>Ideal formula</th>
                <th style={th}>Dataset formula</th>
                <th
                  style={th}
                  title="Your chemistry written as this mineral's formula: scaled so its atoms add up to the formula's atoms of the same elements, with any other element next to the one it most likely substitutes for"
                >
                  {mode === "formula" ? "Yours" : "Your analysis"} as this formula
                </th>
                <th style={th}>Dataset</th>
              </tr>
            </thead>
            <tbody>
              {matches.map((m, i) => {
                const fit = fitted(m);
                return (
                <tr key={m.recordUuid}>
                  <td style={{ ...td, textAlign: "right", color: COLORS.textDim }}>{i + 1}</td>
                  <td
                    style={{ ...td, textAlign: "right", fontWeight: 600 }}
                    title={`Largest differences, dataset minus yours, in ${unit}: ${largestDifferences(m.queryVector || query.vector, m.vector)}`}
                  >
                    {m.misfit.toFixed(2)}
                  </td>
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
                            href={compareHref(
                              idealById.get(m.mineralId),
                              fit?.formula || typedFormula,
                              mode !== "formula" && !rescaled ? query.total : null,
                                100 * (m.addedOxygen || 0)
                            )}
                            target="_blank"
                            rel="noopener noreferrer"
                            title={`Open your ${mode === "formula" ? "formula" : "analysis, as a formula,"} next to this ideal formula in the calculator, in a new tab`}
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
                  <td style={{ ...td, overflowWrap: "anywhere", minWidth: 200 }}>
                    {fit ? (
                      <>
                        {renderFormula(fit.formula)}
                        <div style={{ fontSize: 11.5, color: COLORS.textMid, fontFamily: "inherit" }}>
                          {Number(fit.total.toFixed(3))} atoms, as the formula's {fit.shared.join(", ")}
                        </div>
                      </>
                    ) : (
                      <span style={{ color: COLORS.textDim, fontFamily: "inherit", fontSize: 12.5 }}>no elements in common</span>
                    )}
                    {m.addedOxygen >= 0.00005 && (
                      <div
                        style={{ fontSize: 11.5, color: COLORS.textMid, fontFamily: "inherit" }}
                        title="Part of what your oxides don't add up to, taken as O because it fits this dataset best"
                      >
                        with {pct(m.addedOxygen)}% O added
                      </div>
                    )}
                    {m.notEntered.length > 0 && (
                      <div style={{ fontSize: 11.5, color: COLORS.warn, fontFamily: "inherit" }} title="This dataset has elements you didn't enter">
                        Has {m.notEntered.join(", ")}, not entered
                      </div>
                    )}
                  </td>
                  <td style={{ ...td, fontFamily: "inherit", fontSize: 12.5, color: COLORS.textMid }}>
                    <div style={{ color: COLORS.text }}>
                      <DatasetLink m={m} />
                    </div>
                    {m.type !== "R" && m.reference}
                  </td>
                </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
