import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RoleManager } from '../../src/components/admin/RoleManager';
import { LoginPage } from '../../src/components/auth/LoginPage';
import { TopNav } from '../../src/components/common/TopNav';
import { signInWithUsernamePassword } from '../../src/services/authService';
import {
  localSandbox,
  resetLocalSandbox,
  setLocalTestPersona,
} from '../../src/testing/localSandbox';
import {
  formatAccountIdentifier,
  isSimplePasswordValid,
  isSyntheticCredentialEmail,
  isValidPlainUsername,
  normalizePlainUsername,
  toSyntheticCredentialEmail,
} from '../../src/utils/usernameAuth';

const MOCK_REVALIDATE = vi.fn(async () => {});
let MOCK_AUTH_PROFILE: Record<string, unknown> = {
  id: 'prof-admin',
  full_name: 'Dr. Admin Coordinator',
  email: 'admin@kriti2027.local',
  auth_type: 'google',
  is_platform_admin: true,
  is_chronicles_team: true,
};

vi.mock('../../src/testing/localSandbox', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/testing/localSandbox')>();
  return {
    ...actual,
    isLocalSandboxActive: () => true,
  };
});

vi.mock('../../src/hooks/useAuth', () => ({
  useAuth: () => ({
    profile: MOCK_AUTH_PROFILE,
    eventRoles: [],
    registrations: [],
    revalidate: MOCK_REVALIDATE,
    signOut: vi.fn(),
  }),
}));

vi.mock('../../src/hooks/useEventContext', () => ({
  useEventContext: () => ({
    events: localSandbox.fetchAccessibleEvents(),
    selectedEventId: 'ev-kriti',
    selectedEvent: localSandbox.fetchAccessibleEvents()[0] ?? null,
    selectedRound: 'prelims' as const,
    setSelectedEventId: vi.fn(),
    setSelectedRound: vi.fn(),
  }),
}));

vi.mock('../../src/hooks/useTheme', () => ({
  useTheme: () => ({ isDark: false, toggleTheme: vi.fn() }),
}));

describe('Section 65: Username + Password Judge Credentials & Batch Creator', () => {
  beforeEach(() => {
    sessionStorage.clear();
    resetLocalSandbox();
    setLocalTestPersona('admin');
    MOCK_REVALIDATE.mockClear();
    MOCK_AUTH_PROFILE = {
      id: 'prof-admin',
      full_name: 'Dr. Admin Coordinator',
      email: 'admin@kriti2027.local',
      auth_type: 'google',
      is_platform_admin: true,
      is_chronicles_team: true,
    };
  });

  it('normalizes plain-text usernames without @ and validates simple passwords', () => {
    expect(normalizePlainUsername('  @Judge_01  ')).toBe('judge_01');
    expect(normalizePlainUsername('JudgeAlpha')).toBe('judgealpha');
    expect(isValidPlainUsername('judge01')).toBe(true);
    expect(isValidPlainUsername('ab')).toBe(false);

    expect(toSyntheticCredentialEmail('judge01')).toBe('judge01@judge.kriti.internal');
    expect(isSyntheticCredentialEmail('judge01@judge.kriti.internal')).toBe(true);
    expect(isSyntheticCredentialEmail('judge@kriti2027.local')).toBe(false);

    // Simple passwords (>= 6 chars) pass with no uppercase/symbol complexity rules
    expect(isSimplePasswordValid('kriti1')).toBe(true);
    expect(isSimplePasswordValid('123456')).toBe(true);
    expect(isSimplePasswordValid('12345')).toBe(false);

    // Internal domain never surfaces through formatAccountIdentifier
    expect(
      formatAccountIdentifier({
        email: 'judge01@judge.kriti.internal',
        username: 'judge01',
        auth_type: 'username',
      }),
    ).toBe('judge01');
    expect(
      formatAccountIdentifier({
        email: 'judge02@judge.kriti.internal',
      }),
    ).toBe('judge02');
  });

  it('creates multiple username accounts with roles, displays one-time handover card, supports search and password reset', async () => {
    render(<RoleManager />);
    expect(await screen.findByText('Dr. Reviewer Judge')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Allocate Roles/i }));
    fireEvent.click(screen.getByRole('tab', { name: /Create Username Accounts/i }));

    // Account 1
    fireEvent.change(screen.getByLabelText(/Full Name #1/i), {
      target: { value: 'Dr. Judge Alpha' },
    });
    fireEvent.change(screen.getByLabelText(/Username #1/i), {
      target: { value: 'judge_alpha' },
    });
    fireEvent.change(screen.getByLabelText(/^Password #1/i), {
      target: { value: 'pass11' },
    });

    // Add second account (note accidental leading '@' is stripped cleanly)
    fireEvent.click(screen.getByRole('button', { name: /Add Another Account/i }));
    fireEvent.change(screen.getByLabelText(/Full Name #2/i), {
      target: { value: 'Dr. Judge Beta' },
    });
    fireEvent.change(screen.getByLabelText(/Username #2/i), {
      target: { value: '@judge_beta' },
    });
    fireEvent.change(screen.getByLabelText(/^Password #2/i), {
      target: { value: 'pass22' },
    });

    fireEvent.click(screen.getByRole('button', { name: /Create Accounts & Allocate Roles/i }));

    // Handover summary card appears with both plain usernames + passwords
    const handoverRegion = await screen.findByRole('region', {
      name: /Newly Created Credentials/i,
    });
    expect(within(handoverRegion).getByText('judge_alpha')).toBeInTheDocument();
    expect(within(handoverRegion).getByText('pass11')).toBeInTheDocument();
    expect(within(handoverRegion).getByText('judge_beta')).toBeInTheDocument();
    expect(within(handoverRegion).getByText('pass22')).toBeInTheDocument();
    expect(within(handoverRegion).queryByText(/judge\.kriti\.internal/i)).toBeNull();

    // Staff directory also lists both plain usernames without leaking synthetic domain
    expect(screen.getAllByText('Dr. Judge Alpha').length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText('Dr. Judge Beta').length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByText(/@judge\.kriti\.internal/i)).toBeNull();

    // Search by plain username filters cleanly (dismiss handover first so table-only count is exact)
    fireEvent.click(within(handoverRegion).getByRole('button', { name: /Dismiss/i }));
    fireEvent.change(screen.getByLabelText(/Search staff members/i), {
      target: { value: 'judge_beta' },
    });
    expect(screen.queryByText('Dr. Judge Alpha')).toBeNull();
    expect(screen.getByText('Dr. Judge Beta')).toBeInTheDocument();

    // Reset password via Manage modal
    fireEvent.click(screen.getByRole('button', { name: /Manage roles for judge_beta/i }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/Username: judge_beta/i)).toBeInTheDocument();
    expect(within(dialog).queryByText(/judge\.kriti\.internal/i)).toBeNull();

    fireEvent.change(within(dialog).getByLabelText(/Set New Password/i), {
      target: { value: 'newpass99' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: /^Reset Password$/i }));

    expect(
      await within(dialog).findByText(/Password updated for judge_beta/i),
    ).toBeInTheDocument();

    // Old password is rejected; new password signs in cleanly
    await expect(signInWithUsernamePassword('judge_beta', 'pass22')).rejects.toThrow(
      /Invalid username or password/i,
    );
    await signInWithUsernamePassword('judge_beta', 'newpass99');
    const access = localSandbox.verifyAccess();
    expect(access.authorised).toBe(true);
    expect(access.profile.username).toBe('judge_beta');
    expect(access.eventRoles.some((r) => r.role === 'judge')).toBe(true);
  });

  it('renders plain username login form alongside Google sign-in and shows plain username in TopNav', async () => {
    localSandbox.createUsernameStaffBatch({
      accounts: [{ fullName: 'Dr. Login Test Judge', username: 'judge_login', password: 'secret12' }],
      isPlatformAdmin: false,
      isChroniclesTeam: false,
      assignments: [{ eventId: 'ev-kriti', role: 'judge' }],
    });

    render(<LoginPage />);
    expect(screen.getByRole('button', { name: /Google Sign-In/i })).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/^Username$/i), {
      target: { value: 'judge_login' },
    });
    fireEvent.change(screen.getByLabelText(/^Password$/i), {
      target: { value: 'secret12' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Sign in with Username/i }));

    await waitFor(() => {
      const access = localSandbox.verifyAccess();
      expect(access.profile.username).toBe('judge_login');
    });

    // TopNav formats username account without @judge.kriti.internal
    MOCK_AUTH_PROFILE = {
      id: 'prof-username-top',
      full_name: 'Dr. Login Test Judge',
      email: 'judge_login@judge.kriti.internal',
      username: 'judge_login',
      auth_type: 'username',
      is_platform_admin: false,
      is_chronicles_team: false,
    };

    render(
      <MemoryRouter>
        <TopNav />
      </MemoryRouter>,
    );
    expect(screen.getByText('judge_login')).toBeInTheDocument();
    expect(screen.queryByText(/judge\.kriti\.internal/i)).toBeNull();
  });
});
