import React, { useEffect, useMemo, useState } from "react";
import { COLORS, displayFormulaStr, backButtonStyle } from "./shared.jsx";
import { SummaryView, SummaryDetail, FormulaHeader } from "./SummaryView.jsx";
import { analyze, EXAMPLES, scaleFormulaStr } from "./MineralFormulaParser.jsx";
import { readScale, atomCounts } from "./scaleInput.js";
import { roundCounts } from "./chemistrySearch.js";
import { loadCitationsForMineral } from "./cellparamsLoader.js";
import { loadMineralForRecord } from "./mineralDataSources.js";
import {
  buildIdealRows,
  buildEmpiricalRows,
  collapseMatchingRows,
  dedupeCitationRows,
  averageCitationAtoms,
} from "./empiricalFormulaRows.js";

const amcButtonStyle = { ...backButtonStyle, padding: "4px 10px", fontSize: 11.5 };

// The first thing visitors see: the mineral's ideal formula (picked from the
// URL's "mineral"/"formula" params if present, otherwise EXAMPLES[0]) side
// by side with every published empirical formula for it — formerly a
// separate "Empirical Formulas" page (page 3), folded in here so there's one
// comparison table instead of a click-through to a second page. "Custom
// Formula" is the way into the full page-2 editor (name field, batch
// upload, etc.), carrying over the formula shown here.
// A query parameter, decoded by hand instead of with URLSearchParams: that
// turns every bare '+' into a space, and links don't always encode the name,
// so "?mineral=Ixiolite-(Fe2+)" came through as "Ixiolite-(Fe2 )". A '+'
// right after a digit is a valence sign and is kept (unless a "-" follows,
// as in "SO4+-+hydrotalcite"); any other bare '+' is still read as a space.
function getQueryParam(key) {
  for (const pair of window.location.search.slice(1).split("&")) {
    const eq = pair.indexOf("=");
    if (eq === -1 || pair.slice(0, eq) !== key) continue;
    const raw = pair.slice(eq + 1).replace(/(?<!\d)\+|\+(?=-)/g, " ");
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  return null;
}

export default function LandingPage({ onEdit, onSearch }) {
  // Links are either ?mineral=…&formula=…&ID=… (ID is the cellparams key
  // for the citations) or ?UUID=… alone, an ODR record (AMCSD, RRUFF sample
  // or IMA mineral, see RECORD_READERS in mineralDataSources.js) that gives both
  // formulas. The first wins when both are present. With the first,
  // &compare=… (the chemistry search's "Compare with yours" link) shows a
  // formula of the visitor's own next to the ideal one, in place of the
  // mineral's citations.
  const [urlName, urlFormula, urlMineralId, lookupUuid, compareFormula] = useMemo(() => {
    const mineral = getQueryParam("mineral");
    const formula = getQueryParam("formula");
    const id = getQueryParam("ID");
    if (mineral && formula) return [mineral, formula, id, null, getQueryParam("compare")];
    const uuid = getQueryParam("UUID");
    if (uuid) return [null, null, null, uuid, null];
    return [...EXAMPLES[0].split("\t"), null, null, null];
  }, []);

  // `undefined` = not resolved yet, as with `fetched` below.
  const [lookup, setLookup] = useState(undefined);
  const [lookupError, setLookupError] = useState(null);

  useEffect(() => {
    if (!lookupUuid) return;
    const controller = new AbortController();
    loadMineralForRecord(lookupUuid, { signal: controller.signal })
      .then(setLookup)
      .catch((e) => {
        if (!controller.signal.aborted) setLookupError(e.message);
      });
    return () => controller.abort();
  }, [lookupUuid]);

  const name = lookupUuid ? lookup?.name ?? null : urlName;
  const formulaInput = lookupUuid ? lookup?.formulaStr ?? null : urlFormula;
  const mineralId = lookupUuid ? null : urlMineralId;
  const isLoadingMineral = Boolean(lookupUuid) && lookup === undefined && !lookupError;

  const error = useMemo(() => {
    if (formulaInput === null) return null;
    try {
      analyze(`${name}\t${formulaInput}`);
      return null;
    } catch (e) {
      return e.message;
    }
  }, [name, formulaInput]);

  // The ideal formula as read on its own. When it has mixed-valence comma
  // sites, the rows used below fill them to the citations' average instead
  // (see idealRows).
  const baseIdealRows = useMemo(
    () => (error || formulaInput === null ? [] : buildIdealRows(name, formulaInput)),
    [error, name, formulaInput]
  );

  // `fetched`: `undefined` = not resolved yet; `null` = resolved, mineralId
  // has no cellparams records; an object = resolved with data. Both `null`
  // and "not yet fetched" used to share the same falsy state, so isLoading
  // could never tell "found nothing" apart from "still working" — a
  // mineralId with zero records spun on "Loading citation data…" forever.
  const [fetched, setFetched] = useState(undefined);
  const [fetchError, setFetchError] = useState(null);

  useEffect(() => {
    if (!mineralId) return;
    let cancelled = false;
    setFetched(undefined);
    setFetchError(null);
    loadCitationsForMineral(mineralId)
      .then((r) => {
        if (!cancelled) setFetched(r);
      })
      .catch((e) => {
        if (!cancelled) setFetchError(e.message);
      });
    return () => {
      cancelled = true;
    };
  }, [mineralId]);

  // The manual formula scale for an AMCSD record's formula, as a factor on
  // the automatic one (see amcFormulaScale in amcChemistry.js): ×2 divides
  // the unit cell by half as much. `null` = automatic. Only the formula
  // changes, never the weight percents.
  const [amcFactor, setAmcFactor] = useState(null);
  const [amcFactorInput, setAmcFactorInput] = useState("1");
  const [amcFactorError, setAmcFactorError] = useState(null);
  // The AMC scale info of the first citation that has one.
  const amcScale = lookupUuid ? lookup?.citations?.find((c) => c.amcScale)?.amcScale : null;
  // The automatic AMC formula can itself be rescaled to the ideal formula's
  // size (see buildEmpiricalRows), so ×1 means the formula as shown, not the
  // unit cell ÷ the automatic divisor.
  const amcShownFactor = useMemo(() => {
    const amcCitation = amcScale ? lookup.citations.find((c) => c.amcScale) : null;
    if (!amcCitation || isLoadingMineral) return 1;
    const built = buildEmpiricalRows(fetched?.mineralName ?? name, [amcCitation], baseIdealRows, formulaInput ?? "");
    return built.rows[0]?.scaledBy?.factor || 1;
  }, [amcScale, lookup, isLoadingMineral, fetched, name, baseIdealRows, formulaInput]);
  const amcDivisor = amcFactor && amcScale ? amcScale.divisor / (amcShownFactor * amcFactor) : null;
  const applyAmcFactor = () => {
    const s = amcFactorInput.trim();
    const frac = s.match(/^(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)$/);
    const factor = frac ? parseFloat(frac[1]) / parseFloat(frac[2]) : Number(s);
    if (!s || !Number.isFinite(factor) || factor <= 0) {
      setAmcFactorError(`"${amcFactorInput}" isn't a positive number (e.g. 2, 0.5 or 1/2).`);
      return;
    }
    setAmcFactorError(null);
    setAmcFactor(factor === 1 ? null : factor);
    setOpenColumnIndex(null);
  };

  // A compared formula (&compare=, from the chemistry search) comes already
  // written at this mineral's size, so it isn't rescaled automatically; the
  // Scale box rescales it by hand (see readScale). &total= is what the
  // searched weight percents added up to: the formula's weight percents are
  // those rescaled to 100 %. &addedO= is the weight % of O the oxide search
  // added to them for this mineral (see searchByOxides).
  const compareTotal = useMemo(() => (compareFormula ? Number(getQueryParam("total")) || null : null), [compareFormula]);
  const compareAddedO = useMemo(() => (compareFormula ? Number(getQueryParam("addedO")) || 0 : 0), [compareFormula]);
  const compareSum = compareTotal && Number((compareTotal + compareAddedO).toFixed(2));
  const compareLabel = compareTotal
    ? "Your analysis" +
      (compareAddedO ? `, with ${compareAddedO}% O added` : "") +
      (Math.abs(compareSum - 100) >= 0.02 ? `, weight % rescaled to 100% from ${compareSum}%` : "")
    : "Your formula";
  const [compareScale, setCompareScale] = useState(null);
  const [compareScaleInput, setCompareScaleInput] = useState("");
  const [compareScaleError, setCompareScaleError] = useState(null);
  const shownCompareFormula = useMemo(() => {
    if (!compareFormula || !compareScale) return compareFormula;
    try {
      return roundCounts(scaleFormulaStr(compareFormula, compareScale));
    } catch {
      return compareFormula;
    }
  }, [compareFormula, compareScale]);
  const applyCompareScale = () => {
    let counts = new Map();
    try {
      counts = atomCounts(analyze(`x\t${shownCompareFormula}`));
    } catch {
      // read as a plain number only
    }
    const { factor, error } = readScale(compareScaleInput, counts);
    if (error) {
      setCompareScaleError(error);
      return;
    }
    setCompareScaleError(null);
    const next = (compareScale || 1) * factor;
    setCompareScale(Math.abs(next - 1) < 1e-12 ? null : next);
    setOpenColumnIndex(null);
  };

  // A ?UUID= link's citations come from its record.
  // A compared formula is read as is, like a measured analysis: scaled to
  // the ideal formula's size, but no H or other element added.
  const citations = useMemo(() => {
    if (compareFormula) return [{ formula: shownCompareFormula, cell: null, citation: compareLabel, readAsIs: true, keepScale: true }];
    if (!lookupUuid) return fetched?.citations || [];
    const list = lookup?.citations || [];
    if (!amcDivisor) return list;
    return list.map((c) => (c.amcScale ? c.amcScale.withDivisor(amcDivisor) || c : c));
  }, [lookupUuid, lookup, fetched, amcDivisor, compareFormula, shownCompareFormula, compareLabel]);
  // Waits for the ?UUID= lookup, since the ideal formula guides how
  // citations are read.
  // citationErrors: the citations whose formula couldn't be read, reported
  // above the table so a bad formula isn't silently missing from it. The
  // same citation and formula listed twice in the data is reported once.
  // A modified ideal formula's comma sites are filled to the average of the
  // citations (read against the formula as first filled), so it's the
  // charge-balanced formula closest to what was actually measured.
  const { idealRows, empiricalRows: builtRows } = useMemo(() => {
    if (isLoadingMineral) return { idealRows: baseIdealRows, empiricalRows: { rows: [], errors: [] } };
    const mineralName = fetched?.mineralName ?? name;
    const base = buildEmpiricalRows(mineralName, citations, baseIdealRows, formulaInput ?? "");
    const average = baseIdealRows[0]?.result?.isModifiedIdeal ? averageCitationAtoms(base.rows) : null;
    const filled = average ? buildIdealRows(name, formulaInput, average) : null;
    if (!filled?.[0]?.siteAverageCount) return { idealRows: baseIdealRows, empiricalRows: base };
    return {
      idealRows: filled,
      empiricalRows: buildEmpiricalRows(mineralName, citations, filled, formulaInput ?? ""),
    };
  }, [isLoadingMineral, fetched, name, citations, baseIdealRows, formulaInput]);
  const { rows: empiricalRows, errors: citationErrors } = useMemo(() => {
    const built = builtRows;
    const seen = new Set();
    const errors = built.errors.filter((e) => {
      const key = `${e.citation}\n${e.formula}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    // A compared formula (the chemistry search's) is the visitor's own, not
    // a citation of this mineral, so it isn't flagged for the elements of
    // the ideal formula it doesn't have.
    const rows = compareFormula ? built.rows.map((r) => ({ ...r, missingElements: [] })) : built.rows;
    return { rows, errors };
  }, [builtRows, compareFormula]);
  const isLoadingCitations = Boolean(mineralId) && fetched === undefined && !fetchError;

  // Ideal formula column(s) first, citation columns after. Never deduped
  // against each other here: the ideal formula should always hold columns
  // (1)/(2) regardless of whether some citation happens to report the same
  // composition — collapsing rows with matching weights (see below) is a
  // separate, user-controlled step.
  const rows = useMemo(() => [...idealRows, ...empiricalRows], [idealRows, empiricalRows]);

  // Unchecked by default for a mineral's citation list: a citation frequently
  // just re-reports the mineral's own ideal formula (or another citation's),
  // and with many columns the variations are what matter, so hide the
  // resulting duplicate-weight columns unless asked to see them all — see
  // collapseMatchingRows, which keeps whichever column comes first (the
  // ideal one, when there's a match against it). Checked by default for a
  // RRUFF sample/microprobe or AMCSD record link: there the user came to see
  // that one sample's results, so its column stays even when it's identical
  // to the ideal formula. `null` = the user hasn't touched the checkbox yet.
  const [showMatchingOverride, setShowMatchingWeights] = useState(null);
  // A compared formula's column stays too, even when it matches the ideal.
  const showMatchingWeights =
    showMatchingOverride ?? Boolean(compareFormula || (lookupUuid && lookup?.showsMatchingColumns));
  // Checked shows every citation, even ones whose weights match each other.
  // Unchecked first collapses duplicate citations to the oldest one (see
  // dedupeCitationRows, which prefers a citation with AMC label valences),
  // then drops any column that matches an earlier one.
  const collapsedRows = useMemo(
    () => collapseMatchingRows([...idealRows, ...dedupeCitationRows(empiricalRows)]),
    [idealRows, empiricalRows]
  );
  const displayedRows = showMatchingWeights ? rows : collapsedRows;
  // The checkbox is only shown when it changes something: when unchecking
  // it would actually hide a column.
  const hiddenCount = rows.length - collapsedRows.length;
  const hasMatchingColumns = hiddenCount > 0;
  // The AMC formula's column number, as the footnotes show it ("(2)").
  const amcColumn = displayedRows.findIndex((r) => r.fromAmcFile) + 1 || null;

  const [openColumnIndex, setOpenColumnIndex] = useState(null);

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
      {/* Wider than the old 780 — the table now grows with the number of
          citation formulas (see SummaryView's tableWidth), so the page
          itself needs the room instead of forcing an early squeeze. */}
      <div style={{ maxWidth: 1200, margin: "0 auto" }}>
        <div style={{ marginBottom: 22 }}>
          <h1 style={{ fontSize: 24, fontWeight: 700, margin: 0, paddingBottom: 8 }}>
            Formula Weights
          </h1>
        </div>

        {isLoadingMineral && (
          <div style={{ marginBottom: 18, fontSize: 14, color: COLORS.text }}>Loading mineral…</div>
        )}
        {lookupError && (
          <div
            style={{
              marginBottom: 18,
              padding: "12px 14px",
              borderRadius: 8,
              background: "#fbeee5",
              border: `1px solid ${COLORS.warn}`,
              color: COLORS.warn,
              fontSize: 13.5,
              fontFamily: COLORS.mono,
            }}
          >
            Couldn't load the mineral for record {lookupUuid}: {lookupError}
          </div>
        )}

        {/* An ideal formula that fails to parse only means there's no ideal
            dataset to lead the table with (idealRows is already empty in
            that case, see above) — it shouldn't block whatever empirical
            rows did come in, so this notice sits above the table rather than
            replacing it. Hidden on a detail view. */}
        {error && openColumnIndex === null && (
          <div style={{ marginBottom: rows.length > 0 ? 18 : 0 }}>
            <FormulaHeader title={name} formulaStr={formulaInput} />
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
              Couldn't compute an ideal formula dataset: {error}
            </div>
          </div>
        )}

        {citationErrors.length > 0 && openColumnIndex === null && (
          <div
            style={{
              marginBottom: 18,
              padding: "12px 14px",
              borderRadius: 8,
              background: "#fbeee5",
              border: `1px solid ${COLORS.warn}`,
              color: COLORS.warn,
              fontSize: 13.5,
            }}
          >
            {citationErrors.map((e, i) => (
              <div key={i} style={i > 0 ? { marginTop: 10, paddingTop: 10, borderTop: `1px solid ${COLORS.warn}55` } : undefined}>
                <CitationError {...e} />
              </div>
            ))}
          </div>
        )}

        {openColumnIndex !== null ? (
          <SummaryDetail
            result={displayedRows[openColumnIndex].result}
            row={displayedRows[openColumnIndex]}
            onBack={() => setOpenColumnIndex(null)}
          />
        ) : rows.length > 0 ? (
          <>
            {(hasMatchingColumns || amcScale || compareFormula) && (
            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                alignItems: "center",
                justifyContent: "flex-end",
                gap: "6px 18px",
                marginBottom: 10,
                fontSize: 12.5,
                color: COLORS.textDim,
              }}
            >
            {amcScale && (
              <span
                style={{ display: "flex", alignItems: "center", gap: 6 }}
                title={`Multiplies every subscript in the AMC file's formula${amcColumn ? `, column ${amcColumn}` : ""}, by this number (e.g. 2, 0.5 or 1/2). Weight percents don't change.`}
              >
                Scale{amcColumn ? ` column (${amcColumn})` : " AMC formula"} ×
                <input
                  value={amcFactorInput}
                  onChange={(e) => setAmcFactorInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") applyAmcFactor();
                  }}
                  aria-label="AMC formula scale factor"
                  style={{ width: 44, fontSize: 12.5, padding: "3px 5px", fontFamily: COLORS.mono }}
                />
                <button type="button" onClick={applyAmcFactor} style={amcButtonStyle}>
                  Scale formula
                </button>
                {amcFactor && (
                  <button
                    type="button"
                    onClick={() => {
                      setAmcFactor(null);
                      setAmcFactorInput("1");
                      setAmcFactorError(null);
                      setOpenColumnIndex(null);
                    }}
                    title="Puts the formula back the way it was before scaling"
                    style={amcButtonStyle}
                  >
                    Reset
                  </button>
                )}
                {amcFactorError && <span style={{ color: COLORS.warn }}>{amcFactorError}</span>}
              </span>
            )}
            {compareFormula && (
              <span
                style={{ display: "flex", alignItems: "center", gap: 6, color: COLORS.textMid }}
                title="Multiplies every subscript of your formula: by a number (2, 1/2, 15/(8.531+5.755)), so an element has a count (S=6), or so the atoms add up to a total (total=15). Weight percents don't change."
              >
                Scale your formula
                <input
                  value={compareScaleInput}
                  onChange={(e) => setCompareScaleInput(e.target.value)}
                  onFocus={(e) => e.target.select()}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") applyCompareScale();
                  }}
                  placeholder="2, S=6, total=15"
                  aria-label="Scale for your formula"
                  style={{ width: 130, fontSize: 12.5, padding: "4px 6px", fontFamily: COLORS.mono, color: COLORS.text }}
                />
                <button type="button" onClick={applyCompareScale} style={amcButtonStyle}>
                  Scale formula
                </button>
                {compareScale && (
                  <button
                    type="button"
                    onClick={() => {
                      setCompareScale(null);
                      setCompareScaleInput("");
                      setCompareScaleError(null);
                      setOpenColumnIndex(null);
                    }}
                    title="Puts your formula back the way it was before scaling"
                    style={amcButtonStyle}
                  >
                    Reset
                  </button>
                )}
                {compareScaleError && <span style={{ color: COLORS.warn }}>{compareScaleError}</span>}
              </span>
            )}
            {hasMatchingColumns && (
              <label
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                  cursor: "pointer",
                }}
                title="Datasets whose weight percents are the same as a dataset already in the table"
              >
                <input
                  type="checkbox"
                  checked={showMatchingWeights}
                  onChange={(e) => {
                    setShowMatchingWeights(e.target.checked);
                    setOpenColumnIndex(null);
                  }}
                />
                {/* The count says how many columns the box adds or removes,
                    so it's clear datasets really were left out. */}
                Show {hiddenCount} duplicate dataset{hiddenCount === 1 ? "" : "s"}
              </label>
            )}
            </div>
            )}
            <SummaryView
              title={name ?? fetched?.mineralName}
              formulaStr={displayFormulaStr(displayedRows[0].result)}
              rows={displayedRows}
              onSelect={setOpenColumnIndex}
            />
            {isLoadingCitations && (
              <div style={{ marginTop: 10, fontSize: 12.5, color: COLORS.textDim, textAlign: "center" }}>
                Loading citation data…
              </div>
            )}
            {fetchError && (
              <div style={{ marginTop: 10, fontSize: 12.5, color: COLORS.warn, textAlign: "center" }}>
                Couldn't load citation data: {fetchError}
              </div>
            )}
          </>
        ) : (
          isLoadingCitations && (
            <div style={{ fontSize: 14, color: COLORS.text }}>Loading citation data…</div>
          )
        )}

        {(formulaInput !== null || displayedRows.length > 0) && (
        <div style={{ marginTop: 28, display: "flex", justifyContent: "flex-end", alignItems: "center", gap: 12 }}>
          <button
            type="button"
            onClick={onSearch}
            style={{
              background: "none",
              border: "none",
              padding: 0,
              color: COLORS.accent,
              textDecoration: "underline",
              fontSize: 14,
              fontWeight: 600,
              cursor: "pointer",
            }}
          >
            Search by Chemistry
          </button>
          <button
            // From a detail view, start the custom formula off the formula
            // being viewed (e.g. a citation's empirical one), not the ideal
            // formula from the URL. A record with no ideal formula starts it
            // off its own.
            onClick={() => {
              const row = displayedRows[openColumnIndex ?? (formulaInput === null ? 0 : -1)];
              if (row) onEdit(name, displayFormulaStr(row.result), row.valenceBounds);
              else onEdit(name, formulaInput);
            }}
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
            Custom Formula
          </button>
        </div>
        )}
      </div>
    </div>
  );
}

// One unreadable citation formula: which citation, its formula as written
// (with the bad bracket highlighted when that's the problem), and why it
// couldn't be read. A bracket problem is described in plain words; any
// other parser error is shown as is.
function CitationError({ citation, formula, error, bracketProblem }) {
  const source = citation ? `the ${/^R\d{6}/i.test(citation.trim()) ? "RRUFF " : ""}formula for ${citation}` : "a citation's formula";
  return (
    <div style={{ margin: "4px 0" }}>
      <div>Couldn't read {source}, so it's left out of the table:</div>
      <div style={{ fontFamily: COLORS.mono, margin: "6px 0", color: COLORS.text, wordBreak: "break-all" }}>
        {bracketProblem ? (
          <>
            {formula.slice(0, bracketProblem.index)}
            <mark style={{ background: COLORS.warn, color: "#fff", padding: "0 2px", borderRadius: 2 }}>
              {formula[bracketProblem.index]}
            </mark>
            {formula.slice(bracketProblem.index + 1)}
          </>
        ) : (
          formula
        )}
      </div>
      <div>
        {bracketProblem
          ? `The parentheses or brackets don't match. ${bracketProblem.message}`
          : error}
      </div>
    </div>
  );
}
