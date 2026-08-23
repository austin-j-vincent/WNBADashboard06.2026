import { useState, useEffect, useCallback, useRef } from 'react';
import { fetchTodaysGames, formatLastUpdated } from '../services/wnbaApi';
import { useRefresh } from '../contexts/RefreshContext';
import GameCell from './GameCell';
import './TodaysGames.css';

export default function TodaysGames() {
  const [games, setGames] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [lastUpdated, setLastUpdated] = useState(null);
  const [isCollapsed, setIsCollapsed] = useState(false);
  const { registerModule } = useRefresh();

  // Sequence number of the newest load. The mount fetch can still be in flight
  // when Refresh fires again — a window the RapidAPI rate gate widens on a cold
  // cache — so only the newest request may write state. Without this an older
  // response could replace fresher games or report a stale "Updated" time.
  const requestIdRef = useRef(0);

  const loadGames = useCallback(async () => {
    const requestId = ++requestIdRef.current;
    const isCurrent = () => requestId === requestIdRef.current;

    setLoading(true);
    setError(null);
    try {
      const data = await fetchTodaysGames();
      if (!isCurrent()) return; // superseded while in flight — drop the result
      setGames(data.games);
      setLastUpdated(data.fetchedAt);
    } catch (err) {
      if (!isCurrent()) return;
      setError(err.message);
      setGames([]);
    } finally {
      // Leave the spinner to the newest load; clearing it here would hard-swap
      // the list out from under the reader while that one is still running.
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
    loadGames();
  }, [loadGames]);

  useEffect(() => {
    const unregister = registerModule(loadGames);
    return unregister;
  }, [registerModule, loadGames]);

  const toggleCollapse = () => setIsCollapsed(!isCollapsed);

  return (
    <div className="todays-games">
      <div className="module-header" onClick={toggleCollapse}>
        <h2>📅 Today's Games</h2>
        <button className="collapse-btn" aria-label="Toggle games list">
          {isCollapsed ? '▼' : '▲'}
        </button>
      </div>

      {!isCollapsed && (
        <>
          {error && (
            <div className="error-state">
              <p>⚠️ {error}</p>
              <button onClick={loadGames} className="retry-btn">
                Try Again
              </button>
            </div>
          )}

          {loading && <div className="loading-state">Loading games...</div>}

          {!loading && games.length === 0 && !error && (
            <div className="no-games-state">
              <p>No games today</p>
            </div>
          )}

          {!loading && games.length > 0 && (
            <div className="games-list">
              {games.map(game => (
                <GameCell key={game.id} game={game} />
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
