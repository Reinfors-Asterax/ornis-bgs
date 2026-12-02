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
            Privacy Policy &amp; Terms of Use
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
          <h3>1. What Data Ornis Stores</h3>
          <ul>
            <li>
              <strong>No email required:</strong> Accounts store only your chosen CMDR username and
              a salted <code>scrypt</code> password hash.
            </li>
            <li>
              <strong>Session cookie:</strong> Logging in sets a strictly necessary{' '}
              <code>HttpOnly</code> cookie (<code>ornis_session</code>) containing a random token
              hash to keep you signed in. No advertising or tracking cookies are used.
            </li>
            <li>
              <strong>Browser storage:</strong> Your color theme and pinned watchlist are stored
              locally in your browser&apos;s <code>localStorage</code>.
            </li>
            <li>
              <strong>Rate limiting:</strong> IP addresses are held transiently in server memory
              for up to 60 seconds solely to enforce API rate limits.
            </li>
          </ul>
        </section>

        <section className="legal-section">
          <h3>2. Third-Party Anti-Alt Verification (ASTERLYTH)</h3>
          <p>
            Account registration uses <strong>ASTERLYTH</strong> (<code>asterlyth.asterax.xyz</code>
            ) to prevent automated bots, VPN abuse, and alt-account spam. When you complete the
            verification widget, ASTERLYTH evaluates browser and network signals; Ornis sends
            ASTERLYTH only the verification token and a one-way SHA-256 hash of your username
            (never your password).
          </p>
        </section>

        <section className="legal-section">
          <h3>3. Terms of Use &amp; Carrier Promotions</h3>
          <ul>
            <li>
              Do not post misleading, spam, or abusive Fleet Carrier promotions, or attempt to
              impersonate another CMDR&apos;s verified carrier.
            </li>
            <li>
              Galaxy, BGS, and commodity data is sourced from the public community EDDN network and
              provided as-is with no uptime or accuracy warranty.
            </li>
            <li>
              Ornis is an independent fan-made Elite Dangerous tool and is not affiliated with
              Frontier Developments plc.
            </li>
          </ul>
        </section>

        {user ? (
          <section className="legal-section legal-danger-box">
            <h3 style={{ color: 'var(--err)' }}>Delete Account ({user.username})</h3>
            <p style={{ margin: '0 0 10px' }}>
              Permanently deletes your account, active sessions, carrier ownership claims, and
              promoted orders. This cannot be undone.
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
