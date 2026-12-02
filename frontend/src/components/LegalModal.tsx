import { useEffect, useRef, useState } from 'react';
import { Shield, Trash2, X } from 'lucide-react';
import type { AuthUser } from '../types';

interface LegalModalProps {
  open: boolean;
  user: AuthUser | null;
  onClose: () => void;
  onAccountDeleted: () => void;
}

export function LegalModal({ open, user, onClose, onAccountDeleted }: LegalModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [confirmPassword, setConfirmPassword] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open) {
      setError(null);
      setConfirmPassword('');
      if (!dialog.open) dialog.showModal();
    } else if (dialog.open) {
      dialog.close();
    }
  }, [open]);

  async function handleDeleteAccount(e: React.FormEvent) {
    e.preventDefault();
    if (!confirmPassword) return;
    setDeleting(true);
    setError(null);
    try {
      const res = await fetch('/api/auth/account', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ password: confirmPassword }),
      });
      const json = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setError(json.error || 'Could not delete account.');
        return;
      }
      setConfirmPassword('');
      onAccountDeleted();
      onClose();
    } catch {
      setError('Network error. Please try again.');
    } finally {
      setDeleting(false);
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className="auth-dialog legal-dialog"
      aria-labelledby="legal-modal-title"
      onClose={onClose}
      {...({ closedby: 'any' } as Record<string, string>)}
    >
      <div className="auth-dialog-head">
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
          <Shield size={16} strokeWidth={1.75} style={{ color: 'var(--accent)' }} aria-hidden="true" />
          <h2 id="legal-modal-title" style={{ margin: 0, fontSize: '1.08rem' }}>
            Privacy and terms
          </h2>
        </div>
        <button
          type="button"
          className="icon-btn"
          style={{ inlineSize: '28px', blockSize: '28px' }}
          onClick={onClose}
          aria-label="Close privacy and terms"
        >
          <X size={15} strokeWidth={1.75} aria-hidden="true" />
        </button>
      </div>

      <div className="legal-body">
        <section className="legal-section">
          <h3>What Ornis stores</h3>
          <p style={{ marginBlockEnd: '8px' }}>
            Ornis does not ask for your email address. When you create an account, we save your
            chosen CMDR username and a salted <code>scrypt</code> hash of your password.
          </p>
          <p style={{ marginBlockEnd: '8px' }}>
            Signing in sets one <code>HttpOnly</code> session cookie (<code>ornis_session</code>)
            holding a random token so your browser stays logged in. We do not use advertising or
            tracking cookies. Your color theme and pinned watchlist stay in your browser&apos;s{' '}
            <code>localStorage</code>.
          </p>
          <p>
            To keep the public API responsive, the server keeps request IP addresses in memory for
            up to 60 seconds for rate limiting, then drops them.
          </p>
        </section>

        <section className="legal-section">
          <h3>Verification through ASTERLYTH</h3>
          <p>
            New signups are checked with ASTERLYTH (<code>asterlyth.asterax.xyz</code>) to block
            bots, VPN abuse, and alt-account spam. The widget stays idle until you click it. Once
            you click verify, ASTERLYTH inspects browser and network signals, and Ornis sends it
            only the verification token along with a one-way SHA-256 hash of your username, never
            your password.
          </p>
        </section>

        <section className="legal-section">
          <h3>Rules and disclaimers</h3>
          <ul>
            <li>
              Keep Fleet Carrier promotions honest. Do not spam fake orders or try to claim a
              carrier that belongs to another commander.
            </li>
            <li>
              System, BGS, and market data comes from the public EDDN network and is provided as is,
              with no guarantee of accuracy or uptime.
            </li>
            <li>
              Ornis is a fan-made Elite Dangerous tool and has no affiliation with Frontier
              Developments plc.
            </li>
          </ul>
        </section>

        {user ? (
          <section className="legal-section legal-danger-box">
            <h3 style={{ color: 'var(--err)' }}>Delete account ({user.username})</h3>
            <p style={{ margin: '0 0 10px' }}>
              This permanently removes your account, active sessions, carrier claims, and promoted
              orders. You cannot undo this.
            </p>
            <form
              onSubmit={(e) => void handleDeleteAccount(e)}
              style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center' }}
            >
              <input
                type="password"
                className="api-param-input"
                style={{ flex: 1, minInlineSize: '180px' }}
                placeholder="Confirm password to delete..."
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                required
              />
              <button
                type="submit"
                className="btn btn-sm"
                style={{ borderColor: 'var(--err)', color: 'var(--err)' }}
                disabled={deleting || !confirmPassword}
              >
                <Trash2 size={13} aria-hidden="true" />
                <span>{deleting ? 'Deleting...' : 'Delete account'}</span>
              </button>
            </form>
            {error ? (
              <p style={{ color: 'var(--err)', margin: '8px 0 0', fontSize: '0.82rem' }}>{error}</p>
            ) : null}
          </section>
        ) : null}
      </div>
    </dialog>
  );
}
