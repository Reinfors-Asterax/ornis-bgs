import { useState } from 'react';
import { Check, Copy, Play } from 'lucide-react';

type SnippetLang = 'curl' | 'js' | 'python';

interface EndpointSpec {
  id: string;
  method: 'GET';
  path: string;
  defaultRequest: string;
  description: string;
  params?: string;
}

interface TryResult {
  status: number;
  ms: number;
  body: string;
}

const ENDPOINTS: EndpointSpec[] = [
  {
    id: 'stats',
    method: 'GET',
    path: '/api/stats',
    defaultRequest: '/api/stats',
    description:
      'Galaxy-wide counts of populated systems, tracked factions, active conflicts, and latest tick.',
  },
  {
    id: 'systems',
    method: 'GET',
    path: '/api/systems',
    defaultRequest: '/api/systems?state=War&near=Sol&radius=50&limit=10',
    description:
      'Search populated star systems by name, BGS state, or within a light-year radius of any reference system.',
    params: 'q (prefix), state (War|CivilWar|Boom|Expansion|...), near (system name), radius (1-250 Ly), limit (1-100)',
  },
  {
    id: 'system-detail',
    method: 'GET',
    path: '/api/systems/:address',
    defaultRequest: '/api/systems/10477373803',
    description:
      'Full system telemetry including present factions, active conflicts, and 30-day influence history.',
    params: 'address (64-bit Elite Dangerous SystemAddress)',
  },
  {
    id: 'system-nearby',
    method: 'GET',
    path: '/api/systems/:address/nearby',
    defaultRequest: '/api/systems/10477373803/nearby?radius=20&limit=10',
    description:
      'Find populated star systems within a 3D light-year radius (default 20 Ly expansion range).',
    params: 'radius (1-100 Ly, default 20), limit (1-50, default 20)',
  },
  {
    id: 'factions',
    method: 'GET',
    path: '/api/factions',
    defaultRequest: '/api/factions?limit=5',
    description: 'Search minor factions by name ordered by number of systems present.',
    params: 'q (substring), limit (1-100, default 25)',
  },
  {
    id: 'faction-detail',
    method: 'GET',
    path: '/api/factions/:id',
    defaultRequest: '/api/factions/1',
    description: 'Minor faction metadata and all systems where the faction currently has presence.',
    params: 'id (numeric faction ID)',
  },
  {
    id: 'conflicts',
    method: 'GET',
    path: '/api/conflicts',
    defaultRequest: '/api/conflicts?type=war&limit=10',
    description: 'Search active or pending wars, civil wars, and elections by system or faction name.',
    params: 'q (system or faction), type (war | civilwar | election), status (active | pending), limit (1-100)',
  },
  {
    id: 'ticks',
    method: 'GET',
    path: '/api/ticks',
    defaultRequest: '/api/ticks?limit=5',
    description: 'Recent detected daily BGS tick timestamps in UTC.',
    params: 'limit (1-60, default 14)',
  },
];

function buildSnippet(lang: SnippetLang, origin: string, reqPath: string): string {
  const url = `${origin}${reqPath}`;
  if (lang === 'curl') return `curl -s "${url}"`;
  if (lang === 'js') return `const res = await fetch("${url}");\nconst data = await res.json();`;
  return `import requests\ndata = requests.get("${url}", timeout=10).json()`;
}

export function ApiDocsPage() {
  const [selectedId, setSelectedId] = useState(ENDPOINTS[0].id);
  const [lang, setLang] = useState<SnippetLang>('curl');
  const [requestPaths, setRequestPaths] = useState<Record<string, string>>(() =>
    Object.fromEntries(ENDPOINTS.map((e) => [e.id, e.defaultRequest]))
  );
  const [results, setResults] = useState<Record<string, TryResult>>({});
  const [loading, setLoading] = useState(false);
  const [copied, setCopied] = useState(false);

  const origin = typeof window !== 'undefined' ? window.location.origin : 'http://localhost:4000';
  const activeEp = ENDPOINTS.find((e) => e.id === selectedId) ?? ENDPOINTS[0];
  const reqPath = requestPaths[activeEp.id] || activeEp.defaultRequest;
  const result = results[activeEp.id];

  async function runRequest() {
    setLoading(true);
    const t0 = performance.now();
    try {
      const res = await fetch(reqPath);
      const ms = Math.round(performance.now() - t0);
      const text = await res.text();
      let formatted = text;
      try {
        formatted = JSON.stringify(JSON.parse(text), null, 2);
      } catch {
        // Keep raw text
      }
      setResults((prev) => ({
        ...prev,
        [activeEp.id]: { status: res.status, ms, body: formatted },
      }));
    } catch (err) {
      const ms = Math.round(performance.now() - t0);
      setResults((prev) => ({
        ...prev,
        [activeEp.id]: {
          status: 0,
          ms,
          body: JSON.stringify({ error: (err as Error).message }, null, 2),
        },
      }));
    } finally {
      setLoading(false);
    }
  }

  async function copySnippet() {
    try {
      await navigator.clipboard.writeText(buildSnippet(lang, origin, reqPath));
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard unavailable
    }
  }

  return (
    <>
      <div className="workspace-head">
        <div>
          <h1 className="workspace-title">API Console</h1>
          <p className="workspace-sub">
            Open read-only JSON endpoints for Discord bots, squadron trackers, and overlays. Base
            URL: <span className="mono">{origin}</span>
          </p>
        </div>
      </div>

      <div className="api-layout">
        <aside className="api-sidebar" aria-label="API endpoints">
          {ENDPOINTS.map((ep) => (
            <button
              key={ep.id}
              type="button"
              className={ep.id === activeEp.id ? 'api-nav-btn active' : 'api-nav-btn'}
              onClick={() => setSelectedId(ep.id)}
            >
              <span className="method-badge">{ep.method}</span>
              <span className="mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {ep.path}
              </span>
            </button>
          ))}
        </aside>

        <section className="api-workbench" aria-label="Endpoint playground">
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBlockEnd: '8px' }}>
              <span className="method-badge">{activeEp.method}</span>
              <h2 className="mono" style={{ margin: 0, fontSize: '1.1rem', fontWeight: 500 }}>
                {activeEp.path}
              </h2>
            </div>
            <p style={{ margin: 0, fontSize: '0.92rem', color: 'var(--text-2)' }}>
              {activeEp.description}
            </p>
            {activeEp.params ? (
              <p className="muted" style={{ margin: '8px 0 0', fontSize: '0.82rem' }}>
                Parameters: <span className="mono">{activeEp.params}</span>
              </p>
            ) : null}
          </div>

          <div className="url-bar">
            <input
              type="text"
              className="field field-plain mono"
              aria-label={`Request path for ${activeEp.path}`}
              value={reqPath}
              onChange={(e) =>
                setRequestPaths((prev) => ({ ...prev, [activeEp.id]: e.target.value }))
              }
            />
            <button
              type="button"
              className="btn btn-primary"
              disabled={loading}
              onClick={() => void runRequest()}
            >
              <Play size={14} strokeWidth={1.75} aria-hidden="true" />
              <span>{loading ? 'Running...' : 'Send'}</span>
            </button>
          </div>

          <div className="code-shell">
            <div className="code-shell-head">
              <div style={{ display: 'inline-flex', gap: '6px' }}>
                {(['curl', 'js', 'python'] as const).map((item) => (
                  <button
                    key={item}
                    type="button"
                    className="filter-chip"
                    style={{
                      background: lang === item ? 'rgb(255 255 255 / 0.12)' : 'transparent',
                      color: lang === item ? '#ffffff' : '#9ea6b5',
                      borderColor: 'rgb(255 255 255 / 0.12)',
                    }}
                    onClick={() => setLang(item)}
                  >
                    {item === 'curl' ? 'cURL' : item === 'js' ? 'JavaScript' : 'Python'}
                  </button>
                ))}
              </div>
              <button
                type="button"
                className="btn btn-sm"
                style={{
                  background: 'transparent',
                  color: '#e6ebf2',
                  borderColor: 'rgb(255 255 255 / 0.15)',
                  padding: '4px 9px',
                  fontSize: '0.76rem',
                }}
                onClick={() => void copySnippet()}
              >
                {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                <span>{copied ? 'Copied' : 'Copy'}</span>
              </button>
            </div>
            <pre className="code-pre">{buildSnippet(lang, origin, reqPath)}</pre>
          </div>

          {result ? (
            <div className="code-shell">
              <div className="code-shell-head">
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
                  <span>Response</span>
                  <span
                    className={
                      result.status >= 200 && result.status < 300
                        ? 'state-pill state-ok'
                        : 'state-pill state-danger'
                    }
                  >
                    HTTP {result.status || 'ERR'}
                  </span>
                </span>
                <span className="mono">{result.ms} ms</span>
              </div>
              <pre className="code-pre">{result.body}</pre>
            </div>
          ) : null}
        </section>
      </div>
    </>
  );
}
