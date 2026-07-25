import { useState, useEffect, useCallback } from 'react';
import { fetchLeagueNews, formatLastUpdated, NEWS_TEAM_FILTERS } from '../services/wnbaApi';
import { useRefresh } from '../contexts/RefreshContext';
import './LeagueNews.css';

// Stories revealed per page, and the ceiling "Load More" can reach (20 → 40 → 60).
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

  const loadNews = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await fetchLeagueNews();
      setStories(data.stories);
      setLastUpdated(data.fetchedAt);
      setSource(data.source);
      setVisibleCount(PAGE_SIZE); // fresh pool — start back at the first page
    } catch (err) {
      setError(err.message);
      setStories([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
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

// One story: thumbnail left, headline over description in the middle (each
// truncated to a single line), and the open-in-browser link on the right.
function NewsRow({ story }) {
  return (
    <div className="news-row">
      <NewsThumbnail url={story.thumbnailUrl} headline={story.headline} />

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
function NewsThumbnail({ url, headline }) {
  const [failed, setFailed] = useState(false);
  const showImage = url && !failed;

  if (!showImage) {
    return (
      <div className="news-thumb news-thumb-fallback" role="img" aria-label="No image available">
        <span aria-hidden="true">📰</span>
      </div>
    );
  }

  return (
    <img
      className="news-thumb"
      src={url}
      alt={headline}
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
