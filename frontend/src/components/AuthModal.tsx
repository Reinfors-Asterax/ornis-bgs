import { useEffect, useRef, useState } from 'react';
import { Check, Copy, KeyRound, Radio, ShieldCheck, X } from 'lucide-react';
import type { AuthUser } from '../types';
import { formatNumber } from '../lib/format';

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

interface CarrierChallenge {
  recoveryId: string;
  callsign: string;
  challenge_commodity: string;
  challenge_price: number;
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
  const [mode, setMode] = useState<'login' | 'signup' | 'recover'>(initialMode);
  const [recoverMethod, setRecoverMethod] = useState<'key' | 'carrier'>('key');
  const [config, setConfig] = useState<AuthConfig>(DEFAULT_CONFIG);

  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [acceptedTerms, setAcceptedTerms] = useState(false);

  // Recovery form state
  const [recoveryKeyInput, setRecoveryKeyInput] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [carrierCallsign, setCarrierCallsign] = useState('');
  const [carrierChallenge, setCarrierChallenge] = useState<CarrierChallenge | null>(null);

  // Post-signup / post-recovery key reveal
  const [issuedKey, setIssuedKey] = useState<{
    key: string;
    username: string;
    reason: 'signup' | 'recovered';
  } | null>(null);
  const [copiedKey, setCopiedKey] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [hasToken, setHasToken] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [widgetKey, setWidgetKey] = useState(0);

  useEffect(() => {
    if (!open) return;
    setMode(initialMode);
    setRecoverMethod('key');
    setAcceptedTerms(false);
    setError(null);
    setIssuedKey(null);
    setCopiedKey(false);
    setRecoveryKeyInput('');
    setNewPassword('');
    setCarrierCallsign('');
    setCarrierChallenge(null);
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
    if (!open || mode !== 'signup' || issuedKey) {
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
      script.remove();
    };
  }, [open, mode, issuedKey, widgetKey, config.asterlythBaseUrl]);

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

      const json = (await res.json()) as {
        user?: AuthUser;
        recoveryKey?: string;
        error?: string;
      };
      if (!res.ok || !json.user) {
        setError(json.error || 'Authentication failed.');
        if (mode === 'signup') setWidgetKey((k) => k + 1);
        return;
      }

      setUsername('');
      setPassword('');
      onAuthenticated(json.user);

      if (mode === 'signup' && json.recoveryKey) {
        setIssuedKey({
          key: json.recoveryKey,
          username: json.user.username,
          reason: 'signup',
        });
        return;
      }
      onClose();
    } catch {
      setError('Network error. Please try again.');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleRecoverByKey(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (!recoveryKeyInput.trim() || newPassword.length < 8) {
      setError('Enter your Recovery Key and a new password (8+ characters).');
      return;
    }
    setSubmitting(true);
    try {
      const res = await fetch('/api/auth/recover/key', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({
          recoveryKey: recoveryKeyInput.trim(),
          newPassword,
        }),
      });
      const json = (await res.json()) as {
        user?: AuthUser;
        recoveryKey?: string;
        error?: string;
      };
      if (!res.ok || !json.user) {
        setError(json.error || 'Recovery failed.');
        return;
      }
      onAuthenticated(json.user);
      setIssuedKey({
        key: json.recoveryKey ?? '',
        username: json.user.username,
        reason: 'recovered',
      });
    } catch {
      setError('Network error. Please try again.');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleStartCarrierRecovery(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (!carrierCallsign.trim()) {
      setError('Enter your verified Fleet Carrier callsign (e.g. K4V-91B).');
      return;
    }
    setSubmitting(true);
    try {
      const res = await fetch('/api/auth/recover/carrier/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ callsign: carrierCallsign.trim() }),
      });
      const json = (await res.json()) as Partial<CarrierChallenge> & { error?: string };
      if (!res.ok || !json.recoveryId || !json.challenge_price) {
        setError(json.error || 'Could not start carrier recovery.');
        return;
      }
      setCarrierChallenge({
        recoveryId: json.recoveryId,
        callsign: json.callsign || carrierCallsign.trim().toUpperCase(),
        challenge_commodity: json.challenge_commodity || 'biowaste',
        challenge_price: json.challenge_price,
      });
    } catch {
      setError('Network error. Please try again.');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleCompleteCarrierRecovery(e: React.FormEvent) {
    e.preventDefault();
    if (!carrierChallenge) return;
    setError(null);
    if (newPassword.length < 8) {
      setError('Choose a new password (at least 8 characters).');
      return;
    }
    setSubmitting(true);
    try {
      const res = await fetch('/api/auth/recover/carrier/complete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({
          recoveryId: carrierChallenge.recoveryId,
          newPassword,
        }),
      });
      const json = (await res.json()) as {
        user?: AuthUser;
        recoveryKey?: string;
        error?: string;
      };
      if (!res.ok || !json.user) {
        setError(json.error || 'EDDN challenge not detected yet.');
        return;
      }
      onAuthenticated(json.user);
      setIssuedKey({
        key: json.recoveryKey ?? '',
        username: json.user.username,
        reason: 'recovered',
      });
    } catch {
      setError('Network error. Please try again.');
    } finally {
      setSubmitting(false);
    }
  }

  async function copyIssuedKey() {
    if (!issuedKey?.key) return;
    try {
      await navigator.clipboard.writeText(issuedKey.key);
      setCopiedKey(true);
      setTimeout(() => setCopiedKey(false), 1800);
    } catch {
      // Clipboard unavailable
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
            {issuedKey
              ? issuedKey.reason === 'recovered'
                ? 'Account Recovered'
                : 'Save Your Recovery Key'
              : mode === 'signup'
                ? 'Create CMDR Account'
                : mode === 'recover'
                  ? 'Recover Account'
                  : 'Sign in to Ornis'}
          </h2>
          <p className="muted" style={{ margin: '4px 0 0', fontSize: '0.8rem' }}>
            {issuedKey
              ? `Signed in as ${issuedKey.username}. Save this key — Ornis does not store email.`
              : mode === 'signup'
                ? 'No email required — verified with ASTERLYTH anti-alt & bot protection.'
                : mode === 'recover'
                  ? 'Forgot both username and password? Recover using your Recovery Key or verified Fleet Carrier.'
                  : 'Sign in to manage your Fleet Carrier dashboard and hauling orders.'}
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
        {issuedKey ? (
          <div className="auth-form">
            <div className="dash-telemetry-row" style={{ gridTemplateColumns: '1fr' }}>
              <div className="dash-telemetry-item">
                <span className="dash-telemetry-label">Your CMDR Username</span>
                <span className="dash-telemetry-val">{issuedKey.username}</span>
              </div>
              {issuedKey.key ? (
                <div className="dash-telemetry-item">
                  <span className="dash-telemetry-label">One-Time Recovery Key (shown once)</span>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                    <code className="mono" style={{ fontSize: '0.92rem', fontWeight: 600 }}>
                      {issuedKey.key}
                    </code>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => void copyIssuedKey()}
                    >
                      {copiedKey ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                      <span>{copiedKey ? 'Copied' : 'Copy'}</span>
                    </button>
                  </div>
                </div>
              ) : null}
            </div>

            <p className="muted" style={{ margin: 0, fontSize: '0.8rem', lineHeight: 1.45 }}>
              Store this Recovery Key in your password manager. It recovers both your username and
              password without needing an email address.
            </p>

            <button type="button" className="btn btn-primary" onClick={onClose}>
              <span>I&apos;ve saved it — Continue</span>
            </button>
          </div>
        ) : (
          <>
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

            {mode === 'recover' ? (
              <div className="auth-form">
                <div className="api-ai-stack-row" role="tablist" aria-label="Recovery method">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={recoverMethod === 'key'}
                    className={
                      recoverMethod === 'key' ? 'api-ai-stack-pill active' : 'api-ai-stack-pill'
                    }
                    onClick={() => {
                      setRecoverMethod('key');
                      setError(null);
                    }}
                  >
                    <KeyRound size={12} style={{ marginInlineEnd: '5px', verticalAlign: '-1px' }} aria-hidden="true" />
                    Recovery Key
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={recoverMethod === 'carrier'}
                    className={
                      recoverMethod === 'carrier' ? 'api-ai-stack-pill active' : 'api-ai-stack-pill'
                    }
                    onClick={() => {
                      setRecoverMethod('carrier');
                      setError(null);
                    }}
                  >
                    <Radio size={12} style={{ marginInlineEnd: '5px', verticalAlign: '-1px' }} aria-hidden="true" />
                    Fleet Carrier (EDDN)
                  </button>
                </div>

                {recoverMethod === 'key' ? (
                  <form className="auth-form" onSubmit={(e) => void handleRecoverByKey(e)}>
                    <label className="trade-field">
                      <span>Recovery Key (no username needed)</span>
                      <input
                        type="text"
                        className="api-param-input mono"
                        placeholder="ORNIS-XXXX-XXXX-XXXX-XXXX"
                        required
                        value={recoveryKeyInput}
                        onChange={(e) => setRecoveryKeyInput(e.target.value)}
                      />
                    </label>
                    <label className="trade-field">
                      <span>New Password</span>
                      <input
                        type="password"
                        className="api-param-input"
                        placeholder="At least 8 characters"
                        autoComplete="new-password"
                        minLength={8}
                        maxLength={128}
                        required
                        value={newPassword}
                        onChange={(e) => setNewPassword(e.target.value)}
                      />
                    </label>
                    {error ? (
                      <p style={{ color: 'var(--err)', margin: 0, fontSize: '0.84rem' }}>{error}</p>
                    ) : null}
                    <button type="submit" className="btn btn-primary" disabled={submitting}>
                      <KeyRound size={14} aria-hidden="true" />
                      <span>{submitting ? 'Recovering...' : 'Recover Account & Reset Password'}</span>
                    </button>
                  </form>
                ) : !carrierChallenge ? (
                  <form className="auth-form" onSubmit={(e) => void handleStartCarrierRecovery(e)}>
                    <p className="muted" style={{ margin: 0, fontSize: '0.8rem', lineHeight: 1.45 }}>
                      If you verified a Fleet Carrier on your account, prove live in-game ownership
                      via EDDN to recover both your username and password.
                    </p>
                    <label className="trade-field">
                      <span>Verified Fleet Carrier Callsign</span>
                      <input
                        type="text"
                        className="api-param-input mono"
                        placeholder="e.g. K4V-91B"
                        required
                        value={carrierCallsign}
                        onChange={(e) => setCarrierCallsign(e.target.value)}
                      />
                    </label>
                    {error ? (
                      <p style={{ color: 'var(--err)', margin: 0, fontSize: '0.84rem' }}>{error}</p>
                    ) : null}
                    <button type="submit" className="btn btn-primary" disabled={submitting}>
                      <Radio size={14} aria-hidden="true" />
                      <span>{submitting ? 'Starting challenge...' : 'Start EDDN Challenge'}</span>
                    </button>
                  </form>
                ) : (
                  <form className="auth-form" onSubmit={(e) => void handleCompleteCarrierRecovery(e)}>
                    <div className="dash-verify-strip" style={{ display: 'grid', gap: '6px' }}>
                      <strong style={{ fontSize: '0.82rem' }}>
                        EDDN Challenge for {carrierChallenge.callsign}
                      </strong>
                      <span style={{ fontSize: '0.8rem', lineHeight: 1.45 }}>
                        Set a buy or sell order for <strong>1t of Biowaste</strong> at exactly{' '}
                        <strong className="mono">
                          {formatNumber(carrierChallenge.challenge_price)} Cr
                        </strong>
                        , open your carrier market with EDMC/EDDiscovery running, then submit below.
                      </span>
                    </div>
                    <label className="trade-field">
                      <span>New Password</span>
                      <input
                        type="password"
                        className="api-param-input"
                        placeholder="At least 8 characters"
                        autoComplete="new-password"
                        minLength={8}
                        maxLength={128}
                        required
                        value={newPassword}
                        onChange={(e) => setNewPassword(e.target.value)}
                      />
                    </label>
                    {error ? (
                      <p style={{ color: 'var(--err)', margin: 0, fontSize: '0.84rem' }}>{error}</p>
                    ) : null}
                    <div style={{ display: 'flex', gap: '8px', justifyContent: 'space-between' }}>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => {
                          setCarrierChallenge(null);
                          setError(null);
                        }}
                      >
                        Back
                      </button>
                      <button type="submit" className="btn btn-primary" disabled={submitting}>
                        <span>{submitting ? 'Checking EDDN...' : 'Verify EDDN & Recover'}</span>
                      </button>
                    </div>
                  </form>
                )}

                <button
                  type="button"
                  className="link-btn"
                  style={{ fontSize: '0.8rem', justifySelf: 'center' }}
                  onClick={() => {
                    setMode('login');
                    setError(null);
                  }}
                >
                  Back to Sign in
                </button>
              </div>
            ) : (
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

                {mode === 'login' ? (
                  <button
                    type="button"
                    className="link-btn"
                    style={{ fontSize: '0.8rem', justifySelf: 'center' }}
                    onClick={() => {
                      setMode('recover');
                      setError(null);
                    }}
                  >
                    Forgot username or password?
                  </button>
                ) : null}
              </form>
            )}
          </>
        )}
      </div>
    </dialog>
  );
}
