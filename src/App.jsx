import React, { useState } from "react";
import LandingPage from "./LandingPage.jsx";
import MineralFormulaParser from "./MineralFormulaParser.jsx";
import ChemistrySearchPage from "./ChemistrySearchPage.jsx";

export default function App() {
  // null = show the read-only result page (page 1, which now also shows the
  // empirical/citation comparison table); otherwise the
  // {name, formulaStr, valenceBounds} the editor (page 2) should open
  // pre-filled with (whatever was showing on the result page when "Custom
  // Formula" was clicked). The editor always opens on the full detail view.
  const [editing, setEditing] = useState(null);
  // The reverse chemistry search, a view of its own like the editor (no new
  // page or URL). Once opened it stays mounted, hidden while the result page
  // shows, and so does the result page while it shows: going back and forth
  // keeps both as they were (the record loaded, the last search's results).
  const [searching, setSearching] = useState(false);
  const [searchOpened, setSearchOpened] = useState(false);

  if (!editing) {
    return (
      <>
        <div style={{ display: searching ? "none" : undefined }}>
          <LandingPage
            onEdit={(name, formulaStr, valenceBounds) => setEditing({ name, formulaStr, valenceBounds })}
            onSearch={() => {
              setSearching(true);
              setSearchOpened(true);
              window.scrollTo(0, 0);
            }}
          />
        </div>
        {searchOpened && (
          <div style={{ display: searching ? undefined : "none" }}>
            <ChemistrySearchPage onBack={() => setSearching(false)} />
          </div>
        )}
      </>
    );
  }

  return (
    <MineralFormulaParser
      initialName={editing.name}
      initialFormula={editing.formulaStr}
      initialValenceBounds={editing.valenceBounds}
      onBack={() => setEditing(null)}
    />
  );
}
