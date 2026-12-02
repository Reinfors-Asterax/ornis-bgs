import { useEffect, useRef, useState } from 'react';
import { ShieldCheck, X } from 'lucide-react';
import type { AuthUser } from '../types';

interface AuthModalProps {
  open: boolean;
  initialMode?: 'login' | 'signup';
  onClose: () => void;
  onAuthenticated: (user: AuthUser) => void;
  onOpenLegal: () => void;
}

interface AuthConfig {
  asterlythBaseUrl: string;
  asterlythSiteKey: string;
}

const DEFAULT_CONFIG: AuthConfig = {
  asterlythBaseUrl: 'https://asterlyth.asterax.xyz',
  asterlythSiteKey: 'asterlyth_pk_FpBnEkex6qHp_-Zl13UZwvDD',
};

export function AuthModal({
  open,
  initialMode = 'login',
  onClose,
  onAuthenticated,
  onOpenLegal,
}: AuthModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const [mode, setMode] = useState<'login' | 'signup'>(initialMode);
  const [config, setConfig] = useState<AuthConfig>(DEFAULT_CONFIG);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [acceptedTerms, setAcceptedTerms] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [hasToken, setHasToken] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [widgetKey, setWidgetKey] = useState(0);

  useEffect(() => {
    if (!open) return;
    setMode(initialMode);
    setAcceptedTerms(false);
    setError(null);
    setWidgetKey((k) => k + 1);

    fetch('/api/auth/config')
      .then((res) => (res.ok ? (res.json() as Promise<AuthConfig>) : null))
      .then((data) => {
        if (data?.asterlythBaseUrl && data?.asterlythSiteKey) {
          setConfig(data);
        }
      })
      .catch(() => {});
  }, [open, initialMode]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open) {
      if (!dialog.open) dialog.showModal();
    } else if (dialog.open) {
      dialog.close();
    }
  }, [open]);

  // Load/re-trigger ASTERLYTH SDK whenever the signup widget mounts and watch for token fill
  useEffect(() => {
    if (!open || mode !== 'signup') {
      setHasToken(false);
      return;
    }

    setHasToken(false);
    const scriptUrl = `${config.asterlythBaseUrl}/sdk/asterlyth.js`;
    const existing = document.querySelector<HTMLScriptElement>(
      `script[data-asterlyth-sdk="true"]`
    );
    if (existing) {
      existing.remove();
    }
    const script = document.createElement('script');
    script.src = scriptUrl;
    script.defer = true;
    script.dataset.asterlythSdk = 'true';
    document.body.appendChild(script);

    const checkToken = () => {
      const input = formRef.current?.querySelector<HTMLInputElement>(
        'input[name="asterlyth-token"]'
      );
      const ready = Boolean(input?.value && input.value.trim().length >= 8);
      setHasToken(ready);
    };

    const form = formRef.current;
    const observer = form ? new MutationObserver(checkToken) : null;
    if (form && observer) {
      observer.observe(form, { childList: true, subtree: true, attributes: true });
    }
    const poll = window.setInterval(checkToken, 300);

    return () => {
      observer?.disconnect();
      window.clearInterval(poll);
    };
  }, [open, mode, widgetKey, config.asterlythBaseUrl]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);

    const trimmedUser = username.trim();
    if (!trimmedUser || !password) {
      setError('Enter your CMDR name and password.');
      return;
    }

    let asterlythToken = '';
    if (mode === 'signup') {
      if (!acceptedTerms) {
        setError('Please accept the Terms of Use and Privacy Policy to continue.');
        return;
      }
      const tokenInput = formRef.current?.querySelector<HTMLInputElement>(
        'input[name="asterlyth-token"]'
      );
      asterlythToken = tokenInput?.value?.trim() ?? '';
      if (!asterlythToken) {
        setError('Please complete the ASTERLYTH verification check below.');
        return;
      }
    }

    setSubmitting(true);
    try {
      const endpoint = mode === 'signup' ? '/api/auth/signup' : '/api/auth/login';
      const body =
        mode === 'signup'
          ? { username: trimmedUser, password, asterlythToken, acceptedTerms: true }
          : { username: trimmedUser, password };

      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify(body),
      });
      const json = (await res.json()) as { user?: AuthUser; error?: string };
      if (!res.ok || !json.user) {
        setError(json.error || 'Authentication failed.');
        if (mode === 'signup') setWidgetKey((k) => k + 1);
        return;
      }

      setUsername('');
      setPassword('');
      onAuthenticated(json.user);
      onClose();
    } catch {
      setError('Network error. Please try again.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className="auth-dialog"
      aria-labelledby="auth-modal-title"
      onClose={onClose}
      {...({ closedby: 'any' } as Record<string, string>)}
    >
      <div className="auth-dialog-head">
        <div>
          <h2 id="auth-modal-title" style={{ margin: 0, fontSize: '1.1rem' }}>
            {mode === 'signup' ? 'Create CMDR Account' : 'Sign in to Ornis'}
          </h2>
          <p className="muted" style={{ margin: '4px 0 0', fontSize: '0.8rem' }}>
            {mode === 'signup'
              ? 'No email required — verified with ASTERLYTH anti-alt & bot protection.'
              : 'Sign in to promote and verify your Fleet Carrier commodity orders.'}
          </p>
        </div>
        <button
          type="button"
          className="icon-btn"
          style={{ inlineSize: '28px', blockSize: '28px' }}
          onClick={onClose}
          aria-label="Close authentication dialog"
        >
          <X size={15} strokeWidth={1.75} aria-hidden="true" />
        </button>
      </div>

      <div className="auth-dialog-body">
        <div className="segmented" style={{ gridTemplateColumns: '1fr 1fr' }} role="tablist">
          <button
            type="button"
            role="tab"
            className="seg-btn"
            aria-selected={mode === 'login'}
            onClick={() => {
              setMode('login');
              setError(null);
            }}
          >
            Log in
          </button>
          <button
            type="button"
            role="tab"
            className="seg-btn"
            aria-selected={mode === 'signup'}
            onClick={() => {
              setMode('signup');
              setError(null);
              setWidgetKey((k) => k + 1);
            }}
          >
            Sign up
          </button>
        </div>

        <form ref={formRef} className="auth-form" onSubmit={(e) => void handleSubmit(e)}>
          <label className="trade-field">
            <span>CMDR Name / Username</span>
            <input
              type="text"
              className="api-param-input"
              placeholder="e.g. CMDR Jameson"
              autoComplete="username"
              minLength={3}
              maxLength={32}
              required
              value={username}
              onChange={(e) => setUsername(e.target.value)}
            />
          </label>

          <label className="trade-field">
            <span>Password</span>
            <input
              type="password"
              className="api-param-input"
              placeholder={mode === 'signup' ? 'At least 8 characters' : 'Your password'}
              autoComplete={mode === 'signup' ? 'new-password' : 'current-password'}
              minLength={8}
              maxLength={128}
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </label>

          {mode === 'signup' ? (
            <>
              <div className="asterlyth-wrap" key={widgetKey}>
                <div
                  className="asterlyth-widget"
                  data-sitekey={config.asterlythSiteKey}
                  data-baseurl={config.asterlythBaseUrl}
                  data-mode="interactive"
                  data-theme="auto"
                  data-lang="auto"
                />
              </div>

              <label className="trade-checkbox" style={{ alignItems: 'flex-start', fontSize: '0.8rem' }}>
                <input
                  type="checkbox"
                  checked={acceptedTerms}
                  onChange={(e) => setAcceptedTerms(e.target.checked)}
                  style={{ marginBlockStart: '2px' }}
                />
                <span className="muted">
                  I agree to the Ornis{' '}
                  <button
                    type="button"
                    className="link-btn"
                    style={{ fontSize: 'inherit', display: 'inline' }}
                    onClick={onOpenLegal}
                  >
                    Terms &amp; Privacy Policy
                  </button>{' '}
                  and anti-alt verification via ASTERLYTH.
                </span>
              </label>
            </>
          ) : null}

          {error ? (
            <p style={{ color: 'var(--err)', margin: 0, fontSize: '0.84rem' }}>{error}</p>
          ) : null}

          <button
            type="submit"
            className="btn btn-primary"
            disabled={submitting || (mode === 'signup' && (!hasToken || !acceptedTerms))}
          >
            <ShieldCheck size={15} strokeWidth={1.75} aria-hidden="true" />
            <span>
              {submitting
                ? mode === 'signup'
                  ? 'Creating account...'
                  : 'Signing in...'
                : mode === 'signup'
                  ? !hasToken
                    ? 'Click verification above first'
                    : !acceptedTerms
                      ? 'Accept Terms & Privacy to continue'
                      : 'Create account'
                  : 'Log in'}
            </span>
          </button>
        </form>
      </div>
    </dialog>
  );
}
