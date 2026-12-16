// Loads RRUFF's own cellparams_data.js / cellparams_data_update.js scripts
// directly from the same origin the plugin is embedded on, and reads one
// mineral's records out of the `cellparams` global those scripts populate —
// same field layout as scripts/lookup-cellparams.mjs, which parses the same
// files offline. Because this is same-origin (confirmed: the IMA Mineral
// List page and this plugin run on the same domain), there's no CORS
// concern and no server hop to build; the browser's own HTTP cache absorbs
// repeat loads, since a visitor arriving via that page's button typically
// already fetched these exact scripts moments earlier.
const CELLPARAMS_SCRIPT_URLS = [
  "/odr_rruff/uploads/IMA/cellparams_data.js",
  "/odr_rruff/uploads/IMA/cellparams_data_update.js",
];

const FIELDS = [
  "recordType", "id", "mineralName", "idealFormula", "empiricalFormula",
  "a", "b", "c", "alpha", "beta", "gamma", "volume", "temperature", "pressure",
  "z", "pointGroup", "spaceGroup", "latticeType", "referenceB64", "downloadUrl",
  "extra", "localityB64",
];

let loadPromise = null;

// cellparams_data.js and cellparams_data_update.js assume three globals
// already exist — on rruff.net itself, ima-mineral-list-public.js declares
// them (as `let ... = [];`) before ever loading these data scripts, which
// only do bare `identifier['key'] = ...`/`= 'true'`, no declarations of
// their own. Confirmed by grepping the actual file for every bare
// bracket-assignment target: cellparams, rruff_record_exists, and
// amcsd_record_exists — miss even one and the data script throws a
// ReferenceError partway through and silently stops executing every line
// after it (verified: without amcsd_record_exists pre-declared, only 3 of
// Abellaite's 6 records loaded, and everything past that point in the
// 32k-line file never ran). Since this plugin doesn't load that script,
// all three have to be created here first, as real `window` properties so
// the plain (non-module) data scripts' unqualified references resolve to
// them.
function ensureGlobalsInitialized() {
  window.cellparams = window.cellparams || {};
  window.rruff_record_exists = window.rruff_record_exists || {};
  window.amcsd_record_exists = window.amcsd_record_exists || {};
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = src;
    script.onload = resolve;
    script.onerror = () => reject(new Error(`Failed to load ${src}`));
    document.head.appendChild(script);
  });
}

// Loads both scripts once per page session; later calls reuse the same
// promise instead of re-injecting the <script> tags.
function ensureCellparamsLoaded() {
  if (!loadPromise) {
    ensureGlobalsInitialized();
    loadPromise = (async () => {
      for (const url of CELLPARAMS_SCRIPT_URLS) {
        await loadScript(url);
      }
    })();
  }
  return loadPromise;
}

// atob() only undoes the base64 encoding — it hands back one byte per
// character (Latin-1), but the underlying text is UTF-8, so any multi-byte
// character (ü, é, ñ, ...) comes out as mojibake (e.g. "für" -> "fÃ¼r").
// Re-decoding those raw bytes as UTF-8 gives the real text back, matching
// what Node's Buffer.from(s, "base64").toString("utf8") already does in
// scripts/lookup-cellparams.mjs.
function decodeB64(s) {
  if (!s) return "";
  try {
    const bytes = Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
    return new TextDecoder("utf-8").decode(bytes);
  } catch {
    return s;
  }
}

function parseRecord(raw) {
  const parts = raw.split("|");
  const record = {};
  FIELDS.forEach((name, i) => {
    record[name] = parts[i] ?? "";
  });
  record.reference = decodeB64(record.referenceB64);
  return record;
}

// Resolves to { mineralName, citations } for the given RRUFF cellparams
// outer hash key (see scripts/lookup-cellparams.mjs), or null if that key
// has no records in either script. `citations` is already in the
// {formula, cell, citation} shape empiricalFormulaRows.js's
// buildEmpiricalRows expects.
export async function loadCitationsForMineral(mineralId) {
  await ensureCellparamsLoaded();
  const group = window.cellparams && window.cellparams[mineralId];
  if (!group) return null;

  const records = Object.values(group).map(parseRecord);
  const citations = records
    .map((record) => ({
      // RRUFF's raw cellparams data uses "*" as its hydrate separator
      // (e.g. "Ca(CO3)*H2O"); the formula formatter only recognizes the
      // middle dot "·", so normalize here before it reaches downstream code.
      formula: record.empiricalFormula.replace(/\*/g, "·"),
      cell: {
        a: parseFloat(record.a),
        b: parseFloat(record.b),
        c: parseFloat(record.c),
        alpha: parseFloat(record.alpha),
        beta: parseFloat(record.beta),
        gamma: parseFloat(record.gamma),
      },
      citation: record.reference,
      // A journal ("J") record's id is its Cell Parameter ID, linked after
      // the citation.
      cellParamId: record.recordType === "J" && record.id ? record.id : null,
    }))
    .filter((row) => row.formula);

  return { mineralName: records[0]?.mineralName || "", citations };
}

// Every record in both scripts, as parseRecord's fields plus `mineralId`
// (the outer hash key) and `recordUuid` (the inner one, the dataset's ODR
// record, which the calculator opens with ?UUID=) — what the metrics page
// counts over and the chemistry search searches.
export async function loadAllCellparamsRecords() {
  await ensureCellparamsLoaded();
  return Object.entries(window.cellparams || {}).flatMap(([mineralId, group]) =>
    Object.entries(group).map(([recordUuid, raw]) => ({ mineralId, recordUuid, ...parseRecord(raw) }))
  );
}

// The IMA Mineral List's own data — every mineral on the list, not just the
// ones with cell parameters. Same two-file, same-origin setup as the
// cellparams scripts above, and the same reliance on globals the IMA list
// page normally declares first (the data scripts only assign into them).
const MINERAL_LIST_SCRIPT_URLS = [
  "/odr_rruff/uploads/IMA/mineral_data.js",
  "/odr_rruff/uploads/IMA/mineral_data_update.js",
];

let mineralListPromise = null;

function ensureMineralListLoaded() {
  if (!mineralListPromise) {
    window.minerals_by_name = window.minerals_by_name || [];
    window.mineral_keys = window.mineral_keys || {};
    window.mineral_name_keys = window.mineral_name_keys || {};
    window.mineral_data_array = window.mineral_data_array || {};
    mineralListPromise = (async () => {
      for (const url of MINERAL_LIST_SCRIPT_URLS) {
        await loadScript(url);
      }
    })();
  }
  return mineralListPromise;
}

// Every mineral on the IMA list as { mineralId, mineralName, imaFormula,
// valenceFormula }. Each mineral_data_array entry is a '||'-separated row;
// field 12 is the "Ideal IMA Formula" and field 13 the same formula with
// valences ("Valence Chemistry"), the one the list's Formula Weights button
// sends to this calculator. mineralId is the same key cellparams uses.
export async function loadImaMineralList() {
  await ensureMineralListLoaded();
  return Object.entries(window.mineral_data_array || {}).map(([mineralId, raw]) => {
    const d = raw.split("||");
    return { mineralId, mineralName: d[0] || "", imaFormula: d[12] || "", valenceFormula: d[13] || "" };
  });
}
