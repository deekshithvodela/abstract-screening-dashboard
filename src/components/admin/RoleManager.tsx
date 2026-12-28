import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Copy,
  Download,
  KeyRound,
  Plus,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Trash2,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import { useAuth } from '../../hooks/useAuth';
import { useBodyScrollLock } from '../../hooks/useBodyScrollLock';
import { useDialogA11y } from '../../hooks/useDialogA11y';
import { useEventContext } from '../../hooks/useEventContext';
import {
  createUsernameStaffBatch,
  fetchAllMembersWithRoles,
  MemberWithRoles,
  resetStaffPassword,
  revokeEventRole,
  saveMemberRoleAllocations,
} from '../../services/eventService';
import { syncDriveFolderPermissions } from '../../services/storageAdminService';
import { EventRoleType, Profile } from '../../types/domain';
import { copyPlainText } from '../../utils/clipboard';
import { downloadCsv } from '../../utils/exportCsv';
import {
  formatAccountIdentifier,
  isSimplePasswordValid,
  isSyntheticCredentialEmail,
  isValidPlainUsername,
  normalizePlainUsername,
  SIMPLE_PASSWORD_MIN_LENGTH,
} from '../../utils/usernameAuth';
import { ConfirmModal } from '../common/ConfirmModal';
import { StatusBadge } from '../common/StatusBadge';

type StaffScopeFilter = 'all' | 'admins' | 'chronicles' | 'judges' | 'team_heads';
type AllocatableRoleOption = EventRoleType | 'platform_admin' | 'chronicles_team';
type AllocateDrawerMode = 'google' | 'username';

interface DraftAllocationRow {
  key: string;
  role: AllocatableRoleOption;
  eventId: string;
  allowManualScoreEntry: boolean;
}

interface DraftUsernameAccountRow {
  key: string;
  fullName: string;
  username: string;
  password: string;
}

interface CreatedCredentialSummary {
  fullName: string;
  username: string;
  password: string;
}

function generateReadablePassword(): string {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  const length = 8;
  const bytes = new Uint8Array(length);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

function isUsernameCredentialProfile(profile: Pick<Profile, 'email' | 'auth_type'>): boolean {
  return profile.auth_type === 'username' || isSyntheticCredentialEmail(profile.email);
}

function keyForPair(eventId: string, role: EventRoleType): string {
  return `${eventId}::${role}`;
}

function pairsToSet(selections: Array<{ eventId: string; role: EventRoleType }>): Set<string> {
  return new Set(selections.map((s) => keyForPair(s.eventId, s.role)));
}

function setToPairs(set: Set<string>): Array<{ eventId: string; role: EventRoleType }> {
  return Array.from(set).map((item) => {
    const [eventId, role] = item.split('::');
    return { eventId, role: role as EventRoleType };
  });
}

function isGlobalRoleOption(role: AllocatableRoleOption): boolean {
  return role === 'platform_admin' || role === 'chronicles_team';
}

function getInitials(name: string): string {
  const parts = name
    .trim()
    .replace(/^(dr\.?|prof\.?)\s+/i, '')
    .split(/\s+/)
    .filter(Boolean);
  if (parts.length === 0) return 'ST';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

export function RoleManager() {
  const { profile: currentUser, revalidate } = useAuth();
  const { events } = useEventContext();

  const [members, setMembers] = useState<MemberWithRoles[]>([]);
  const [search, setSearch] = useState('');
  const [scopeFilter, setScopeFilter] = useState<StaffScopeFilter>('all');
  const [eventFilter, setEventFilter] = useState<string>('all');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ text: string; type: 'success' | 'error' } | null>(null);

  // Compact Dropdown Role Builder (collapsed by default behind "+ Allocate Roles" button)
  const [allocateOpen, setAllocateOpen] = useState(false);
  const [allocateMode, setAllocateMode] = useState<AllocateDrawerMode>('google');
  const [email, setEmail] = useState('');
  const [fullName, setFullName] = useState('');
  const [batchAccounts, setBatchAccounts] = useState<DraftUsernameAccountRow[]>([
    { key: 'acc-initial', fullName: '', username: '', password: '' },
  ]);
  const [createdHandover, setCreatedHandover] = useState<CreatedCredentialSummary[] | null>(null);
  const [handoverCopied, setHandoverCopied] = useState(false);
  const [draftRows, setDraftRows] = useState<DraftAllocationRow[]>([
    { key: 'row-initial', role: 'judge', eventId: '', allowManualScoreEntry: false },
  ]);

  // Edit existing staff member modal
  const [editingMember, setEditingMember] = useState<MemberWithRoles | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<{
    roleId: string;
    memberEmail: string;
    roleLabel: string;
  } | null>(null);
  const [modalName, setModalName] = useState('');
  const [modalAdmin, setModalAdmin] = useState(false);
  const [modalChronicles, setModalChronicles] = useState(false);
  const [modalActive, setModalActive] = useState(true);
  const [modalPairs, setModalPairs] = useState<Set<string>>(() => new Set());
  const [modalManualJudgeEvents, setModalManualJudgeEvents] = useState<Set<string>>(
    () => new Set(),
  );
  const [modalNewPassword, setModalNewPassword] = useState('');
  const [modalPasswordMsg, setModalPasswordMsg] = useState<{
    text: string;
    type: 'success' | 'error';
  } | null>(null);
  const roleModalRef = useRef<HTMLDivElement>(null);

  useBodyScrollLock(Boolean(editingMember));
  useDialogA11y({
    open: Boolean(editingMember),
    onClose: () => setEditingMember(null),
    disabled: busy,
    dialogRef: roleModalRef,
  });

  const defaultEventId = events[0]?.id ?? '';
  useEffect(() => {
    if (!defaultEventId) return;
    setDraftRows((prev) => {
      const needsDefault = prev.some((row) => !isGlobalRoleOption(row.role) && !row.eventId);
      if (!needsDefault) return prev;
      return prev.map((row) =>
        !isGlobalRoleOption(row.role) && !row.eventId
          ? { ...row, eventId: defaultEventId }
          : row,
      );
    });
  }, [defaultEventId]);

  const loadMembers = useCallback(async () => {
    setLoading(true);
    try {
      const list = await fetchAllMembersWithRoles();
      setMembers(list);
    } catch (err) {
      setMsg({
        text: err instanceof Error ? err.message : 'Failed loading staff directory',
        type: 'error',
      });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadMembers();
  }, [loadMembers]);

  useEffect(() => {
    if (!editingMember) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        setEditingMember(null);
      }
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [editingMember, busy]);

  const handleAddDraftRow = () => {
    setDraftRows((prev) => [
      ...prev,
      {
        key: `row-${Date.now()}-${prev.length}`,
        role: 'judge',
        eventId: events[0]?.id ?? '',
        allowManualScoreEntry: false,
      },
    ]);
  };

  const handleUpdateDraftRow = (
    rowKey: string,
    patch: Partial<Pick<DraftAllocationRow, 'role' | 'eventId' | 'allowManualScoreEntry'>>,
  ) => {
    setDraftRows((prev) =>
      prev.map((r) => {
        if (r.key !== rowKey) return r;
        const nextRole = patch.role ?? r.role;
        const nextEventId = isGlobalRoleOption(nextRole)
          ? ''
          : patch.eventId ?? (r.eventId || events[0]?.id || '');
        const nextManual =
          nextRole === 'judge'
            ? patch.allowManualScoreEntry ?? r.allowManualScoreEntry
            : false;
        return {
          ...r,
          role: nextRole,
          eventId: nextEventId,
          allowManualScoreEntry: nextManual,
        };
      }),
    );
  };

  const handleRemoveDraftRow = (rowKey: string) => {
    setDraftRows((prev) => (prev.length > 1 ? prev.filter((r) => r.key !== rowKey) : prev));
  };

  const handleAddBatchAccountRow = () => {
    setBatchAccounts((prev) => [
      ...prev,
      {
        key: `acc-${Date.now()}-${prev.length}`,
        fullName: '',
        username: '',
        password: '',
      },
    ]);
  };

  const handleUpdateBatchAccountRow = (
    rowKey: string,
    patch: Partial<Pick<DraftUsernameAccountRow, 'fullName' | 'username' | 'password'>>,
  ) => {
    setBatchAccounts((prev) =>
      prev.map((row) => (row.key === rowKey ? { ...row, ...patch } : row)),
    );
  };

  const handleRemoveBatchAccountRow = (rowKey: string) => {
    setBatchAccounts((prev) => (prev.length > 1 ? prev.filter((r) => r.key !== rowKey) : prev));
  };

  const handleCopyHandoverCredentials = async () => {
    if (!createdHandover || createdHandover.length === 0) return;
    const text = createdHandover
      .map((item) => `${item.fullName} | Username: ${item.username} | Password: ${item.password}`)
      .join('\n');
    try {
      await copyPlainText(text);
      setHandoverCopied(true);
      window.setTimeout(() => setHandoverCopied(false), 2500);
    } catch (err) {
      setMsg({
        text: err instanceof Error ? err.message : 'Unable to copy credentials',
        type: 'error',
      });
    }
  };

  const handleDownloadHandoverCsv = () => {
    if (!createdHandover || createdHandover.length === 0) return;
    downloadCsv(
      'judge_username_credentials.csv',
      ['Full Name', 'Username', 'Password'],
      createdHandover.map((item) => [item.fullName, item.username, item.password]),
    );
  };

  const finalizeRoleUpdate = async (baseSuccessText: string, affectedEmail: string) => {
    await loadMembers();
    if (currentUser?.email.toLowerCase() === affectedEmail.toLowerCase()) {
      await revalidate();
    }
    try {
      const syncRes = await syncDriveFolderPermissions();
      if (syncRes.warnings.length > 0) {
        setMsg({
          text: `${baseSuccessText} Drive sync note: ${syncRes.warnings[0]}`,
          type: 'success',
        });
        return;
      }
      if (syncRes.grantedCount > 0 || syncRes.revokedCount > 0) {
        setMsg({
          text: `${baseSuccessText} Drive folder view access updated (${syncRes.grantedCount} granted, ${syncRes.revokedCount} removed).`,
          type: 'success',
        });
        return;
      }
    } catch {
      // Non-blocking: DB role change is already committed; admin can re-sync in Storage Management
    }
    setMsg({ text: baseSuccessText, type: 'success' });
  };

  const handleQuickAllocateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setMsg(null);
    try {
      if (allocateMode === 'username') {
        const preparedAccounts = batchAccounts.map((acc, idx) => {
          const cleanName = acc.fullName.trim();
          const cleanUsername = normalizePlainUsername(acc.username);
          if (!cleanName) {
            throw new Error(`Account #${idx + 1}: Full Name is required.`);
          }
          if (!isValidPlainUsername(cleanUsername)) {
            throw new Error(
              `Account #${idx + 1}: Username must be 3–32 characters using letters, numbers, dots, hyphens, or underscores (no @ needed).`,
            );
          }
          if (!isSimplePasswordValid(acc.password)) {
            throw new Error(
              `Account #${idx + 1}: Password must be at least ${SIMPLE_PASSWORD_MIN_LENGTH} characters long.`,
            );
          }
          return {
            fullName: cleanName,
            username: cleanUsername,
            password: acc.password,
          };
        });

        let batchAdmin = false;
        let batchChronicles = false;
        const batchPairs = new Set<string>();
        const batchManualJudges = new Set<string>();
        for (const row of draftRows) {
          if (row.role === 'platform_admin') {
            batchAdmin = true;
          } else if (row.role === 'chronicles_team') {
            batchChronicles = true;
          } else {
            const targetEventId = row.eventId || events[0]?.id;
            if (!targetEventId) {
              throw new Error('Select an event for event-scoped roles (Judge / Team Head).');
            }
            batchPairs.add(keyForPair(targetEventId, row.role));
            if (row.role === 'judge' && row.allowManualScoreEntry) {
              batchManualJudges.add(targetEventId);
            }
          }
        }

        const created = await createUsernameStaffBatch({
          accounts: preparedAccounts,
          isPlatformAdmin: batchAdmin,
          isChroniclesTeam: batchChronicles,
          assignments: setToPairs(batchPairs).map((a) => ({
            ...a,
            allowManualScoreEntry:
              a.role === 'judge' && batchManualJudges.has(a.eventId),
          })),
        });

        setCreatedHandover(
          created.map((item, idx) => ({
            fullName: item.fullName,
            username: item.username,
            password: preparedAccounts[idx]?.password ?? '',
          })),
        );
        setHandoverCopied(false);
        setBatchAccounts([{ key: `acc-${Date.now()}`, fullName: '', username: '', password: '' }]);
        setDraftRows([
          {
            key: `row-${Date.now()}`,
            role: 'judge',
            eventId: events[0]?.id ?? '',
            allowManualScoreEntry: false,
          },
        ]);
        setAllocateOpen(false);
        await loadMembers();
        setMsg({
          text: `Created ${created.length} username ${created.length === 1 ? 'account' : 'accounts'} and assigned roles.`,
          type: 'success',
        });
        return;
      }

      const cleanEmail = email.trim().toLowerCase();
      const existingMember = members.find(
        (m) => m.profile.email.toLowerCase() === cleanEmail,
      );

      let nextAdmin = Boolean(existingMember?.profile.is_platform_admin);
      let nextChronicles = Boolean(existingMember?.profile.is_chronicles_team);
      const mergedPairs = pairsToSet(
        (existingMember?.eventRoles ?? [])
          .filter((er) => er.is_active)
          .map((er) => ({ eventId: er.event_id, role: er.role })),
      );
      const mergedManualJudgeEvents = new Set<string>(
        (existingMember?.eventRoles ?? [])
          .filter((er) => er.is_active && er.role === 'judge' && Boolean(er.allow_manual_score_entry))
          .map((er) => er.event_id),
      );

      for (const row of draftRows) {
        if (row.role === 'platform_admin') {
          nextAdmin = true;
        } else if (row.role === 'chronicles_team') {
          nextChronicles = true;
        } else {
          const targetEventId = row.eventId || events[0]?.id;
          if (!targetEventId) {
            throw new Error('Select an event for event-scoped roles (Judge / Team Head).');
          }
          mergedPairs.add(keyForPair(targetEventId, row.role));
          if (row.role === 'judge' && row.allowManualScoreEntry) {
            mergedManualJudgeEvents.add(targetEventId);
          }
        }
      }

      await saveMemberRoleAllocations({
        email: cleanEmail,
        fullName: fullName.trim() || existingMember?.profile.full_name,
        isPlatformAdmin: nextAdmin,
        isChroniclesTeam: nextChronicles,
        eventRoleSelections: setToPairs(mergedPairs).map((sel) => ({
          ...sel,
          allowManualScoreEntry:
            sel.role === 'judge' && mergedManualJudgeEvents.has(sel.eventId),
        })),
      });

      setEmail('');
      setFullName('');
      setDraftRows([
        {
          key: `row-${Date.now()}`,
          role: 'judge',
          eventId: events[0]?.id ?? '',
          allowManualScoreEntry: false,
        },
      ]);
      setAllocateOpen(false);
      await finalizeRoleUpdate(`Allocated roles for ${cleanEmail} cleanly.`, cleanEmail);
    } catch (err) {
      setMsg({
        text: err instanceof Error ? err.message : 'Role allocation failed',
        type: 'error',
      });
    } finally {
      setBusy(false);
    }
  };

  const togglePairInModalSet = (
    prev: Set<string>,
    eventId: string,
    role: EventRoleType,
  ): Set<string> => {
    const next = new Set(prev);
    const key = keyForPair(eventId, role);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  };

  const toggleManualJudgeEventInSet = (prev: Set<string>, eventId: string): Set<string> => {
    const next = new Set(prev);
    if (next.has(eventId)) next.delete(eventId);
    else next.add(eventId);
    return next;
  };

  const openEditModal = (m: MemberWithRoles) => {
    setEditingMember(m);
    setModalName(m.profile.full_name);
    setModalAdmin(Boolean(m.profile.is_platform_admin));
    setModalChronicles(Boolean(m.profile.is_chronicles_team));
    setModalActive(Boolean(m.profile.is_active));
    setModalNewPassword('');
    setModalPasswordMsg(null);
    setModalPairs(
      pairsToSet(
        m.eventRoles
          .filter((r) => r.is_active)
          .map((r) => ({ eventId: r.event_id, role: r.role })),
      ),
    );
    setModalManualJudgeEvents(
      new Set(
        m.eventRoles
          .filter((r) => r.is_active && r.role === 'judge' && Boolean(r.allow_manual_score_entry))
          .map((r) => r.event_id),
      ),
    );
  };

  const handleResetModalPassword = async () => {
    if (!editingMember) return;
    if (!isSimplePasswordValid(modalNewPassword)) {
      setModalPasswordMsg({
        text: `Password must be at least ${SIMPLE_PASSWORD_MIN_LENGTH} characters long.`,
        type: 'error',
      });
      return;
    }
    setBusy(true);
    setModalPasswordMsg(null);
    try {
      await resetStaffPassword(editingMember.profile.id, modalNewPassword);
      const displayId = formatAccountIdentifier(editingMember.profile);
      setModalNewPassword('');
      setModalPasswordMsg({
        text: `Password updated for ${displayId}. Share the new password with this member.`,
        type: 'success',
      });
    } catch (err) {
      setModalPasswordMsg({
        text: err instanceof Error ? err.message : 'Unable to reset password',
        type: 'error',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleSaveModal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingMember) return;
    setBusy(true);
    setMsg(null);
    try {
      await saveMemberRoleAllocations({
        email: editingMember.profile.email,
        fullName: modalName,
        isPlatformAdmin: modalAdmin,
        isChroniclesTeam: modalChronicles,
        isActive: modalActive,
        eventRoleSelections: setToPairs(modalPairs).map((sel) => ({
          ...sel,
          allowManualScoreEntry:
            sel.role === 'judge' && modalManualJudgeEvents.has(sel.eventId),
        })),
      });
      const editedEmail = editingMember.profile.email;
      const editedLabel = formatAccountIdentifier(editingMember.profile);
      setEditingMember(null);
      await finalizeRoleUpdate(`Updated role allocations for ${editedLabel}.`, editedEmail);
    } catch (err) {
      setMsg({
        text: err instanceof Error ? err.message : 'Failed updating member roles',
        type: 'error',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmQuickRevoke = async () => {
    if (!revokeTarget) return;
    setBusy(true);
    setMsg(null);
    try {
      await revokeEventRole(revokeTarget.roleId);
      const emailTarget = revokeTarget.memberEmail;
      setRevokeTarget(null);
      await finalizeRoleUpdate(`Revoked event role for ${emailTarget}.`, emailTarget);
    } catch (err) {
      setMsg({
        text: err instanceof Error ? err.message : 'Revoke failed',
        type: 'error',
      });
    } finally {
      setBusy(false);
    }
  };

  // Staff-only directory: exclude pure delegates who hold zero admin/chronicles/event roles
  const staffMembers = useMemo(
    () =>
      members.filter(
        (m) =>
          m.profile.is_platform_admin ||
          m.profile.is_chronicles_team ||
          m.eventRoles.length > 0,
      ),
    [members],
  );

  const staffCounts = useMemo(() => {
    const admins = staffMembers.filter((m) => m.profile.is_platform_admin).length;
    const chronicles = staffMembers.filter((m) => m.profile.is_chronicles_team).length;
    const judges = staffMembers.filter((m) => m.eventRoles.some((r) => r.role === 'judge')).length;
    const teamHeads = staffMembers.filter((m) =>
      m.eventRoles.some((r) => r.role === 'team_head'),
    ).length;
    return { total: staffMembers.length, admins, chronicles, judges, teamHeads };
  }, [staffMembers]);

  const filteredStaff = useMemo(() => {
    const q = search.trim().toLowerCase();
    return staffMembers.filter((m) => {
      if (scopeFilter === 'admins' && !m.profile.is_platform_admin) return false;
      if (scopeFilter === 'chronicles' && !m.profile.is_chronicles_team) return false;
      if (scopeFilter === 'judges' && !m.eventRoles.some((r) => r.role === 'judge')) return false;
      if (scopeFilter === 'team_heads' && !m.eventRoles.some((r) => r.role === 'team_head')) {
        return false;
      }

      if (
        eventFilter !== 'all' &&
        !m.profile.is_platform_admin &&
        !m.eventRoles.some((r) => r.event_id === eventFilter)
      ) {
        return false;
      }

      if (!q) return true;
      const roleText = m.eventRoles
        .map((r) => `${r.events?.name ?? ''} ${r.role}`)
        .join(' ')
        .toLowerCase();
      const identifier = formatAccountIdentifier(m.profile).toLowerCase();
      return (
        m.profile.full_name.toLowerCase().includes(q) ||
        identifier.includes(q) ||
        m.profile.email.toLowerCase().includes(q) ||
        (m.profile.department ?? '').toLowerCase().includes(q) ||
        (m.profile.college ?? '').toLowerCase().includes(q) ||
        roleText.includes(q)
      );
    });
  }, [staffMembers, search, scopeFilter, eventFilter]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      {msg && (
        <div
          className={`alert ${msg.type}`}
          role={msg.type === 'error' ? 'alert' : 'status'}
          aria-live={msg.type === 'error' ? 'assertive' : 'polite'}
          style={{ marginBottom: 0 }}
        >
          {msg.text}
        </div>
      )}

      {/* Expandable Role Allocation Drawer Card (triggered via "+ Allocate Roles") */}
      {allocateOpen && (
        <div className="card">
          <div className="section-header">
            <div>
              <h2 style={{ fontSize: '17px' }}>Allocate Staff &amp; Admin Roles</h2>
              <p style={{ fontSize: '12px', color: 'var(--text-muted)', fontWeight: 400 }}>
                Select Role and Event via dropdowns, or click <strong>+ Add More Role</strong> to
                assign multiple roles and events (including Platform Admin &amp; Chronicles) in one
                step.
              </p>
            </div>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setAllocateOpen(false)}
            >
              <X size={14} aria-hidden="true" /> Close
            </button>
          </div>

          <form
            onSubmit={handleQuickAllocateSubmit}
            style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}
          >
            <div
              role="tablist"
              aria-label="Account creation method"
              style={{
                display: 'flex',
                gap: '8px',
                flexWrap: 'wrap',
              }}
            >
              <button
                type="button"
                role="tab"
                aria-selected={allocateMode === 'google'}
                className={`plasma-filter-pill ${allocateMode === 'google' ? 'active' : ''}`}
                onClick={() => setAllocateMode('google')}
              >
                Google Account (Email)
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={allocateMode === 'username'}
                className={`plasma-filter-pill ${allocateMode === 'username' ? 'active' : ''}`}
                onClick={() => setAllocateMode('username')}
              >
                Create Username Accounts
              </button>
            </div>

            {allocateMode === 'google' ? (
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 220px), 1fr))',
                  gap: '12px',
                }}
              >
                <div>
                  <label className="field-label" htmlFor="role-alloc-email">
                    Google Email *
                  </label>
                  <input
                    id="role-alloc-email"
                    type="email"
                    required
                    className="input"
                    placeholder="member@example.com"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                  />
                </div>
                <div>
                  <label className="field-label">Full Name</label>
                  <input
                    type="text"
                    className="input"
                    placeholder="Dr. Full Name"
                    value={fullName}
                    onChange={(e) => setFullName(e.target.value)}
                  />
                </div>
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
                  Create one or more plain-text username &amp; password accounts without email
                  addresses (no <code>@</code> needed; passwords require 6+ characters). All
                  selected roles below will apply to each new account.
                </div>

                {batchAccounts.map((acc, idx) => (
                  <div
                    key={acc.key}
                    style={{
                      display: 'grid',
                      gridTemplateColumns:
                        'repeat(auto-fit, minmax(min(100%, 170px), 1fr))',
                      gap: '10px',
                      alignItems: 'end',
                      padding: '10px 12px',
                      borderRadius: '8px',
                      background: 'var(--surface-subtle)',
                      border: '1px solid var(--border)',
                    }}
                  >
                    <div>
                      <label className="field-label" htmlFor={`batch-name-${acc.key}`}>
                        Full Name #{idx + 1} *
                      </label>
                      <input
                        id={`batch-name-${acc.key}`}
                        type="text"
                        required
                        className="input"
                        placeholder="e.g. Dr. Judge One"
                        value={acc.fullName}
                        onChange={(e) =>
                          handleUpdateBatchAccountRow(acc.key, { fullName: e.target.value })
                        }
                      />
                    </div>

                    <div>
                      <label className="field-label" htmlFor={`batch-user-${acc.key}`}>
                        Username #{idx + 1} *
                      </label>
                      <input
                        id={`batch-user-${acc.key}`}
                        type="text"
                        required
                        autoCapitalize="none"
                        spellCheck={false}
                        className="input"
                        placeholder="e.g. judge01"
                        value={acc.username}
                        onChange={(e) =>
                          handleUpdateBatchAccountRow(acc.key, { username: e.target.value })
                        }
                      />
                    </div>

                    <div>
                      <label className="field-label" htmlFor={`batch-pass-${acc.key}`}>
                        Password #{idx + 1} *
                      </label>
                      <div style={{ display: 'flex', gap: '6px' }}>
                        <input
                          id={`batch-pass-${acc.key}`}
                          type="text"
                          required
                          autoCapitalize="none"
                          spellCheck={false}
                          className="input"
                          placeholder="Min 6 chars"
                          value={acc.password}
                          onChange={(e) =>
                            handleUpdateBatchAccountRow(acc.key, { password: e.target.value })
                          }
                        />
                        <button
                          type="button"
                          className="btn btn-sm"
                          title="Generate simple 8-character password"
                          aria-label={`Generate Password #${idx + 1}`}
                          onClick={() =>
                            handleUpdateBatchAccountRow(acc.key, {
                              password: generateReadablePassword(),
                            })
                          }
                        >
                          <RefreshCw size={13} aria-hidden="true" /> Generate
                        </button>
                        {batchAccounts.length > 1 && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            aria-label={`Remove Account Row ${idx + 1}`}
                            title="Remove this account row"
                            style={{ padding: '0', width: '36px', flexShrink: 0 }}
                            onClick={() => handleRemoveBatchAccountRow(acc.key)}
                          >
                            <Trash2 size={14} />
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                ))}

                <div>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={busy}
                    onClick={handleAddBatchAccountRow}
                  >
                    <Plus size={14} aria-hidden="true" /> Add Another Account
                  </button>
                </div>
              </div>
            )}

            {/* Dynamic Role + Event Dropdown Rows with fixed column tracks (no width jump) */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              {draftRows.map((row, idx) => {
                const isGlobal = isGlobalRoleOption(row.role);
                return (
                  <div
                    key={row.key}
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'minmax(170px, 1fr) minmax(170px, 1fr) 36px',
                      gap: '10px',
                      alignItems: 'end',
                      padding: '10px 12px',
                      borderRadius: '8px',
                      background: 'var(--surface-subtle)',
                      border: '1px solid var(--border)',
                    }}
                  >
                    <div>
                      <label className="field-label">Role #{idx + 1}</label>
                      <select
                        aria-label={`Role Row ${idx + 1}`}
                        className="select"
                        value={row.role}
                        onChange={(e) =>
                          handleUpdateDraftRow(row.key, {
                            role: e.target.value as AllocatableRoleOption,
                          })
                        }
                      >
                        <option value="judge">Judge (Blinded)</option>
                        <option value="team_head">Team Head (Oversight)</option>
                        <option value="platform_admin">Platform Administrator (Global)</option>
                        <option value="chronicles_team">Kakatiya Chronicles Team (Global)</option>
                      </select>
                    </div>

                    <div>
                      <label className="field-label">Event #{idx + 1}</label>
                      {isGlobal ? (
                        <select
                          aria-label={`Event Row ${idx + 1}`}
                          className="select"
                          disabled
                          value=""
                        >
                          <option value="">Global — All Events</option>
                        </select>
                      ) : (
                        <select
                          aria-label={`Event Row ${idx + 1}`}
                          className="select"
                          value={row.eventId || events[0]?.id || ''}
                          onChange={(e) =>
                            handleUpdateDraftRow(row.key, { eventId: e.target.value })
                          }
                        >
                          {events.map((ev) => (
                            <option key={ev.id} value={ev.id}>
                              {ev.name}
                            </option>
                          ))}
                        </select>
                      )}
                    </div>

                    {draftRows.length > 1 ? (
                      <button
                        type="button"
                        className="btn btn-sm"
                        aria-label={`Remove Role Row ${idx + 1}`}
                        onClick={() => handleRemoveDraftRow(row.key)}
                        title="Remove this role row"
                        style={{ padding: '0', width: '36px', height: '36px' }}
                      >
                        <Trash2 size={14} />
                      </button>
                    ) : (
                      <div style={{ width: '36px', height: '36px' }} aria-hidden="true" />
                    )}

                    {row.role === 'judge' && (
                      <label
                        style={{
                          gridColumn: '1 / -1',
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '8px',
                          fontSize: '12.5px',
                          cursor: 'pointer',
                          color: 'var(--text)',
                          paddingTop: '2px',
                        }}
                      >
                        <input
                          type="checkbox"
                          aria-label={`Manual Score Entry Row ${idx + 1}`}
                          checked={row.allowManualScoreEntry}
                          onChange={(e) =>
                            handleUpdateDraftRow(row.key, {
                              allowManualScoreEntry: e.target.checked,
                            })
                          }
                        />
                        <span>
                          <strong>Manual Score Entry Override</strong>{' '}
                          <span style={{ color: 'var(--text-muted)' }}>
                            (enter direct numeric scores without buttons or criterion weightage)
                          </span>
                        </span>
                      </label>
                    )}
                  </div>
                );
              })}
            </div>

            <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', alignItems: 'center' }}>
              <button
                type="button"
                className="btn btn-sm"
                disabled={busy}
                onClick={handleAddDraftRow}
              >
                <Plus size={14} /> Add More Role
              </button>
              <button type="submit" className="btn btn-primary btn-sm" disabled={busy}>
                <UserPlus size={14} />{' '}
                {allocateMode === 'username'
                  ? 'Create Accounts & Allocate Roles'
                  : 'Save & Allocate Roles'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* One-time Created Username Credentials Handover Summary */}
      {createdHandover && createdHandover.length > 0 && (
        <div className="card" role="region" aria-label="Newly Created Credentials">
          <div className="section-header" style={{ marginBottom: '10px' }}>
            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <KeyRound size={17} color="var(--primary)" aria-hidden="true" />
                <h3 style={{ fontSize: '16px' }}>
                  Newly Created Credentials ({createdHandover.length})
                </h3>
              </div>
              <p style={{ fontSize: '12px', color: 'var(--text-muted)', fontWeight: 400 }}>
                Copy or download these credentials now to share with your judges. Passwords cannot be
                retrieved later after dismissing this panel.
              </p>
            </div>

            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn btn-sm"
                onClick={handleCopyHandoverCredentials}
              >
                <Copy size={13} aria-hidden="true" />{' '}
                {handoverCopied ? 'Copied!' : 'Copy All Credentials'}
              </button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={handleDownloadHandoverCsv}
              >
                <Download size={13} aria-hidden="true" /> Download Credentials CSV
              </button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setCreatedHandover(null)}
              >
                <X size={13} aria-hidden="true" /> Dismiss
              </button>
            </div>
          </div>

          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Full Name</th>
                  <th>Username</th>
                  <th>Password</th>
                </tr>
              </thead>
              <tbody>
                {createdHandover.map((item) => (
                  <tr key={item.username}>
                    <td>
                      <strong>{item.fullName}</strong>
                    </td>
                    <td>
                      <code>{item.username}</code>
                    </td>
                    <td>
                      <code>{item.password}</code>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Database-Style Staff & RBAC Directory (Delegates completely excluded) */}
      <div className="card">
        <div className="section-header" style={{ marginBottom: '12px' }}>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <Users size={18} color="var(--primary)" />
              <h2 style={{ fontSize: '17px' }}>
                Staff, Judges &amp; Admins ({filteredStaff.length})
              </h2>
            </div>
            <p style={{ fontSize: '12px', color: 'var(--text-muted)', fontWeight: 400 }}>
              Structured RBAC permissions matrix across global administration and per-event judging.
            </p>
          </div>

          <button
            type="button"
            className={`btn btn-sm ${allocateOpen ? '' : 'btn-primary'}`}
            onClick={() => setAllocateOpen((v) => !v)}
          >
            {allocateOpen ? (
              <>
                <X size={14} aria-hidden="true" /> Close Role Builder
              </>
            ) : (
              <>
                <UserPlus size={14} aria-hidden="true" /> Allocate Roles
              </>
            )}
          </button>
        </div>

        {/* Unified Database Grid Toolbar (Interactive Scope Filter Pills + Event + Search) */}
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: '10px',
            flexWrap: 'wrap',
            marginBottom: '12px',
          }}
        >
          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }} role="group" aria-label="Filter staff by permission role">
            {(
              [
                { id: 'all', label: `All (${staffCounts.total})` },
                { id: 'admins', label: `Admins (${staffCounts.admins})` },
                { id: 'chronicles', label: `Chronicles (${staffCounts.chronicles})` },
                { id: 'judges', label: `Judges (${staffCounts.judges})` },
                { id: 'team_heads', label: `Team Heads (${staffCounts.teamHeads})` },
              ] as Array<{ id: StaffScopeFilter; label: string }>
            ).map((pill) => (
              <button
                key={pill.id}
                type="button"
                aria-pressed={scopeFilter === pill.id}
                className={`plasma-filter-pill ${scopeFilter === pill.id ? 'active' : ''}`}
                onClick={() => setScopeFilter(pill.id)}
              >
                {pill.label}
              </button>
            ))}
          </div>

          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center', flex: '1 1 280px', justifyContent: 'flex-end' }}>
            <select
              aria-label="Filter Roles by Event"
              className="select"
              style={{ width: 'auto', minWidth: '150px' }}
              value={eventFilter}
              onChange={(e) => setEventFilter(e.target.value)}
            >
              <option value="all">All Events</option>
              {events.map((ev) => (
                <option key={ev.id} value={ev.id}>
                  {ev.name}
                </option>
              ))}
            </select>
            <div style={{ position: 'relative', width: 'min(100%, 240px)', flex: '1 1 180px' }}>
              <Search
                size={14}
                aria-hidden="true"
                style={{
                  position: 'absolute',
                  left: '10px',
                  top: '50%',
                  transform: 'translateY(-50%)',
                  color: 'var(--text-muted)',
                  pointerEvents: 'none',
                }}
              />
              <input
                aria-label="Search staff members"
                className="input"
                style={{ paddingLeft: '30px' }}
                placeholder="Search name, username, email, event..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
          </div>
        </div>

        {loading ? (
          <div className="table-skeleton" role="status" aria-live="polite" aria-label="Loading staff directory">
            <div className="table-skeleton-row" />
            <div className="table-skeleton-row" />
            <div className="table-skeleton-row" />
            <div className="table-skeleton-row" />
            <span className="sr-only">Loading staff directory...</span>
          </div>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Member</th>
                  <th>Global Scope</th>
                  <th>Event Assignments</th>
                  <th>State</th>
                  <th className="col-actions">Actions</th>
                </tr>
              </thead>
              <tbody>
                {filteredStaff.map((m) => {
                  const isSelf =
                    currentUser?.email.toLowerCase() === m.profile.email.toLowerCase();
                  const displayIdentifier = formatAccountIdentifier(m.profile);
                  const isUsernameAcct = isUsernameCredentialProfile(m.profile);
                  return (
                    <tr key={m.profile.id}>
                      <td>
                        <div className="member-cell">
                          <div className="member-avatar" aria-hidden="true">
                            {getInitials(m.profile.full_name)}
                          </div>
                          <div className="member-meta">
                            <div className="member-name-row">
                              <span>{m.profile.full_name}</span>
                              {isUsernameAcct && (
                                <span
                                  style={{
                                    fontSize: '10.5px',
                                    padding: '1px 6px',
                                    borderRadius: '4px',
                                    background: 'var(--surface-subtle)',
                                    border: '1px solid var(--border)',
                                    color: 'var(--text-muted)',
                                    fontWeight: 600,
                                  }}
                                >
                                  Username Login
                                </span>
                              )}
                              {isSelf && (
                                <span
                                  style={{
                                    fontSize: '10.5px',
                                    padding: '1px 5px',
                                    borderRadius: '4px',
                                    background: 'var(--primary-soft)',
                                    color: 'var(--primary)',
                                    fontWeight: 700,
                                  }}
                                >
                                  You
                                </span>
                              )}
                            </div>
                            <div className="member-email">{displayIdentifier}</div>
                          </div>
                        </div>
                      </td>
                      <td>
                        <div style={{ display: 'flex', gap: '5px', flexWrap: 'wrap' }}>
                          {m.profile.is_platform_admin && (
                            <span className="rbac-chip admin">
                              <span className="rbac-chip-dot" aria-hidden="true" />
                              Platform Admin
                            </span>
                          )}
                          {m.profile.is_chronicles_team && (
                            <span className="rbac-chip chronicles">
                              <span className="rbac-chip-dot" aria-hidden="true" />
                              Chronicles Team
                            </span>
                          )}
                          {!m.profile.is_platform_admin && !m.profile.is_chronicles_team && (
                            <span style={{ fontSize: '12px', color: 'var(--text-muted)' }}>—</span>
                          )}
                        </div>
                      </td>
                      <td>
                        <div style={{ display: 'flex', gap: '5px', flexWrap: 'wrap' }}>
                          {m.eventRoles.map((er) => {
                            const roleTitle =
                              er.role === 'team_head' ? 'Team Head' : 'Judge';
                            return (
                              <span
                                key={er.id}
                                className={`rbac-chip ${er.role === 'team_head' ? 'team_head' : 'judge'}`}
                              >
                                <span className="rbac-chip-dot" aria-hidden="true" />
                                <span>
                                  {er.events?.name ?? er.event_id} · {roleTitle}
                                  {er.role === 'judge' && er.allow_manual_score_entry
                                    ? ' · Manual Score'
                                    : ''}
                                </span>
                                <button
                                  type="button"
                                  className="rbac-chip-revoke"
                                  aria-label={`Revoke ${er.role} on ${er.events?.name ?? er.event_id} for ${displayIdentifier}`}
                                  disabled={busy}
                                  onClick={() =>
                                    setRevokeTarget({
                                      roleId: er.id,
                                      memberEmail: displayIdentifier,
                                      roleLabel: `${er.events?.name ?? er.event_id}: ${roleTitle}`,
                                    })
                                  }
                                >
                                  ×
                                </button>
                              </span>
                            );
                          })}
                          {m.eventRoles.length === 0 && (
                            <span style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
                              No event-specific roles
                            </span>
                          )}
                        </div>
                      </td>
                      <td>
                        <StatusBadge status={m.profile.is_active ? 'active' : 'archived'} />
                      </td>
                      <td className="col-actions">
                        <button
                          type="button"
                          className="btn btn-sm"
                          aria-label={`Manage roles for ${displayIdentifier}`}
                          onClick={() => openEditModal(m)}
                        >
                          <SlidersHorizontal size={13} aria-hidden="true" />
                          Manage
                        </button>
                      </td>
                    </tr>
                  );
                })}
                {filteredStaff.length === 0 && (
                  <tr>
                    <td colSpan={5} style={{ textAlign: 'center', padding: '18px' }}>
                      No staff members or administrators match this filter.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Portaled Scroll-Locked Member Role Allocation Modal */}
      {editingMember &&
        createPortal(
          <div
            className="modal-backdrop"
            role="dialog"
            aria-modal="true"
            aria-labelledby="allocate-roles-modal-title"
            onClick={(e) => {
              if (e.target === e.currentTarget && !busy) setEditingMember(null);
            }}
          >
            <div
              className="modal-card"
              ref={roleModalRef}
              tabIndex={-1}
              style={{ maxWidth: 'min(100%, 640px)' }}
            >
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: '10px',
                  marginBottom: '12px',
                  borderBottom: '1px solid var(--border)',
                  paddingBottom: '10px',
                }}
              >
                <div>
                  <h3 id="allocate-roles-modal-title" style={{ fontSize: '17px' }}>
                    Allocate roles for {editingMember.profile.full_name}
                  </h3>
                  <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
                    {isUsernameCredentialProfile(editingMember.profile)
                      ? `Username: ${formatAccountIdentifier(editingMember.profile)}`
                      : editingMember.profile.email}
                  </div>
                </div>
                <button
                  type="button"
                  className="btn btn-sm"
                  aria-label="Close allocate member roles modal"
                  disabled={busy}
                  onClick={() => setEditingMember(null)}
                >
                  <X size={15} aria-hidden="true" /> Close
                </button>
              </div>

              <form onSubmit={handleSaveModal} style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
                <div>
                  <label className="field-label">Full Name</label>
                  <input
                    type="text"
                    required
                    className="input"
                    value={modalName}
                    onChange={(e) => setModalName(e.target.value)}
                  />
                </div>

                <div
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '8px',
                    padding: '12px',
                    borderRadius: '8px',
                    background: 'var(--surface-subtle)',
                    border: '1px solid var(--border)',
                  }}
                >
                  <strong style={{ fontSize: '13px' }}>Global Permissions</strong>
                  <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px', cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={modalAdmin}
                      disabled={
                        currentUser?.email.toLowerCase() ===
                        editingMember.profile.email.toLowerCase()
                      }
                      onChange={(e) => setModalAdmin(e.target.checked)}
                    />
                    <span>
                      Platform Administrator (Full Access across all events)
                      {currentUser?.email.toLowerCase() ===
                        editingMember.profile.email.toLowerCase() && (
                        <span style={{ marginLeft: '6px', fontSize: '11px', color: 'var(--text-muted)' }}>
                          (Self-demotion locked)
                        </span>
                      )}
                    </span>
                  </label>
                  <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px', cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={modalChronicles}
                      onChange={(e) => setModalChronicles(e.target.checked)}
                    />
                    <span>Kakatiya Chronicles Editorial Team</span>
                  </label>
                  <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px', cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={modalActive}
                      disabled={
                        currentUser?.email.toLowerCase() ===
                        editingMember.profile.email.toLowerCase()
                      }
                      onChange={(e) => setModalActive(e.target.checked)}
                    />
                    <span>Account Active</span>
                  </label>
                </div>

                <div>
                  <div style={{ fontSize: '13px', fontWeight: 600, marginBottom: '6px' }}>
                    Multi-Event Role Matrix
                  </div>
                  <div className="table-wrap">
                    <table className="data-table">
                      <thead>
                        <tr>
                          <th>Event</th>
                          <th>Judge (Blinded)</th>
                          <th>Team Head (Oversight)</th>
                        </tr>
                      </thead>
                      <tbody>
                        {events.map((ev) => (
                          <tr key={ev.id}>
                            <td>
                              <strong>{ev.name}</strong>
                            </td>
                            <td>
                              <div style={{ display: 'flex', flexDirection: 'column', gap: '5px' }}>
                                <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer' }}>
                                  <input
                                    type="checkbox"
                                    aria-label={`Modal ${ev.name} Judge`}
                                    checked={modalPairs.has(keyForPair(ev.id, 'judge'))}
                                    onChange={() => {
                                      const currentlyChecked = modalPairs.has(keyForPair(ev.id, 'judge'));
                                      setModalPairs((prev) => togglePairInModalSet(prev, ev.id, 'judge'));
                                      if (currentlyChecked) {
                                        setModalManualJudgeEvents((prev) => {
                                          const next = new Set(prev);
                                          next.delete(ev.id);
                                          return next;
                                        });
                                      }
                                    }}
                                  />
                                  <span>Judge</span>
                                </label>
                                <label
                                  style={{
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: '6px',
                                    fontSize: '12px',
                                    color: modalPairs.has(keyForPair(ev.id, 'judge'))
                                      ? 'var(--primary)'
                                      : 'var(--text-muted)',
                                    cursor: modalPairs.has(keyForPair(ev.id, 'judge'))
                                      ? 'pointer'
                                      : 'not-allowed',
                                    paddingLeft: '16px',
                                  }}
                                >
                                  <input
                                    type="checkbox"
                                    aria-label={`Modal ${ev.name} Manual Score Entry`}
                                    disabled={!modalPairs.has(keyForPair(ev.id, 'judge'))}
                                    checked={
                                      modalPairs.has(keyForPair(ev.id, 'judge')) &&
                                      modalManualJudgeEvents.has(ev.id)
                                    }
                                    onChange={() =>
                                      setModalManualJudgeEvents((prev) =>
                                        toggleManualJudgeEventInSet(prev, ev.id),
                                      )
                                    }
                                  />
                                  <span>Manual Score Entry</span>
                                </label>
                              </div>
                            </td>
                            <td>
                              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer' }}>
                                <input
                                  type="checkbox"
                                  aria-label={`Modal ${ev.name} Team Head`}
                                  checked={modalPairs.has(keyForPair(ev.id, 'team_head'))}
                                  onChange={() =>
                                    setModalPairs((prev) =>
                                      togglePairInModalSet(prev, ev.id, 'team_head'),
                                    )
                                  }
                                />
                                <span>Team Head</span>
                              </label>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>

                {isUsernameCredentialProfile(editingMember.profile) && (
                  <div
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '8px',
                      padding: '12px',
                      borderRadius: '8px',
                      background: 'var(--surface-subtle)',
                      border: '1px solid var(--border)',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                      <KeyRound size={14} color="var(--primary)" aria-hidden="true" />
                      <strong style={{ fontSize: '13px' }}>Reset Password</strong>
                    </div>
                    <p style={{ fontSize: '12px', color: 'var(--text-muted)', margin: 0 }}>
                      Update the password for{' '}
                      <code>{formatAccountIdentifier(editingMember.profile)}</code> (minimum 6
                      characters).
                    </p>
                    {modalPasswordMsg && (
                      <div
                        className={`alert ${modalPasswordMsg.type}`}
                        role={modalPasswordMsg.type === 'error' ? 'alert' : 'status'}
                        style={{ marginBottom: 0, padding: '8px 10px', fontSize: '12.5px' }}
                      >
                        {modalPasswordMsg.text}
                      </div>
                    )}
                    <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
                      <input
                        type="text"
                        aria-label="Set New Password"
                        autoCapitalize="none"
                        spellCheck={false}
                        className="input"
                        style={{ flex: '1 1 180px' }}
                        placeholder="Enter new password (min 6 chars)"
                        value={modalNewPassword}
                        onChange={(e) => setModalNewPassword(e.target.value)}
                      />
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={busy}
                        onClick={() => setModalNewPassword(generateReadablePassword())}
                      >
                        <RefreshCw size={13} aria-hidden="true" /> Generate
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm btn-primary"
                        disabled={busy}
                        onClick={handleResetModalPassword}
                      >
                        Reset Password
                      </button>
                    </div>
                  </div>
                )}

                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', marginTop: '6px' }}>
                  <button
                    type="button"
                    className="btn"
                    disabled={busy}
                    onClick={() => setEditingMember(null)}
                  >
                    Cancel
                  </button>
                  <button type="submit" className="btn btn-primary" disabled={busy}>
                    Save Member Roles
                  </button>
                </div>
              </form>
            </div>
          </div>,
          document.body,
        )}

      <ConfirmModal
        open={revokeTarget !== null}
        title="Revoke Event Role"
        description={`Remove "${revokeTarget?.roleLabel}" permission from ${revokeTarget?.memberEmail}?`}
        confirmLabel="Revoke Role"
        variant="warning"
        busy={busy}
        onCancel={() => setRevokeTarget(null)}
        onConfirm={handleConfirmQuickRevoke}
      />
    </div>
  );
}
