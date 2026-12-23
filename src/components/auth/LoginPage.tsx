import { useState } from 'react';
import { Eye, EyeOff, KeyRound, ShieldCheck } from 'lucide-react';
import { isSupabaseConfigured } from '../../config/env';
import { signInWithGoogleOAuth, signInWithUsernamePassword } from '../../services/authService';
import { isLocalSandboxActive } from '../../testing/localSandbox';
import { LoginLegalModal, LoginLegalModalType } from './LoginLegalModal';

export function LoginPage() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [legalModal, setLegalModal] = useState<LoginLegalModalType | null>(null);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);

  const handleGoogleSignIn = async () => {
    setBusy(true);
    setError(null);
    try {
      await signInWithGoogleOAuth();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to start Google sign-in');
      setBusy(false);
    }
  };

  const handleUsernameSignIn = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await signInWithUsernamePassword(username, password);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Invalid username or password');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="login-page-shell">
      <div
        className="card"
        style={{ maxWidth: 'min(100%, 440px)', width: '100%', padding: 'clamp(18px, 4vw, 32px)' }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px', marginBottom: '18px' }}>
          <div
            aria-hidden="true"
            style={{
              width: '44px',
              height: '44px',
              flexShrink: 0,
              borderRadius: '10px',
              background: 'var(--primary)',
              color: '#fff',
              display: 'grid',
              placeItems: 'center',
            }}
          >
            <ShieldCheck size={24} />
          </div>
          <div>
            <h1 style={{ fontSize: 'clamp(1.1rem, 1rem + 0.5vw, 1.3rem)', fontWeight: 700 }}>
              Central Submission &amp; Judging
            </h1>
            <p style={{ fontSize: '13px', color: 'var(--text-muted)' }}>
              KRITI 2027 &amp; Multi-Event Academic Platform
            </p>
          </div>
        </div>

        <div className="alert info" style={{ marginBottom: '20px' }}>
          Access is restricted to pre-registered delegates, assigned judges, team heads, and
          administrators. Sign in with Google, or use an administrator-issued judge username &amp;
          password.
        </div>

        {!isSupabaseConfigured() && (
          <div className="alert warning" role="status">
            Environment variables <code>VITE_SUPABASE_URL</code> and{' '}
            <code>VITE_SUPABASE_ANON_KEY</code> are not set yet. Configure <code>.env</code> to
            enable authentication.
          </div>
        )}

        {error && (
          <div className="alert error" role="alert">
            {error}
          </div>
        )}

        <button
          type="button"
          className="btn btn-primary"
          style={{ width: '100%', padding: '12px 16px' }}
          onClick={handleGoogleSignIn}
          disabled={busy || (!isSupabaseConfigured() && !isLocalSandboxActive())}
        >
          {busy
            ? 'Signing in...'
            : isLocalSandboxActive()
              ? 'Enter Local Test Sandbox (Simulated Google Sign-In)'
              : 'Sign in with Google'}
        </button>

        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '10px',
            margin: '18px 0 14px',
            color: 'var(--text-muted)',
            fontSize: '11px',
            fontWeight: 600,
            letterSpacing: '0.06em',
            textTransform: 'uppercase',
          }}
        >
          <span style={{ flex: 1, height: '1px', background: 'var(--border)' }} aria-hidden="true" />
          <span>Or judge / staff credentials</span>
          <span style={{ flex: 1, height: '1px', background: 'var(--border)' }} aria-hidden="true" />
        </div>

        <form
          onSubmit={handleUsernameSignIn}
          style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}
        >
          <div>
            <label className="field-label" htmlFor="login-username">
              Username
            </label>
            <input
              id="login-username"
              type="text"
              className="input"
              autoComplete="username"
              autoCapitalize="none"
              spellCheck={false}
              placeholder="e.g. judge01 (no @ required)"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              disabled={busy}
            />
          </div>

          <div>
            <label className="field-label" htmlFor="login-password">
              Password
            </label>
            <div style={{ position: 'relative' }}>
              <input
                id="login-password"
                type={showPassword ? 'text' : 'password'}
                className="input"
                style={{ paddingRight: '40px' }}
                autoComplete="current-password"
                placeholder="Enter your password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                disabled={busy}
              />
              <button
                type="button"
                aria-label={showPassword ? 'Hide password' : 'Show password'}
                onClick={() => setShowPassword((prev) => !prev)}
                disabled={busy}
                style={{
                  position: 'absolute',
                  right: '6px',
                  top: '50%',
                  transform: 'translateY(-50%)',
                  background: 'transparent',
                  border: 'none',
                  padding: '6px',
                  color: 'var(--text-muted)',
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                {showPassword ? <EyeOff size={16} aria-hidden="true" /> : <Eye size={16} aria-hidden="true" />}
              </button>
            </div>
          </div>

          <button
            type="submit"
            className="btn"
            style={{ width: '100%', padding: '11px 16px' }}
            disabled={busy || (!isSupabaseConfigured() && !isLocalSandboxActive())}
          >
            <KeyRound size={15} aria-hidden="true" />
            {busy ? 'Signing in...' : 'Sign in with Username'}
          </button>
        </form>

        <div
          aria-label="Copyright and legal notices"
          style={{
            marginTop: '18px',
            paddingTop: '14px',
            borderTop: '1px solid var(--border)',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: '8px',
            textAlign: 'center',
            fontSize: '12px',
            color: 'var(--text-muted)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', flexWrap: 'wrap', gap: '4px' }}>
            <span>&copy; 2026</span>
            <a
              href="https://www.linkedin.com/in/deekshithvodela/"
              target="_blank"
              rel="noopener noreferrer"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                minHeight: '32px',
                padding: '4px 4px',
                color: 'var(--primary)',
                fontWeight: 600,
                textDecoration: 'underline',
              }}
            >
              Deekshith Vodela
            </a>
            <span>• MIT License</span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '10px', flexWrap: 'wrap' }}>
            {(['privacy', 'disclosure'] as const).map((modalType, idx) => (
              <span key={modalType} style={{ display: 'inline-flex', alignItems: 'center', gap: '10px' }}>
                {idx > 0 ? (
                  <span aria-hidden="true" style={{ color: 'var(--border-strong, #cbd5e1)' }}>
                    •
                  </span>
                ) : null}
                <button
                  type="button"
                  onClick={() => setLegalModal(modalType)}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    minHeight: '36px',
                    background: 'none',
                    border: 'none',
                    padding: '6px 10px',
                    cursor: 'pointer',
                    color: 'var(--primary)',
                    fontSize: '12px',
                    fontWeight: 600,
                    textDecoration: 'underline',
                  }}
                >
                  {modalType === 'privacy' ? 'Privacy Policy' : 'Disclosure'}
                </button>
              </span>
            ))}
          </div>
        </div>
      </div>

      <LoginLegalModal openType={legalModal} onClose={() => setLegalModal(null)} />
    </div>
  );
}

