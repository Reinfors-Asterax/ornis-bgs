import type { Dispatch, FormEvent, SetStateAction } from 'react';
import { Save, Send } from 'lucide-react';
import type { CarrierSettings, DashboardCarrier, DiscordAlerts } from '../../types';

const DEFAULT_ALERTS: DiscordAlerts = {
  departure: true,
  cancelled: true,
  arrival: true,
  promotions: true,
};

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
  const alerts: DiscordAlerts = {
    ...DEFAULT_ALERTS,
    ...(draft.discord_alerts ?? {}),
  };

  function toggleAlert(key: keyof DiscordAlerts, checked: boolean) {
    setDraft((prev) => ({
      ...prev,
      discord_alerts: {
        ...DEFAULT_ALERTS,
        ...(prev.discord_alerts ?? {}),
        [key]: checked,
      },
    }));
  }

  return (
    <form className="dash-form" onSubmit={onSave}>
      <p className="muted" style={{ margin: 0, fontSize: '0.8rem', lineHeight: 1.45 }}>
        Carrier name, docking access, tariff, services, and jumps sync automatically from the Ornis
        EDMC plugin. Configure Squadron tag, public note, and Discord alerts below.
      </p>

      <div className="dash-field-row">
        <label className="dash-field" style={{ maxInlineSize: '140px' }}>
          <span>Squadron Tag</span>
          <input
            type="text"
            className="api-param-input mono"
            maxLength={16}
            placeholder="GFCM"
            value={draft.squadron_tag}
            onChange={(e) => setDraft((prev) => ({ ...prev, squadron_tag: e.target.value }))}
          />
        </label>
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
      </div>

      <div className="dash-toggles">
        <label className="dash-toggle">
          <input
            type="checkbox"
            checked={draft.is_public}
            onChange={(e) => setDraft((prev) => ({ ...prev, is_public: e.target.checked }))}
          />
          <span>Expose in public Carrier API</span>
        </label>
      </div>

      <div className="dash-promo-box" style={{ gap: '10px' }}>
        <strong
          style={{
            fontSize: '0.84rem',
            display: 'inline-flex',
            alignItems: 'center',
            gap: '6px',
          }}
        >
          <Send size={13} aria-hidden="true" />
          <span>Discord Webhook &amp; Alerts</span>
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

        <label className="dash-field">
          <span>Carrier Image URL (optional, shown in Discord embeds)</span>
          <input
            type="url"
            className="api-param-input mono"
            maxLength={500}
            placeholder="https://... (PNG, JPG, WebP)"
            value={draft.carrier_image_url ?? ''}
            onChange={(e) =>
              setDraft((prev) => ({ ...prev, carrier_image_url: e.target.value }))
            }
          />
        </label>

        {draft.carrier_image_url && /^https:\/\//i.test(draft.carrier_image_url.trim()) ? (
          <img
            src={draft.carrier_image_url.trim()}
            alt="Carrier embed preview"
            loading="lazy"
            style={{
              inlineSize: '100%',
              maxBlockSize: '140px',
              objectFit: 'cover',
              borderRadius: '8px',
              border: '1px solid var(--border)',
            }}
          />
        ) : null}

        <div className="dash-toggles" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(175px, 1fr))', gap: '6px 12px' }}>
          <label className="dash-toggle">
            <input
              type="checkbox"
              checked={alerts.departure}
              onChange={(e) => toggleAlert('departure', e.target.checked)}
            />
            <span>Jump scheduled</span>
          </label>
          <label className="dash-toggle">
            <input
              type="checkbox"
              checked={alerts.cancelled}
              onChange={(e) => toggleAlert('cancelled', e.target.checked)}
            />
            <span>Jump cancelled</span>
          </label>
          <label className="dash-toggle">
            <input
              type="checkbox"
              checked={alerts.arrival}
              onChange={(e) => toggleAlert('arrival', e.target.checked)}
            />
            <span>Jump arrived</span>
          </label>
          <label className="dash-toggle">
            <input
              type="checkbox"
              checked={alerts.promotions}
              onChange={(e) => toggleAlert('promotions', e.target.checked)}
            />
            <span>Hauling promotions</span>
          </label>
        </div>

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
          {carrier.settings.jump_destination ? (
            <button
              type="button"
              className="btn btn-sm"
              disabled={Boolean(discordBusy) || !hasWebhook}
              onClick={() => onSendDiscord('jump')}
            >
              <Send size={12} aria-hidden="true" />
              <span>{discordBusy === 'jump' ? 'Sending...' : 'Send Jump Alert'}</span>
            </button>
          ) : null}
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
          <span>{saving ? 'Saving...' : 'Save Settings'}</span>
        </button>
      </div>
    </form>
  );
}
