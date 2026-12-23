import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { isSupabaseConfigured } from '../config/env';
import {
  isLocalTestSignedOut,
  setLocalTestSignedOut,
  signOutUser,
  verifyAuthorisedAccess,
} from '../services/authService';
import { EdgeFunctionError, getSupabaseClient } from '../services/supabaseClient';
import { isLocalSandboxActive } from '../testing/localSandbox';
import { EventRegistration, EventRoleAssignment, EventRoleType, Profile } from '../types/domain';

function isAuthRejectionError(err: unknown): boolean {
  return err instanceof EdgeFunctionError && (err.status === 401 || err.status === 403);
}

interface AuthContextValue {
  loading: boolean;
  authenticated: boolean;
  authorised: boolean;
  authError: string | null;
  profile: Profile | null;
  eventRoles: EventRoleAssignment[];
  registrations: EventRegistration[];
  revalidate: () => Promise<void>;
  signOut: () => Promise<void>;
  hasRoleForEvent: (eventId: string, role: EventRoleType) => boolean;
  isRegisteredForEvent: (eventId: string) => boolean;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [loading, setLoading] = useState(true);
  const [authenticated, setAuthenticated] = useState(false);
  const [authorised, setAuthorised] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [eventRoles, setEventRoles] = useState<EventRoleAssignment[]>([]);
  const [registrations, setRegistrations] = useState<EventRegistration[]>([]);
  const resolvedUserIdRef = useRef<string | null>(null);
  const inFlightRevalidateRef = useRef<Promise<void> | null>(null);

  const resetAuthState = useCallback((nextLoading: boolean) => {
    resolvedUserIdRef.current = null;
    setAuthenticated(false);
    setAuthorised(false);
    setProfile(null);
    setEventRoles([]);
    setRegistrations([]);
    setAuthError(null);
    setLoading(nextLoading);
  }, []);

  const runRevalidate = useCallback(
    async (options: { showLoading?: boolean } = {}) => {
      if (inFlightRevalidateRef.current) {
        return inFlightRevalidateRef.current;
      }

      const task = (async () => {
        if (isLocalSandboxActive()) {
          if (isLocalTestSignedOut()) {
            resetAuthState(false);
            return;
          }
          if (options.showLoading && resolvedUserIdRef.current !== 'local-sandbox') {
            setLoading(true);
          }
          setAuthenticated(true);
          try {
            const res = await verifyAuthorisedAccess();
            resolvedUserIdRef.current = 'local-sandbox';
            setProfile(res.profile);
            setEventRoles(res.eventRoles);
            setRegistrations(res.registrations);
            setAuthorised(res.authorised);
            setAuthError(null);
          } catch (err) {
            resolvedUserIdRef.current = null;
            setAuthorised(false);
            setProfile(null);
            setEventRoles([]);
            setRegistrations([]);
            setAuthError(err instanceof Error ? err.message : 'Access denied');
          } finally {
            setLoading(false);
          }
          return;
        }

        if (!isSupabaseConfigured()) {
          resolvedUserIdRef.current = null;
          setLoading(false);
          setAuthenticated(false);
          setAuthorised(false);
          setAuthError('Supabase environment variables are not configured.');
          return;
        }

        const supabase = getSupabaseClient();
        const {
          data: { session },
        } = await supabase.auth.getSession();

        if (!session) {
          resetAuthState(false);
          return;
        }

        const userId = session.user.id;
        const isSameResolvedUser = resolvedUserIdRef.current === userId;
        if (options.showLoading && !isSameResolvedUser) {
          setLoading(true);
        }

        setAuthenticated(true);
        try {
          const res = await verifyAuthorisedAccess();
          resolvedUserIdRef.current = userId;
          setProfile(res.profile);
          setEventRoles(res.eventRoles);
          setRegistrations(res.registrations);
          setAuthorised(res.authorised);
          setAuthError(null);
        } catch (err) {
          // Only drop an already-verified session on explicit 401/403 access denial;
          // transient offline/network failures keep the verified UI mounted.
          if (!isSameResolvedUser || isAuthRejectionError(err)) {
            resolvedUserIdRef.current = null;
            setAuthorised(false);
            setProfile(null);
            setEventRoles([]);
            setRegistrations([]);
            setAuthError(err instanceof Error ? err.message : 'Access denied');
          }
        } finally {
          setLoading(false);
        }
      })().finally(() => {
        inFlightRevalidateRef.current = null;
      });

      inFlightRevalidateRef.current = task;
      return task;
    },
    [resetAuthState],
  );

  const revalidate = useCallback(() => runRevalidate({ showLoading: false }), [runRevalidate]);

  useEffect(() => {
    void runRevalidate({ showLoading: false });
    if (isLocalSandboxActive()) {
      const handleLocalAuthChanged = () => {
        void runRevalidate({ showLoading: true });
      };
      window.addEventListener('kriti-local-auth-changed', handleLocalAuthChanged);
      return () => {
        window.removeEventListener('kriti-local-auth-changed', handleLocalAuthChanged);
      };
    }
    if (!isSupabaseConfigured()) return;
    const supabase = getSupabaseClient();
    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((event, session) => {
      if (!session || event === 'SIGNED_OUT') {
        resetAuthState(false);
        return;
      }

      const currentUserId = session.user.id;
      if (event === 'INITIAL_SESSION' || event === 'TOKEN_REFRESHED') {
        if (resolvedUserIdRef.current === currentUserId || inFlightRevalidateRef.current) {
          return;
        }
        void runRevalidate({ showLoading: false });
        return;
      }

      if (event === 'SIGNED_IN') {
        // Supabase emits SIGNED_IN when regaining browser tab visibility for the same user;
        // never flip loading=true or unmount the active dashboard for an already-resolved user.
        if (resolvedUserIdRef.current === currentUserId) {
          return;
        }
        setLoading(true);
        void runRevalidate({ showLoading: true });
        return;
      }

      if (resolvedUserIdRef.current !== currentUserId) {
        setLoading(true);
        void runRevalidate({ showLoading: true });
      }
    });

    // Periodic silent permission revalidation so role revocations take effect mid-session
    const interval = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void runRevalidate({ showLoading: false });
      }
    }, 120_000);

    return () => {
      subscription.unsubscribe();
      window.clearInterval(interval);
    };
  }, [resetAuthState, runRevalidate]);

  const signOut = useCallback(async () => {
    if (isLocalSandboxActive()) {
      setLocalTestSignedOut(true);
    } else if (isSupabaseConfigured()) {
      await signOutUser();
    }
    resetAuthState(false);
  }, [resetAuthState]);

  const hasRoleForEvent = useCallback(
    (eventId: string, role: EventRoleType) =>
      eventRoles.some((r) => r.event_id === eventId && r.role === role && r.is_active),
    [eventRoles],
  );

  const isRegisteredForEvent = useCallback(
    (eventId: string) =>
      registrations.some((r) => r.event_id === eventId && r.status === 'active'),
    [registrations],
  );

  return (
    <AuthContext.Provider
      value={{
        loading,
        authenticated,
        authorised,
        authError,
        profile,
        eventRoles,
        registrations,
        revalidate,
        signOut,
        hasRoleForEvent,
        isRegisteredForEvent,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}

