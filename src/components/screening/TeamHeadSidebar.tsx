import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { Menu, Search, X } from 'lucide-react';
import { useBodyScrollLock } from '../../hooks/useBodyScrollLock';
import { TeamHeadSubmissionItem } from '../../types/domain';
import { StatusBadge } from '../common/StatusBadge';

interface TeamHeadSidebarProps {
  submissions: TeamHeadSubmissionItem[];
  selectedSubmissionId: string | null;
  onSelectSubmission: (submissionId: string) => void;
}

const COMPACT_SIDEBAR_BREAKPOINT = 1080;

export function TeamHeadSidebar({
  submissions,
  selectedSubmissionId,
  onSelectSubmission,
}: TeamHeadSidebarProps) {
  const [compactViewport, setCompactViewport] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth <= COMPACT_SIDEBAR_BREAKPOINT : false,
  );
  const [collapsed, setCollapsed] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth <= COMPACT_SIDEBAR_BREAKPOINT : false,
  );
  const [search, setSearch] = useState('');
  const [evalFilter, setEvalFilter] = useState<'all' | 'pending' | 'evaluated'>('all');

  const isFloatingOpen = compactViewport && !collapsed;
  useBodyScrollLock(isFloatingOpen);

  useEffect(() => {
    const handleResize = () => {
      const nextCompact = window.innerWidth <= COMPACT_SIDEBAR_BREAKPOINT;
      setCompactViewport((prev) => {
        if (prev !== nextCompact) {
          setCollapsed(nextCompact);
        }
        return nextCompact;
      });
    };
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  useEffect(() => {
    if (!isFloatingOpen) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setCollapsed(true);
      }
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [isFloatingOpen]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return submissions.filter((sub) => {
      const hasEvals = sub.evaluations.length > 0;
      if (evalFilter === 'pending' && hasEvals) return false;
      if (evalFilter === 'evaluated' && !hasEvals) return false;
      if (!q) return true;
      return (
        sub.participant_name.toLowerCase().includes(q) ||
        sub.participant_email.toLowerCase().includes(q) ||
        (sub.team_name ?? '').toLowerCase().includes(q) ||
        (sub.department ?? '').toLowerCase().includes(q) ||
        (sub.blind_code ?? '').toLowerCase().includes(q) ||
        sub.title.toLowerCase().includes(q)
      );
    });
  }, [submissions, search, evalFilter]);

  const sidebarContent = (floating: boolean) => (
    <aside
      className={`card team-head-sidebar ${floating ? 'team-head-drawer' : ''}`}
      role={floating ? 'dialog' : undefined}
      aria-modal={floating ? 'true' : undefined}
      aria-label={floating ? 'Explore Participants Drawer' : 'Participants Sidebar'}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          borderBottom: '2px solid var(--primary)',
          paddingBottom: '8px',
        }}
      >
        <h3 style={{ fontSize: '14px', fontWeight: 700 }}>
          Participants ({filtered.length}/{submissions.length})
        </h3>
        <button
          type="button"
          className="btn btn-sm"
          onClick={() => setCollapsed(true)}
          title="Collapse Sidebar"
          aria-label="Close Participants Drawer"
        >
          <X size={14} />
        </button>
      </div>

      <div style={{ position: 'relative' }}>
        <Search
          size={14}
          aria-hidden="true"
          style={{ position: 'absolute', left: '10px', top: '11px', color: 'var(--text-muted)' }}
        />
        <input
          className="input"
          aria-label="Search participants by name, email, or blind code"
          style={{ paddingLeft: '30px', fontSize: '13px' }}
          placeholder="Search name, email, blind code..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </div>

      <select
        className="select"
        aria-label="Filter submissions by evaluation status"
        style={{ fontSize: '12px', padding: '6px 10px' }}
        value={evalFilter}
        onChange={(e) => setEvalFilter(e.target.value as 'all' | 'pending' | 'evaluated')}
      >
        <option value="all">All Submissions</option>
        <option value="pending">Pending Evaluation</option>
        <option value="evaluated">Evaluated</option>
      </select>

      <div
        className="team-head-participant-list"
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: 'auto',
          WebkitOverflowScrolling: 'touch',
          display: 'flex',
          flexDirection: 'column',
          gap: '6px',
          paddingRight: '2px',
        }}
      >
        {filtered.map((sub) => {
          const active = sub.submission_id === selectedSubmissionId;
          const evalCount = sub.evaluations.length;
          const rawTitle = (sub.title ?? '').trim();
          const lowerTitle = rawTitle.toLowerCase();
          const isPlaceholderTitle =
            !rawTitle ||
            lowerTitle.startsWith('sub-') ||
            lowerTitle === `submission ${sub.blind_code.toLowerCase()}` ||
            lowerTitle === sub.participant_name.trim().toLowerCase();
          const secondaryParts: string[] = [];
          if (sub.team_name) secondaryParts.push(`Team ${sub.team_name}`);
          if (sub.college) secondaryParts.push(sub.college);
          else if (!isPlaceholderTitle) secondaryParts.push(rawTitle);

          return (
            <button
              key={sub.submission_id}
              type="button"
              aria-pressed={active}
              onClick={() => {
                onSelectSubmission(sub.submission_id);
                if (floating) setCollapsed(true);
              }}
              style={{
                flexShrink: 0,
                width: '100%',
                minWidth: 0,
                display: 'flex',
                flexDirection: 'column',
                gap: '4px',
                textAlign: 'left',
                padding: '8px 10px',
                borderRadius: '6px',
                border: active ? '2px solid var(--primary)' : '1px solid var(--border)',
                background: active ? 'var(--primary-soft)' : 'var(--surface)',
                color: 'var(--text)',
                cursor: 'pointer',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'flex-start',
                  gap: '6px',
                  width: '100%',
                }}
              >
                <strong
                  style={{
                    fontSize: '12.5px',
                    lineHeight: 1.25,
                    minWidth: 0,
                    overflowWrap: 'anywhere',
                  }}
                >
                  {sub.participant_name}
                </strong>
                <code
                  style={{
                    flexShrink: 0,
                    fontSize: '10.5px',
                    fontWeight: 700,
                    background: 'var(--surface-subtle)',
                    color: 'var(--primary-ink)',
                    padding: '1px 5px',
                    borderRadius: '4px',
                  }}
                >
                  {sub.blind_code}
                </code>
              </div>
              {secondaryParts.length > 0 && (
                <div
                  style={{
                    fontSize: '11px',
                    lineHeight: 1.25,
                    color: 'var(--text-muted)',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                    width: '100%',
                  }}
                >
                  {secondaryParts.join(' • ')}
                </div>
              )}
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  width: '100%',
                  marginTop: '1px',
                }}
              >
                <StatusBadge status={evalCount > 0 ? 'completed' : 'pending'} />
                <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                  {evalCount} eval{evalCount === 1 ? '' : 's'}
                </span>
              </div>
            </button>
          );
        })}
        {filtered.length === 0 && (
          <div style={{ fontSize: '12px', color: 'var(--text-muted)', textAlign: 'center', padding: '16px' }}>
            No matching submissions.
          </div>
        )}
      </div>
    </aside>
  );

  // On compact/mobile viewports (<= 1080px), keep the trigger button fixed in flow and portal
  // the expanded sidebar as a floating slide-over drawer so page content never shifts.
  if (compactViewport) {
    return (
      <>
        <div className="team-head-trigger-row">
          <button
            type="button"
            className="btn btn-sm"
            aria-expanded={!collapsed}
            onClick={() => setCollapsed((v) => !v)}
            title="Open Participant Sidebar"
          >
            <Menu size={16} />
            Explore Participants ({submissions.length})
          </button>
        </div>
        {!collapsed &&
          createPortal(
            <div
              className="team-head-drawer-backdrop"
              data-testid="team-head-drawer-backdrop"
              onClick={(e) => {
                if (e.target === e.currentTarget) setCollapsed(true);
              }}
            >
              {sidebarContent(true)}
            </div>,
            document.body,
          )}
      </>
    );
  }

  if (collapsed) {
    return (
      <div className="team-head-trigger-row">
        <button
          type="button"
          className="btn btn-sm"
          onClick={() => setCollapsed(false)}
          title="Open Participant Sidebar"
        >
          <Menu size={16} />
          Explore Participants ({submissions.length})
        </button>
      </div>
    );
  }

  return sidebarContent(false);
}
