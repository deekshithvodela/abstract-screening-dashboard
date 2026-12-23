import {
  Award,
  BookOpen,
  ClipboardCheck,
  LayoutDashboard,
  LogOut,
  Moon,
  Shield,
  Sun,
  Trophy,
  User,
} from 'lucide-react';
import { NavLink } from 'react-router-dom';
import { useAuth } from '../../hooks/useAuth';
import { useEventContext } from '../../hooks/useEventContext';
import { useTheme } from '../../hooks/useTheme';
import { EventRecord } from '../../types/domain';
import { formatAccountIdentifier } from '../../utils/usernameAuth';

export function TopNav() {
  const { profile, eventRoles, registrations, signOut } = useAuth();
  const { events, selectedEventId, selectedEvent, selectedRound, setSelectedEventId, setSelectedRound } =
    useEventContext();
  const { isDark, toggleTheme } = useTheme();

  const isAdmin = Boolean(profile?.is_platform_admin);
  const isChroniclesTeam = isAdmin || Boolean(profile?.is_chronicles_team);
  const isAnyJudge = isAdmin || eventRoles.some((r) => r.role === 'judge' && r.is_active);
  const isAnyTeamHead = isAdmin || eventRoles.some((r) => r.role === 'team_head' && r.is_active);
  const hasRegistrations = registrations.length > 0;

  const getRoleLabelsForEvent = (ev: EventRecord): string => {
    const tags: string[] = [];
    if (isAdmin) tags.push('Admin');
    if (eventRoles.some((r) => r.event_id === ev.id && r.role === 'team_head' && r.is_active)) {
      tags.push('Team Head');
    }
    if (eventRoles.some((r) => r.event_id === ev.id && r.role === 'judge' && r.is_active)) {
      tags.push('Judge');
    }
    if (registrations.some((r) => r.event_id === ev.id && r.status === 'active')) {
      tags.push('Delegate');
    }
    return tags.length > 0 ? ` (${tags.join(', ')})` : '';
  };

  const navLinkClass = ({ isActive }: { isActive: boolean }) =>
    `top-nav-link ${isActive ? 'active' : ''}`;

  return (
    <header className="top-nav">
      <div className="top-nav-inner">
        <div className="top-nav-tier1">
          <div className="top-nav-brand">
            <div className="top-nav-brand-logo" aria-hidden="true">
              K
            </div>
            <div className="top-nav-brand-title">Central Platform</div>
          </div>

          {events.length > 0 && (
            <div className="top-nav-context">
              <span className="top-nav-divider" aria-hidden="true">
                /
              </span>
              <select
                aria-label="Active Event"
                className="select top-nav-event-select"
                value={selectedEventId}
                onChange={(e) => setSelectedEventId(e.target.value)}
              >
                {events.map((ev) => (
                  <option key={ev.id} value={ev.id}>
                    {ev.name}
                    {getRoleLabelsForEvent(ev)}
                  </option>
                ))}
              </select>

              <span className="top-nav-divider" aria-hidden="true">
                /
              </span>

              <div className="top-nav-round-slot">
                {selectedEvent?.round_mode === 'prelims_and_finals' ? (
                  <div className="top-nav-round-segment" role="group" aria-label="Active Round">
                    <button
                      type="button"
                      className={`top-nav-round-btn ${selectedRound === 'prelims' ? 'active' : ''}`}
                      aria-pressed={selectedRound === 'prelims'}
                      onClick={() => setSelectedRound('prelims')}
                    >
                      Prelims
                    </button>
                    <button
                      type="button"
                      className={`top-nav-round-btn ${selectedRound === 'finals' ? 'active' : ''}`}
                      aria-pressed={selectedRound === 'finals'}
                      onClick={() => setSelectedRound('finals')}
                    >
                      Finals
                    </button>
                  </div>
                ) : (
                  <span
                    className="top-nav-single-round-pill"
                    aria-label="Active Round"
                    title="This event runs as a single round"
                  >
                    Single Round
                  </span>
                )}
              </div>
            </div>
          )}

          <div className="top-nav-user-box">
            <div className="top-nav-user-info">
              <User size={15} color="var(--primary)" aria-hidden="true" style={{ flexShrink: 0 }} />
              <div className="top-nav-user-meta">
                <div className="top-nav-user-name">{profile?.full_name}</div>
                <div className="top-nav-user-sub">
                  {isAdmin ? 'Administrator' : formatAccountIdentifier(profile)}
                </div>
              </div>
            </div>
            <button
              type="button"
              className="btn btn-sm"
              onClick={toggleTheme}
              aria-label={isDark ? 'Switch to Breeze Light mode' : 'Switch to Breeze Dark mode'}
              title={isDark ? 'Switch to Breeze Light mode' : 'Switch to Breeze Dark mode'}
              style={{ padding: '5px 8px', minWidth: '34px' }}
            >
              {isDark ? <Sun size={14} aria-hidden="true" /> : <Moon size={14} aria-hidden="true" />}
            </button>
            <button
              type="button"
              className="btn btn-sm top-nav-signout-btn"
              onClick={signOut}
              aria-label="Sign out"
              title="Sign Out"
            >
              <LogOut size={14} aria-hidden="true" />
              <span>Sign out</span>
            </button>
          </div>
        </div>

        <nav className="top-nav-links" aria-label="Primary Workspace Navigation">
          {hasRegistrations && (
            <NavLink to="/" className={navLinkClass} end>
              <LayoutDashboard size={15} aria-hidden="true" />
              <span>Dashboard</span>
            </NavLink>
          )}
          {(isAnyJudge || isAnyTeamHead) && (
            <NavLink to="/screening" className={navLinkClass}>
              <ClipboardCheck size={15} aria-hidden="true" />
              <span>Screening</span>
            </NavLink>
          )}
          {(isAnyJudge || isAnyTeamHead) && (
            <NavLink to="/scores" className={navLinkClass}>
              <Award size={15} aria-hidden="true" />
              <span>View Scores</span>
            </NavLink>
          )}
          {isAnyTeamHead && (
            <NavLink to="/rankings" className={navLinkClass}>
              <Trophy size={15} aria-hidden="true" />
              <span>Rankings &amp; Finalists</span>
            </NavLink>
          )}
          {isChroniclesTeam && (
            <NavLink to="/chronicles" className={navLinkClass}>
              <BookOpen size={15} aria-hidden="true" />
              <span>Kakatiya Chronicles</span>
            </NavLink>
          )}
          {isAdmin && (
            <NavLink to="/admin" className={navLinkClass}>
              <Shield size={15} aria-hidden="true" />
              <span>Admin</span>
            </NavLink>
          )}
        </nav>
      </div>
    </header>
  );
}
