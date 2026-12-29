import { lazy, Suspense } from 'react';
import {
  BarChart3,
  CalendarRange,
  FileCheck2,
  HardDrive,
  Pencil,
  Upload,
  Users,
} from 'lucide-react';
import { useSearchParams } from 'react-router-dom';
import { EventManager } from './EventManager';

const ParticipantImport = lazy(() =>
  import('./ParticipantImport').then((m) => ({ default: m.ParticipantImport })),
);
const SubmissionManagement = lazy(() =>
  import('./SubmissionManagement').then((m) => ({ default: m.SubmissionManagement })),
);
const RoleManager = lazy(() => import('./RoleManager').then((m) => ({ default: m.RoleManager })));
const AdminScoreEditor = lazy(() =>
  import('./AdminScoreEditor').then((m) => ({ default: m.AdminScoreEditor })),
);
const StorageManagement = lazy(() =>
  import('./StorageManagement').then((m) => ({ default: m.StorageManagement })),
);
const AnalyticsDashboard = lazy(() =>
  import('./AnalyticsDashboard').then((m) => ({ default: m.AnalyticsDashboard })),
);

export type AdminTab =
  | 'events'
  | 'participants'
  | 'submissions'
  | 'roles'
  | 'edit_scores'
  | 'storage'
  | 'analytics';

const VALID_ADMIN_TABS = new Set<AdminTab>([
  'events',
  'participants',
  'submissions',
  'roles',
  'edit_scores',
  'storage',
  'analytics',
]);

function AdminTabSkeleton() {
  return (
    <div className="card page-skeleton" role="status" aria-live="polite" style={{ minHeight: '360px' }}>
      <div className="page-skeleton-bar" style={{ height: '24px', width: '35%' }} />
      <div className="page-skeleton-bar" style={{ height: '240px', width: '100%' }} />
      <span className="sr-only">Loading admin module...</span>
    </div>
  );
}

export function AdminDashboard() {
  const [searchParams, setSearchParams] = useSearchParams();
  const rawTab = searchParams.get('tab') as AdminTab | null;
  const tab: AdminTab = rawTab && VALID_ADMIN_TABS.has(rawTab) ? rawTab : 'events';

  const setTab = (nextTab: AdminTab) => {
    const next = new URLSearchParams(searchParams);
    next.set('tab', nextTab);
    setSearchParams(next, { replace: true });
  };

  const tabs: Array<{ id: AdminTab; label: string; icon: typeof CalendarRange }> = [
    { id: 'events', label: 'Events & Rubrics', icon: CalendarRange },
    { id: 'participants', label: 'Delegates & Import', icon: Upload },
    { id: 'submissions', label: 'Submissions', icon: FileCheck2 },
    { id: 'roles', label: 'Roles & Judges', icon: Users },
    { id: 'edit_scores', label: 'Edit Scores', icon: Pencil },
    { id: 'storage', label: 'Storage Nodes', icon: HardDrive },
    { id: 'analytics', label: 'Analytics', icon: BarChart3 },
  ];

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
      <div className="admin-tabs-bar" role="tablist" aria-label="Admin Management Sections">
        {tabs.map((t) => {
          const Icon = t.icon;
          const active = tab === t.id;
          return (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={active}
              className={`admin-subnav-tab ${active ? 'active' : ''}`}
              onClick={() => setTab(t.id)}
            >
              <Icon size={15} aria-hidden="true" />
              {t.label}
            </button>
          );
        })}
      </div>

      <Suspense fallback={<AdminTabSkeleton />}>
        {tab === 'events' && <EventManager onNavigateTab={setTab} />}
        {tab === 'participants' && <ParticipantImport onNavigateTab={setTab} />}
        {tab === 'submissions' && <SubmissionManagement onNavigateTab={setTab} />}
        {tab === 'roles' && <RoleManager />}
        {tab === 'edit_scores' && <AdminScoreEditor />}
        {tab === 'storage' && <StorageManagement />}
        {tab === 'analytics' && <AnalyticsDashboard />}
      </Suspense>
    </div>
  );
}

