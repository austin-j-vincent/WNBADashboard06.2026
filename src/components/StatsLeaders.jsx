import { useState, useEffect, useCallback, useRef } from 'react';
import { fetchStatLeaders, formatLastUpdated, STAT_LEADER_TABS } from '../services/wnbaApi';
import { useRefresh } from '../contexts/RefreshContext';
import './StatsLeaders.css';

// Place medals for 1st / 2nd / 3rd (index 0..2).
const MEDALS = ['🥇', '🥈', '🥉'];
// Minimum horizontal swipe (px) to advance the carousel.
const SWIPE_THRESHOLD = 40;

export default function StatsLeaders() {
  const [leaders, setLeaders] = useState([]);
  const [statLabel, setStatLabel] = useState('PPG');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [lastUpdated, setLastUpdated] = useState(null);
  const [source, setSource] = useState(null);
  const [isCollapsed, setIsCollapsed] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  // Which stat leaderboard is showing. Fresh loads always land on PPG.
  const [activeStat, setActiveStat] = useState('points');
  const { registerModule } = useRefresh();

  // Sequence number of the newest load. A tab click always wins over
  // whatever load it interrupts — an earlier tab click still in flight, or a
  // Refresh landing mid-switch — so only the newest request's response may
  // write state. Older responses are dropped rather than clobbering it.
  const requestIdRef = useRef(0);

  const loadLeaders = useCallback(async (statKey) => {
    const requestId = ++requestIdRef.current;
    const isCurrent = () => requestId === requestIdRef.current;

    setLoading(true);
    setError(null);
    try {
      const data = await fetchStatLeaders(statKey);
      if (!isCurrent()) return; // superseded while in flight — drop the result
      setLeaders(data.leaders);
      setStatLabel(data.statLabel);
      setLastUpdated(data.fetchedAt);
      setSource(data.source);
      setActiveIndex(0); // always (re)start on the #1 leader
    } catch (err) {
      if (!isCurrent()) return;
      setError(err.message);
      setLeaders([]);
    } finally {
      // Leave the spinner to the newest load; clearing it here would hard-swap
      // the card out from under the reader while that one is still running.
      if (isCurrent()) setLoading(false);
    }
  }, []);

  // Mirror the active stat into a ref so the (stable) refresh callback always
  // reloads whichever tab is currently selected.
  const activeStatRef = useRef(activeStat);
  useEffect(() => {
    activeStatRef.current = activeStat;
  }, [activeStat]);

  useEffect(() => {
    // Fetch on mount. The rule flags the setState calls reachable from here,
    // but both are no-ops on this path: `loading` is initialised to true and
    // `error` to null, which is exactly what the load sets them to before
    // awaiting, so React bails out instead of cascading. Every other caller
    // (Refresh, a tab click, Try Again) runs from an event handler, where the
    // rule does not apply.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    loadLeaders('points');
  }, [loadLeaders]);

  // Join the global refresh cycle; Refresh reloads the currently-selected tab.
  useEffect(() => {
    const unregister = registerModule(() => loadLeaders(activeStatRef.current));
    return unregister;
  }, [registerModule, loadLeaders]);

  const toggleCollapse = () => setIsCollapsed(!isCollapsed);

  const selectStat = (key) => {
    if (key === activeStat) return;
    setActiveStat(key);
    loadLeaders(key);
  };

  const goTo = (i) => setActiveIndex(Math.max(0, Math.min(leaders.length - 1, i)));
  const prev = () => goTo(activeIndex - 1);
  const next = () => goTo(activeIndex + 1);

  // Touch swipe: compare start/end X and advance one card past the threshold.
  const touchStartX = useRef(null);
  const onTouchStart = (e) => {
    touchStartX.current = e.changedTouches[0].clientX;
  };
  const onTouchEnd = (e) => {
    if (touchStartX.current == null) return;
    const delta = e.changedTouches[0].clientX - touchStartX.current;
    touchStartX.current = null;
    // The card on screen is the outgoing tab's, frozen until the new one
    // lands — swiping it would only browse data about to be replaced.
    if (loading) return;
    if (delta <= -SWIPE_THRESHOLD) next();
    else if (delta >= SWIPE_THRESHOLD) prev();
  };

  const active = leaders[activeIndex];
  // Label of the tab being loaded. Taken from the tab list rather than
  // `statLabel`, which still holds the outgoing tab's label until the
  // response lands.
  const activeStatLabel = STAT_LEADER_TABS.find(t => t.key === activeStat)?.label ?? '';

  return (
    <div className="stats-leaders todays-games">
      <div className="module-header" onClick={toggleCollapse}>
        <h2>🏅 Stats Leaders</h2>
        <button
          className="collapse-btn"
          aria-label="Toggle stats leaders"
          aria-expanded={!isCollapsed}
        >
          {isCollapsed ? '▼' : '▲'}
        </button>
      </div>

      {!isCollapsed && (
        <>
          {/* Stat switcher: one tab per leaderboard (PPG/RPG/APG/SPG/BPG). */}
          <div className="leaders-tabs" role="group" aria-label="Stat categories">
            {STAT_LEADER_TABS.map(({ key, label }) => (
              <button
                key={key}
                className={`leaders-tab${key === activeStat ? ' active' : ''}`}
                onClick={() => selectStat(key)}
                aria-pressed={key === activeStat}
              >
                {label}
              </button>
            ))}
          </div>

          {error && (
            <div className="error-state">
              <p>⚠️ {error}</p>
              <button onClick={() => loadLeaders(activeStat)} className="retry-btn">
                Try Again
              </button>
            </div>
          )}

          {/* Only shown when there is no card to hold the module's height open:
              the very first load, or a reload after an error emptied the list.
              Every other load keeps the previous card mounted instead. */}
          {loading && !active && (
            <div className="loading-state">Loading stat leaders...</div>
          )}

          {!loading && leaders.length === 0 && !error && (
            <div className="no-leaders-state">
              <p>No stat leaders available</p>
            </div>
          )}

          {/* Rendered through a load rather than swapped out for a one-line
              "Loading…": collapsing the module by the height of a whole card
              reflowed the page under the pill the reader had just clicked,
              which is what pulled the viewport to the module. The outgoing
              card stays put, dimmed and inert, until the new one replaces it. */}
          {active && (
            <div
              className={`leaders-carousel${loading ? ' is-loading' : ''}`}
              aria-busy={loading}
              onTouchStart={onTouchStart}
              onTouchEnd={onTouchEnd}
            >
              <button
                className="carousel-arrow prev"
                onClick={prev}
                disabled={loading || activeIndex === 0}
                aria-label="Previous leader"
              >
                ‹
              </button>

              <div className="leader-card-slot">
                {/* Keyed by player so switching leaders remounts the card (and
                    its headshot), resetting any per-player image-load state. */}
                <LeaderCard key={active.player.athleteId} leader={active} statLabel={statLabel} />

                {loading && (
                  <div className="carousel-loading-badge" role="status">
                    Loading {activeStatLabel}…
                  </div>
                )}
              </div>

              <button
                className="carousel-arrow next"
                onClick={next}
                disabled={loading || activeIndex === leaders.length - 1}
                aria-label="Next leader"
              >
                ›
              </button>

              <div className="carousel-dots" role="group" aria-label="Choose leader">
                {leaders.map((row, i) => (
                  <button
                    key={row.player.athleteId}
                    className={`carousel-dot${i === activeIndex ? ' active' : ''}`}
                    onClick={() => goTo(i)}
                    disabled={loading}
                    aria-label={`Show #${i + 1}`}
                    aria-pressed={i === activeIndex}
                  />
                ))}
              </div>
            </div>
          )}

          {lastUpdated && (
            <div className="module-footer">
              {source && <small>Source: {source}</small>}
              <small className="footer-updated">
                Updated {formatLastUpdated(lastUpdated)}
              </small>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function LeaderCard({ leader, statLabel }) {
  const { rank, player, statDisplay, team } = leader;
  return (
    <div className="leader-card" style={{ '--team': team.colors.primary }}>
      <PlayerHeadshot url={player.headshotUrl} name={player.name} fallbackEmoji={team.emoji} />

      <div className="leader-line name-line">
        <span className="medal" aria-hidden="true">
          {MEDALS[rank - 1] || `#${rank}`}
        </span>
        <span className="player-name">{player.name}</span>
        {player.position && <span className="player-pos">({player.position})</span>}
      </div>

      <div className="leader-line stat-line">
        {statDisplay ?? '—'} {statLabel}
      </div>

      <div className="leader-line team-line">
        <span className="team-emoji" aria-hidden="true">{team.emoji}</span>
        {[team.location, team.name].filter(Boolean).join(' ')}
      </div>
    </div>
  );
}

// Visual anchor: the player's headshot. When the image is missing or fails to
// load, the player's team emoji stands in as the anchor (e.g. ♦️ for a Las Vegas
// Aces player). The parent LeaderCard is keyed by player, so `failed` can't carry
// over between leaders.
function PlayerHeadshot({ url, name, fallbackEmoji }) {
  const [failed, setFailed] = useState(false);
  const showImage = url && !failed;

  return (
    <div className="headshot">
      {showImage ? (
        <img
          src={url}
          alt={name}
          className="headshot-img"
          loading="lazy"
          onError={() => setFailed(true)}
        />
      ) : (
        <span
          className="headshot-emoji"
          role="img"
          aria-label={`${name} — photo unavailable`}
        >
          {fallbackEmoji}
        </span>
      )}
    </div>
  );
}
