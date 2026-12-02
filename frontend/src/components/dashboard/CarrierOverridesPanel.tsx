import type { Dispatch, FormEvent, SetStateAction } from 'react';
import { Save, Send } from 'lucide-react';
import type { CarrierSettings, DashboardCarrier, DockingAccess } from '../../types';

const DOCKING_OPTIONS: { id: DockingAccess; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'squadronfriends', label: 'Squad & Friends' },
  { id: 'squadron', label: 'Squadron' },
  { id: 'friends', label: 'Friends' },
  { id: 'none', label: 'Closed' },
];

interface CarrierOverridesPanelProps {
  carrier: DashboardCarrier;
  draft: CarrierSettings;
  setDraft: Dispatch<SetStateAction<CarrierSettings>>;
  saving: boolean;
  feedback: { tone: 'ok' | 'err'; text: string } | null;
  discordBusy: string | null;
  discordFeedback: { tone: 'ok' | 'err'; text: string } | null;
  onSave: (e: FormEvent) => void;
  onRelease: (marketId: string) => void;
  onSendDiscord: (type: 'status' | 'jump') => void;
}

export function CarrierOverridesPanel({
  carrier,
  draft,
  setDraft,
  saving,
  feedback,
  discordBusy,
  discordFeedback,
  onSave,
  onRelease,
  onSendDiscord,
}: CarrierOverridesPanelProps) {
  const hasWebhook = Boolean(draft.discord_webhook_url || carrier.settings.discord_webhook_url);

  return (
    <form className="dash-form" onSubmit={onSave}>
      <p className="muted" style={{ margin: 0, fontSize: '0.8rem', lineHeight: 1.45 }}>
        Optional metadata EDDN doesn&apos;t broadcast (custom name, docking policy, planned jumps,
        and hauler notes).
      </p>

      <div className="dash-field-row">
        <label className="dash-field">
          <span>Carrier Name</span>
          <input
            type="text"
            className="api-param-input"
            maxLength={96}
            placeholder="e.g. HMS Sovereign"
            value={draft.display_name}
            onChange={(e) => setDraft((prev) => ({ ...prev, display_name: e.target.value }))}
          />
        </label>
        <label className="dash-field" style={{ maxInlineSize: '120px' }}>
          <span>Squadron</span>
          <input
            type="text"
            className="api-param-input mono"
            maxLength={16}
            placeholder="ORNS"
            value={draft.squadron_tag}
            onChange={(e) => setDraft((prev) => ({ ...prev, squadron_tag: e.target.value }))}
          />
        </label>
      </div>

      <div className="dash-field">
        <span>Docking Access</span>
        <div className="api-ai-stack-row" role="radiogroup" aria-label="Docking access">
          {DOCKING_OPTIONS.map((opt) => {
            const active = draft.docking_access === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                role="radio"
                aria-checked={active}
                className={active ? 'api-ai-stack-pill active' : 'api-ai-stack-pill'}
                onClick={() => setDraft((prev) => ({ ...prev, docking_access: opt.id }))}
              >
                {opt.label}
              </button>
            );
          })}
        </div>
      </div>

      <div className="dash-field-row">
        <label className="dash-field">
          <span>Next Planned Jump</span>
          <input
            type="text"
            className="api-param-input"
            maxLength={128}
            placeholder="System name (optional)"
            value={draft.jump_destination}
            onChange={(e) => setDraft((prev) => ({ ...prev, jump_destination: e.target.value }))}
          />
        </label>
        <label className="dash-field" style={{ maxInlineSize: '130px' }}>
          <span>Jump ETA</span>
          <input
            type="text"
            className="api-param-input"
            maxLength={64}
            placeholder="20:00 UTC"
            value={draft.jump_eta}
            onChange={(e) => setDraft((prev) => ({ ...prev, jump_eta: e.target.value }))}
          />
        </label>
      </div>

      <div className="dash-field-row">
        <label className="dash-field">
          <span>Public Note</span>
          <input
            type="text"
            className="api-param-input"
            maxLength={280}
            placeholder="Note shown to haulers & API users..."
            value={draft.public_note}
            onChange={(e) => setDraft((prev) => ({ ...prev, public_note: e.target.value }))}
          />
        </label>
        <label className="dash-field" style={{ maxInlineSize: '96px' }}>
          <span>Tariff %</span>
          <input
            type="number"
            min={0}
            max={100}
            className="api-param-input mono"
            value={draft.tariff_pct}
            onChange={(e) =>
              setDraft((prev) => ({
                ...prev,
                tariff_pct: Math.min(100, Math.max(0, Number(e.target.value) || 0)),
              }))
            }
          />
        </label>
      </div>

      <div className="dash-toggles">
        <label className="dash-toggle">
          <input
            type="checkbox"
            checked={draft.notorious_allowed}
            onChange={(e) =>
              setDraft((prev) => ({ ...prev, notorious_allowed: e.target.checked }))
            }
          />
          <span>Allow notorious docking</span>
        </label>
        <label className="dash-toggle">
          <input
            type="checkbox"
            checked={draft.is_public}
            onChange={(e) => setDraft((prev) => ({ ...prev, is_public: e.target.checked }))}
          />
          <span>Expose in public Carrier API</span>
        </label>
      </div>

      <div className="dash-promo-box" style={{ gap: '8px' }}>
        <strong
          style={{
            fontSize: '0.82rem',
            display: 'inline-flex',
            alignItems: 'center',
            gap: '6px',
          }}
        >
          <Send size={13} aria-hidden="true" />
          <span>Discord Webhook</span>
        </strong>
        <label className="dash-field">
          <span>Webhook URL (kept private)</span>
          <input
            type="url"
            className="api-param-input mono"
            maxLength={255}
            placeholder="https://discord.com/api/webhooks/..."
            value={draft.discord_webhook_url ?? ''}
            onChange={(e) =>
              setDraft((prev) => ({ ...prev, discord_webhook_url: e.target.value }))
            }
          />
        </label>
        <label className="dash-toggle">
          <input
            type="checkbox"
            checked={draft.discord_notify_jumps ?? true}
            onChange={(e) =>
              setDraft((prev) => ({ ...prev, discord_notify_jumps: e.target.checked }))
            }
          />
          <span>Auto-post jump alerts from EDMC plugin</span>
        </label>
        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
          <button
            type="button"
            className="btn btn-sm"
            disabled={Boolean(discordBusy) || !hasWebhook}
            onClick={() => onSendDiscord('status')}
          >
            <Send size={12} aria-hidden="true" />
            <span>{discordBusy === 'status' ? 'Sending...' : 'Send Status to Discord'}</span>
          </button>
          <button
            type="button"
            className="btn btn-sm"
            disabled={Boolean(discordBusy) || !hasWebhook}
            onClick={() => onSendDiscord('jump')}
          >
            <Send size={12} aria-hidden="true" />
            <span>{discordBusy === 'jump' ? 'Sending...' : 'Send Jump Alert'}</span>
          </button>
        </div>
        {discordFeedback ? (
          <p
            style={{
              margin: 0,
              fontSize: '0.78rem',
              color: discordFeedback.tone === 'ok' ? 'var(--ok)' : 'var(--err)',
            }}
          >
            {discordFeedback.text}
          </p>
        ) : null}
      </div>

      {feedback ? (
        <p
          style={{
            margin: 0,
            fontSize: '0.82rem',
            color: feedback.tone === 'ok' ? 'var(--ok)' : 'var(--err)',
          }}
        >
          {feedback.text}
        </p>
      ) : null}

      <div className="dash-card-foot">
        <button
          type="button"
          className="link-btn"
          style={{ fontSize: '0.78rem', color: 'var(--err)' }}
          onClick={() => onRelease(carrier.market_id)}
        >
          Unlink carrier
        </button>
        <button type="submit" className="btn btn-primary btn-sm" disabled={saving}>
          <Save size={13} aria-hidden="true" />
          <span>{saving ? 'Saving...' : 'Save Overrides'}</span>
        </button>
      </div>
    </form>
  );
}
