import { Fragment, useState, useEffect, useCallback, useRef } from 'react';
import { fetchStandings, formatLastUpdated } from '../services/wnbaApi';
import { useRefresh } from '../contexts/RefreshContext';
import './Standings.css';

export default function Standings() {
  const [standings, setStandings] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [lastUpdated, setLastUpdated] = useState(null);
  const [isCollapsed, setIsCollapsed] = useState(false);
  const { registerModule } = useRefresh();

  // Sequence number of the newest load. The mount fetch can still be in
  // flight when Refresh fires again — only the newest request may write
  // state, so an older response can't overwrite fresher standings, report a
  // stale "Updated" time, or resurrect an error over a load that succeeded.
  const requestIdRef = useRef(0);

  const loadStandings = useCallback(async () => {
    const requestId = ++requestIdRef.current;
    const isCurrent = () => requestId === requestIdRef.current;

    setLoading(true);
    setError(null);
    try {
      const data = await fetchStandings();
      if (!isCurrent()) return; // superseded while in flight — drop the result
      setStandings(data.standings);
      setLastUpdated(data.fetchedAt);
    } catch (err) {
      if (!isCurrent()) return;
      setError(err.message);
      setStandings([]);
    } finally {
      // Leave the spinner to the newest load; clearing it here would hard-swap
      // the table out from under the reader while that one is still running.
      if (isCurrent()) setLoading(false);
    }
  }, []);

  useEffect(() => {
    // Fetch on mount. The rule flags the setState calls reachable from here,
    // but both are no-ops on this path: `loading` is initialised to true and
    // `error` to null, which is exactly what the load sets them to before
    // awaiting, so React bails out instead of cascading. Every other caller
    // (Refresh, a tab click, Try Again) runs from an event handler, where the
    // rule does not apply.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    loadStandings();
  }, [loadStandings]);

  // Join the global refresh cycle so the Refresh button reloads standings too.
  useEffect(() => {
    const unregister = registerModule(loadStandings);
    return unregister;
  }, [registerModule, loadStandings]);

  const toggleCollapse = () => setIsCollapsed(!isCollapsed);

  return (
    <div className="standings todays-games">
      <div className="module-header" onClick={toggleCollapse}>
        <h2>📊 Standings</h2>
        <button
          className="collapse-btn"
          aria-label="Toggle standings"
          aria-expanded={!isCollapsed}
        >
          {isCollapsed ? '▼' : '▲'}
        </button>
      </div>

      {!isCollapsed && (
        <>
          {error && (
            <div className="error-state">
              <p>⚠️ {error}</p>
              <button onClick={loadStandings} className="retry-btn">
                Try Again
              </button>
            </div>
          )}

          {loading && <div className="loading-state">Loading standings...</div>}

          {!loading && standings.length === 0 && !error && (
            <div className="no-standings-state">
              <p>No standings available</p>
            </div>
          )}

          {!loading && standings.length > 0 && (
            <div className="standings-table" role="table" aria-label="WNBA standings">
              <div className="standings-head" role="row">
                <span className="rank" role="columnheader">#</span>
                <span className="team-col" role="columnheader">Team</span>
                <span className="stat" role="columnheader">W</span>
                <span className="stat" role="columnheader">L</span>
                <span className="stat" role="columnheader">PCT</span>
                <span className="stat" role="columnheader">GB</span>
                <span className="stat" role="columnheader">STRK</span>
              </div>

              {standings.map((row, i) => (
                // Fragment (no wrapper DOM node) keeps every row a direct child
                // of role="table", so the table→row a11y relationship holds.
                // Key combines acronym + the unique 1..N rank so it can't collide
                // even if the API returns a duplicate/unmapped team.
                <Fragment key={`${row.team.abbreviation}-${row.rank}`}>
                  <div className="standings-row" role="row">
                    <span className="rank" role="cell">{row.rank}</span>
                    <span className="team-col" role="cell">
                      <span className="emoji">{row.team.emoji}</span>
                      <span className="abbreviation">{row.team.abbreviation}</span>
                    </span>
                    <span className="stat" role="cell">{row.wins ?? '—'}</span>
                    <span className="stat" role="cell">{row.losses ?? '—'}</span>
                    <span className="stat" role="cell">{row.pct ?? '—'}</span>
                    <span className="stat" role="cell">{row.gamesBehind ?? '—'}</span>
                    <span className={`stat streak ${streakClass(row.streak)}`} role="cell">
                      {row.streak ?? '—'}
                    </span>
                  </div>

                  {/* Playoff cutoff line after the 8th row (top 8 make the
                      playoffs). Gated on position so it can't double-render on
                      tied seeds or vanish when no team has seed exactly 8. */}
                  {i === 7 && i < standings.length - 1 && (
                    <div className="playoff-divider" aria-hidden="true">
                      <span>Playoffs</span>
                    </div>
                  )}
                </Fragment>
              ))}
            </div>
          )}

          {lastUpdated && (
            <div className="module-footer">
              <small>Updated {formatLastUpdated(lastUpdated)}</small>
            </div>
          )}
        </>
      )}
    </div>
  );
}

// Subtle green/red tint derived purely from the API streak's leading W/L.
function streakClass(streak) {
  if (typeof streak !== 'string') return '';
  if (streak.startsWith('W')) return 'win';
  if (streak.startsWith('L')) return 'loss';
  return '';
}
