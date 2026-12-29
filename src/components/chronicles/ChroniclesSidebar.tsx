import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { Menu, Search, X } from 'lucide-react';
import { useBodyScrollLock } from '../../hooks/useBodyScrollLock';
import { ChroniclesSubmissionItem } from '../../types/domain';
import { StatusBadge } from '../common/StatusBadge';

interface ChroniclesSidebarProps {
  items: ChroniclesSubmissionItem[];
  selectedSubmissionId: string | null;
  onSelectSubmission: (submissionId: string) => void;
  renderedOverrideIds?: Set<string>;
}

const COMPACT_SIDEBAR_BREAKPOINT = 1080;

export function ChroniclesSidebar({
  items,
  selectedSubmissionId,
  onSelectSubmission,
  renderedOverrideIds,
}: ChroniclesSidebarProps) {
  const [compactViewport, setCompactViewport] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth <= COMPACT_SIDEBAR_BREAKPOINT : false,
  );
  const [collapsed, setCollapsed] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth <= COMPACT_SIDEBAR_BREAKPOINT : false,
  );
  const [search, setSearch] = useState('');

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
    if (!q) return items;
    return items.filter((item) => {
      return (
        item.participant_name.toLowerCase().includes(q) ||
        item.participant_email.toLowerCase().includes(q) ||
        (item.team_name ?? '').toLowerCase().includes(q) ||
        (item.college ?? '').toLowerCase().includes(q) ||
        (item.department ?? '').toLowerCase().includes(q) ||
        (item.blind_code ?? '').toLowerCase().includes(q) ||
        item.title.toLowerCase().includes(q)
      );
    });
  }, [items, search]);

  const sidebarContent = (floating: boolean) => (
    <aside
      className={`card team-head-sidebar ${floating ? 'team-head-drawer' : ''}`}
      role={floating ? 'dialog' : undefined}
      aria-modal={floating ? 'true' : undefined}
      aria-label={floating ? 'Explore Shortlisted Candidates Drawer' : 'Shortlisted entries'}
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
          Shortlisted ({filtered.length}/{items.length})
        </h3>
        <button
          type="button"
          className="btn btn-sm"
          onClick={() => setCollapsed(true)}
          title="Collapse Shortlisted Sidebar"
          aria-label="Close Shortlisted Drawer"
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
          aria-label="Search shortlisted candidates by name, email, or blind code"
          style={{ paddingLeft: '30px', fontSize: '13px' }}
          placeholder="Search name, email, blind code..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </div>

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
        {filtered.map((item) => {
          const active = item.submission_id === selectedSubmissionId;
          const rawTitle = (item.title ?? '').trim();
          const lowerTitle = rawTitle.toLowerCase();
          const isPlaceholderTitle =
            !rawTitle ||
            lowerTitle.startsWith('sub-') ||
            lowerTitle === `submission ${item.blind_code.toLowerCase()}` ||
            lowerTitle === item.participant_name.trim().toLowerCase();
          const secondaryParts: string[] = [];
          if (item.team_name) secondaryParts.push(`Team ${item.team_name}`);
          if (item.college) secondaryParts.push(item.college);
          else if (!isPlaceholderTitle) secondaryParts.push(rawTitle);

          const isReady =
            item.structured_status === 'ready' ||
            Boolean(renderedOverrideIds?.has(item.submission_id));
          const extMatch = (item.original_filename ?? '').trim().match(/\.([a-z0-9]{2,6})$/i);
          const fileTag = extMatch ? extMatch[1].toUpperCase() : null;

          return (
            <button
              key={item.submission_id}
              type="button"
              aria-pressed={active}
              onClick={() => {
                onSelectSubmission(item.submission_id);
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
                  {item.participant_name}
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
                  {item.blind_code}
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
                <StatusBadge status={isReady ? 'rendered' : 'unrendered'} />
                {fileTag && (
                  <span style={{ fontSize: '10.5px', fontWeight: 600, color: 'var(--text-muted)' }}>
                    {fileTag}
                  </span>
                )}
              </div>
            </button>
          );
        })}
        {filtered.length === 0 && (
          <div style={{ fontSize: '12px', color: 'var(--text-muted)', textAlign: 'center', padding: '16px' }}>
            No matching shortlisted candidates.
          </div>
        )}
      </div>
    </aside>
  );

  if (compactViewport) {
    return (
      <>
        <div className="team-head-trigger-row">
          <button
            type="button"
            className="btn btn-sm"
            aria-expanded={!collapsed}
            onClick={() => setCollapsed((v) => !v)}
            title="Open Shortlisted Candidates Sidebar"
          >
            <Menu size={16} />
            Explore Shortlisted ({items.length})
          </button>
        </div>
        {!collapsed &&
          createPortal(
            <div
              className="team-head-drawer-backdrop"
              data-testid="chronicles-drawer-backdrop"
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
          title="Open Shortlisted Candidates Sidebar"
        >
          <Menu size={16} />
          Explore Shortlisted ({items.length})
        </button>
      </div>
    );
  }

  return sidebarContent(false);
}
