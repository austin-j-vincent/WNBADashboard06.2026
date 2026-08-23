import { useState, useEffect, useCallback, useRef } from 'react';
import { fetchLeagueNews, formatLastUpdated, NEWS_TEAM_FILTERS } from '../services/wnbaApi';
import { useRefresh } from '../contexts/RefreshContext';
import './LeagueNews.css';

// Stories revealed per page, and the ceiling "Load More" can reach.
//
// MAX_VISIBLE bounds how many rows we are willing to RENDER; it is not a claim
// about how many exist. Measured against the live API on 2026-08-23, the feed
// serves at most 50 stories (~4 days at ~13/day), so today paging runs
// 20 → 40 → 50 and this ceiling never binds — `canLoadMore` caps at whichever
// of the two is smaller, and "Load More" disappears once everything matching is
// on screen. Left above the observed supply on purpose: if the feed ever
// deepens we render more without a code change, and if it doesn't, nothing
// here misbehaves.
const PAGE_SIZE = 20;
const MAX_VISIBLE = 60;

export default function LeagueNews() {
  const [stories, setStories] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [lastUpdated, setLastUpdated] = useState(null);
  const [source, setSource] = useState(null);
  const [isCollapsed, setIsCollapsed] = useState(false);
  const [isTeamMenuOpen, setIsTeamMenuOpen] = useState(false);
  // Acronyms of the teams being filtered on; empty means "show everything".
  const [selectedTeams, setSelectedTeams] = useState([]);
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const { registerModule } = useRefresh();

  // Sequence number of the newest load. Two loads can overlap — the mount fetch
  // is still probing endpoints when the user hits Refresh — and only the newest
  // may write state. Without this an older response could replace fresher
  // stories, report a stale "Updated" time, resurrect an error over a load that
  // succeeded, or reset the reader's paging back to the first page.
  const requestIdRef = useRef(0);

  const loadNews = useCallback(async () => {
    const requestId = ++requestIdRef.current;
    const isCurrent = () => requestId === requestIdRef.current;

    setLoading(true);
    setError(null);
    try {
      const data = await fetchLeagueNews();
      if (!isCurrent()) return; // superseded while in flight — drop the result
      setStories(data.stories);
      setLastUpdated(data.fetchedAt);
      setSource(data.source);
      setVisibleCount(PAGE_SIZE); // fresh pool — start back at the first page
    } catch (err) {
      if (!isCurrent()) return;
      setError(err.message);
      setStories([]);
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
    loadNews();
  }, [loadNews]);

  // Join the global refresh cycle. Any active team filter is kept across a
  // refresh (only the page count resets), matching the Stat Leaders tab.
  useEffect(() => {
    const unregister = registerModule(loadNews);
    return unregister;
  }, [registerModule, loadNews]);

  const toggleCollapse = () => setIsCollapsed(!isCollapsed);

  // A story matches if it mentions ANY selected team, no matter how many other
  // teams it also mentions.
  const filtered = selectedTeams.length
    ? stories.filter(s => s.teams.some(acronym => selectedTeams.includes(acronym)))
    : stories;
  const visible = filtered.slice(0, visibleCount);
  // The feed is a rolling window of recent news, so a single team often has far
  // fewer than a full page — hide "Load More" once everything matching is shown.
  const canLoadMore = visibleCount < Math.min(filtered.length, MAX_VISIBLE);

  // Changing the filter changes the whole list, so paging restarts at page one.
  const toggleTeam = (acronym) => {
    setSelectedTeams(prev =>
      prev.includes(acronym) ? prev.filter(a => a !== acronym) : [...prev, acronym]
    );
    setVisibleCount(PAGE_SIZE);
  };

  const clearTeams = () => {
    setSelectedTeams([]);
    setVisibleCount(PAGE_SIZE);
  };

  const loadMore = () => setVisibleCount(c => Math.min(c + PAGE_SIZE, MAX_VISIBLE));

  return (
    <div className="league-news todays-games">
      <div className="module-header" onClick={toggleCollapse}>
        <h2>📰 League News</h2>
        <button
          className="collapse-btn"
          aria-label="Toggle league news"
          aria-expanded={!isCollapsed}
        >
          {isCollapsed ? '▼' : '▲'}
        </button>
      </div>

      {!isCollapsed && (
        <>
          <div className="news-controls">
            <div className="news-controls-row">
              <button
                className={`leaders-tab${isTeamMenuOpen ? ' active' : ''}`}
                onClick={() => setIsTeamMenuOpen(open => !open)}
                aria-expanded={isTeamMenuOpen}
              >
                Sort by Team
              </button>
              {selectedTeams.length > 0 && (
                <button className="leaders-tab" onClick={clearTeams}>
                  Clear
                </button>
              )}
            </div>

            {isTeamMenuOpen && (
              <div className="news-team-menu" role="group" aria-label="Filter by team">
                {NEWS_TEAM_FILTERS.map(({ acronym, emoji }) => {
                  const isOn = selectedTeams.includes(acronym);
                  return (
                    <button
                      key={acronym}
                      className={`leaders-tab${isOn ? ' active' : ''}`}
                      onClick={() => toggleTeam(acronym)}
                      aria-pressed={isOn}
                    >
                      <span className="news-team-emoji" aria-hidden="true">{emoji}</span>
                      {acronym}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {error && (
            <div className="error-state">
              <p>⚠️ {error}</p>
              <button onClick={loadNews} className="retry-btn">
                Try Again
              </button>
            </div>
          )}

          {loading && <div className="loading-state">Loading league news...</div>}

          {!loading && !error && filtered.length === 0 && (
            <div className="no-news-state">
              <p>
                {selectedTeams.length > 0
                  ? 'No stories match this filter'
                  : 'No stories available'}
              </p>
            </div>
          )}

          {!loading && visible.length > 0 && (
            <div className="news-list">
              {/* Keyed by story, so a row's failed-image state always belongs to
                  the story it was set for — it can't carry over to another. */}
              {visible.map(story => (
                <NewsRow key={story.id} story={story} />
              ))}

              {canLoadMore && (
                <div className="load-more-row">
                  <button className="leaders-tab" onClick={loadMore}>
                    Load More
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Suppressed while an error is showing: a timestamp beside a failure
              message reads as "this data is 3m old" when in fact nothing loaded. */}
          {lastUpdated && !error && (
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

// One story: thumbnail left, headline over description in the middle (each
// truncated to a single line), and the open-in-browser link on the right.
function NewsRow({ story }) {
  return (
    <div className="news-row">
      <NewsThumbnail url={story.thumbnailUrl} />

      <div className="news-text">
        <div className="news-headline">{story.headline}</div>
        {story.description && <div className="news-desc">{story.description}</div>}
      </div>

      <a
        className="news-open"
        href={story.link}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={`${story.isVideo ? 'Open video' : 'Open article'}: ${story.headline}`}
      >
        <OpenIcon isVideo={story.isVideo} />
      </a>
    </div>
  );
}

// The story's image, sized by the CDN's resize service. Falls back to a 📰 tile
// when the story has no image or the image fails to load, so every row keeps the
// same height and the columns stay aligned down the list.
function NewsThumbnail({ url }) {
  const [failed, setFailed] = useState(false);
  const showImage = url && !failed;

  // Both forms are decorative: the headline sits immediately beside them and the
  // link already announces it. Naming them made a screen reader read each
  // headline a third time, or say "No image available" before every row.
  if (!showImage) {
    return (
      <div className="news-thumb news-thumb-fallback" aria-hidden="true">
        <span>📰</span>
      </div>
    );
  }

  return (
    <img
      className="news-thumb"
      src={url}
      alt=""
      loading="lazy"
      onError={() => setFailed(true)}
    />
  );
}

// Article: an arrow leaving a box. Video: an arrow leaving a TV set.
function OpenIcon({ isVideo }) {
  const common = {
    viewBox: '0 0 24 24',
    width: 18,
    height: 18,
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 2,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': true,
    focusable: false,
  };

  if (isVideo) {
    return (
      <svg {...common}>
        <path d="M4.5 9 6.5 5.5" /> {/* antenna */}
        <rect x="2" y="9" width="11" height="9" rx="2" /> {/* screen */}
        <path d="M7.5 18v3M5 21h5" /> {/* stand */}
        <path d="M15 4h5v5M20 4l-6 6" /> {/* arrow leaving the set */}
      </svg>
    );
  }

  return (
    <svg {...common}>
      <path d="M14 4h6v6M20 4l-8 8" /> {/* arrow leaving the box */}
      <path d="M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4" /> {/* box */}
    </svg>
  );
}
