import { Check, Copy, Download, KeyRound, LogOut } from 'lucide-react';
import type { AuthUser, EdmcTokenStatus } from '../../types';
import { formatRelativeTime } from '../../lib/format';

interface DashboardAccountViewProps {
  user: AuthUser;
  carrierCount: number;
  recoveryKey: string | null;
  recoveryBusy: boolean;
  copiedRecovery: boolean;
  edmcStatus: EdmcTokenStatus | null;
  edmcToken: string | null;
  edmcBusy: boolean;
  copiedEdmc: boolean;
  confirmDelete: boolean;
  deletePassword: string;
  deleteError: string | null;
  deletingAccount: boolean;
  onRegenerateRecoveryKey: () => void;
  onCopyRecoveryKey: () => void;
  onGenerateEdmcToken: () => void;
  onRevokeEdmcToken: () => void;
  onCopyEdmcToken: () => void;
  onLogout: () => void;
  onSetConfirmDelete: (v: boolean) => void;
  onSetDeletePassword: (v: string) => void;
  onDeleteAccount: () => void;
}

export function DashboardAccountView({
  user,
  carrierCount,
  recoveryKey,
  recoveryBusy,
  copiedRecovery,
  edmcStatus,
  edmcToken,
  edmcBusy,
  copiedEdmc,
  confirmDelete,
  deletePassword,
  deleteError,
  deletingAccount,
  onRegenerateRecoveryKey,
  onCopyRecoveryKey,
  onGenerateEdmcToken,
  onRevokeEdmcToken,
  onCopyEdmcToken,
  onLogout,
  onSetConfirmDelete,
  onSetDeletePassword,
  onDeleteAccount,
}: DashboardAccountViewProps) {
  return (
    <section
      className="dash-panel"
      style={{ maxInlineSize: '760px' }}
      aria-label="Account and recovery settings"
    >
      <div
        className="dash-telemetry-row"
        style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))' }}
      >
        <div className="dash-telemetry-item">
          <span className="dash-telemetry-label">Commander</span>
          <span className="dash-telemetry-val">{user.username}</span>
        </div>
        <div className="dash-telemetry-item">
          <span className="dash-telemetry-label">Verification</span>
          <span className="dash-telemetry-val">{user.asterlyth_status || 'verified'}</span>
        </div>
        <div className="dash-telemetry-item">
          <span className="dash-telemetry-label">Linked Carriers</span>
          <span className="dash-telemetry-val mono">{carrierCount}</span>
        </div>
      </div>

      <div className="dash-promo-box">
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: '8px',
            flexWrap: 'wrap',
          }}
        >
          <strong style={{ fontSize: '0.88rem' }}>Account Recovery Key</strong>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={recoveryBusy}
            onClick={onRegenerateRecoveryKey}
          >
            {recoveryBusy ? 'Generating...' : recoveryKey ? 'Rotate Key' : 'Generate New Key'}
          </button>
        </div>
        <p className="muted" style={{ margin: 0, fontSize: '0.82rem', lineHeight: 1.5 }}>
          Ornis does not collect or store email addresses. Save a Recovery Key in your password
          manager — it recovers both your username and password if you ever lose access.
        </p>
        {recoveryKey ? (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
              flexWrap: 'wrap',
              paddingBlockStart: '4px',
            }}
          >
            <code className="mono" style={{ fontSize: '0.9rem', fontWeight: 600 }}>
              {recoveryKey}
            </code>
            <button type="button" className="btn btn-sm" onClick={onCopyRecoveryKey}>
              {copiedRecovery ? (
                <Check size={12} aria-hidden="true" />
              ) : (
                <Copy size={12} aria-hidden="true" />
              )}
              <span>{copiedRecovery ? 'Copied' : 'Copy'}</span>
            </button>
          </div>
        ) : null}
      </div>

      <div className="dash-promo-box">
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: '8px',
            flexWrap: 'wrap',
          }}
        >
          <strong
            style={{
              fontSize: '0.88rem',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
            }}
          >
            <KeyRound size={14} aria-hidden="true" />
            <span>EDMC Carrier Sync Plugin</span>
          </strong>
          <div style={{ display: 'inline-flex', gap: '6px', flexWrap: 'wrap' }}>
            <a
              href="/api/edmc/plugin"
              download="load.py"
              className="btn btn-sm"
              style={{ textDecoration: 'none' }}
            >
              <Download size={12} aria-hidden="true" />
              <span>Download load.py</span>
            </a>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={edmcBusy}
              onClick={onGenerateEdmcToken}
            >
              {edmcBusy
                ? 'Generating...'
                : edmcStatus?.has_token
                  ? 'Rotate Token'
                  : 'Generate Sync Token'}
            </button>
          </div>
        </div>
        <p className="muted" style={{ margin: 0, fontSize: '0.82rem', lineHeight: 1.5 }}>
          Place <code>load.py</code> in EDMC&apos;s <code>plugins/OrnisSync/</code> folder, paste
          your Sync Token in EDMC Settings → OrnisSync, and open Carrier Management in-game. Your
          carrier verifies and syncs automatically without any price challenge.
        </p>
        {edmcToken ? (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
              flexWrap: 'wrap',
              paddingBlockStart: '4px',
            }}
          >
            <code className="mono" style={{ fontSize: '0.84rem', fontWeight: 600 }}>
              {edmcToken}
            </code>
            <button type="button" className="btn btn-sm" onClick={onCopyEdmcToken}>
              {copiedEdmc ? (
                <Check size={12} aria-hidden="true" />
              ) : (
                <Copy size={12} aria-hidden="true" />
              )}
              <span>{copiedEdmc ? 'Copied' : 'Copy'}</span>
            </button>
          </div>
        ) : edmcStatus?.has_token ? (
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: '8px',
              flexWrap: 'wrap',
              fontSize: '0.8rem',
            }}
          >
            <span className="muted mono">
              Active token: {edmcStatus.token_preview}
              {edmcStatus.last_used_at
                ? ` · Last synced ${formatRelativeTime(edmcStatus.last_used_at)}`
                : ' · Waiting for first EDMC sync'}
            </span>
            <button
              type="button"
              className="link-btn"
              style={{ fontSize: '0.78rem', color: 'var(--err)' }}
              disabled={edmcBusy}
              onClick={onRevokeEdmcToken}
            >
              Revoke token
            </button>
          </div>
        ) : null}
      </div>

      <div
        className="dash-card-foot"
        style={{ paddingBlockStart: '12px', borderTop: '1px solid var(--border)' }}
      >
        <button type="button" className="btn btn-sm" onClick={onLogout}>
          <LogOut size={13} aria-hidden="true" />
          <span>Sign out</span>
        </button>

        {confirmDelete ? (
          <div style={{ display: 'inline-flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }}>
            <input
              type="password"
              className="api-param-input"
              style={{ inlineSize: '165px', padding: '5px 9px', fontSize: '0.78rem' }}
              placeholder="Confirm password..."
              autoComplete="current-password"
              value={deletePassword}
              onChange={(e) => onSetDeletePassword(e.target.value)}
            />
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                onSetConfirmDelete(false);
                onSetDeletePassword('');
              }}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-sm"
              style={{ color: 'var(--err)', borderColor: 'var(--err)' }}
              disabled={deletingAccount || !deletePassword}
              onClick={onDeleteAccount}
            >
              {deletingAccount ? 'Deleting...' : 'Confirm Delete'}
            </button>
            {deleteError ? (
              <span style={{ fontSize: '0.76rem', color: 'var(--err)' }}>{deleteError}</span>
            ) : null}
          </div>
        ) : (
          <button
            type="button"
            className="link-btn"
            style={{ fontSize: '0.8rem', color: 'var(--err)' }}
            onClick={() => onSetConfirmDelete(true)}
          >
            Delete account
          </button>
        )}
      </div>
    </section>
  );
}
