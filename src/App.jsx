import './App.css'
import TodaysGames from './components/TodaysGames'
import Standings from './components/Standings'
import StatsLeaders from './components/StatsLeaders'
import LeagueNews from './components/LeagueNews'
import ThemeToggle from './components/ThemeToggle'
import RefreshButton from './components/RefreshButton'
import RefreshOverlay from './components/RefreshOverlay'
import { RefreshProvider } from './contexts/RefreshProvider'

function App() {
  return (
    <RefreshProvider>
      <div className="app">
        <header className="app-header">
          <h1>WNBA</h1>
          <p>Live Season Dashboard</p>
          <RefreshButton />
          <ThemeToggle />
        </header>
        <main className="app-content">
          <TodaysGames />
          <Standings />
          <StatsLeaders />
          <LeagueNews />
        </main>
      </div>
      <RefreshOverlay />
    </RefreshProvider>
  )
}

export default App
