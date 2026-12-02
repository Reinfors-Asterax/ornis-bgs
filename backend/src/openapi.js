export function buildOpenApiSpec(baseUrl) {
  return {
    openapi: '3.0.3',
    info: {
      title: 'Ornis Elite Dangerous BGS API',
      version: '1.0.0',
      description:
        'Public read-only JSON API for live Elite Dangerous Background Simulation (BGS) telemetry sourced from EDDN. No API key required.',
    },
    servers: [{ url: baseUrl }],
    paths: {
      '/api/stats': {
        get: {
          tags: ['Galaxy'],
          summary: 'Galaxy-wide summary statistics',
          responses: {
            200: { description: 'Counts of systems, factions, active conflicts, and latest tick.' },
          },
        },
      },
      '/api/ticks': {
        get: {
          tags: ['Galaxy'],
          summary: 'Recent confirmed daily BGS ticks (UTC)',
          parameters: [
            {
              name: 'limit',
              in: 'query',
              schema: { type: 'integer', minimum: 1, maximum: 60, default: 14 },
              description: 'Number of tick records to return.',
            },
          ],
          responses: { 200: { description: 'List of confirmed ticks ordered newest first.' } },
        },
      },
      '/api/systems': {
        get: {
          tags: ['Systems'],
          summary: 'Search and filter populated star systems',
          parameters: [
            { name: 'q', in: 'query', schema: { type: 'string' }, description: 'System name prefix.' },
            {
              name: 'state',
              in: 'query',
              schema: { type: 'string' },
              description: 'Filter systems containing a faction in this BGS state (e.g. War, Boom).',
            },
            {
              name: 'near',
              in: 'query',
              schema: { type: 'string' },
              description: 'Reference system name for 3D distance search (e.g. Sol).',
            },
            {
              name: 'radius',
              in: 'query',
              schema: { type: 'number', minimum: 1, maximum: 250, default: 30 },
              description: 'Search radius in light-years when near is provided.',
            },
            {
              name: 'sort',
              in: 'query',
              schema: { type: 'string', enum: ['updated', 'population', 'name', 'distance'] },
              description: 'Sort order (defaults to distance when near is set, otherwise updated).',
            },
            {
              name: 'limit',
              in: 'query',
              schema: { type: 'integer', minimum: 1, maximum: 100, default: 25 },
            },
            {
              name: 'offset',
              in: 'query',
              schema: { type: 'integer', minimum: 0, default: 0 },
            },
          ],
          responses: { 200: { description: 'Paginated list of systems.' } },
        },
      },
      '/api/systems/{address}': {
        get: {
          tags: ['Systems'],
          summary: 'Full system telemetry, factions, conflicts, stations, and 30d history',
          parameters: [
            {
              name: 'address',
              in: 'path',
              required: true,
              schema: { type: 'string', pattern: '^\\d+$' },
              description: '64-bit Elite Dangerous SystemAddress (pass as string).',
            },
          ],
          responses: {
            200: { description: 'Detailed system object with factions, deltas, stations, conflicts, and history.' },
            404: { description: 'System not found.' },
          },
        },
      },
      '/api/systems/{address}/nearby': {
        get: {
          tags: ['Systems'],
          summary: 'Nearby populated systems with expansion slot counts',
          parameters: [
            {
              name: 'address',
              in: 'path',
              required: true,
              schema: { type: 'string', pattern: '^\\d+$' },
              description: '64-bit SystemAddress of the origin system.',
            },
            {
              name: 'radius',
              in: 'query',
              schema: { type: 'number', minimum: 1, maximum: 100, default: 20 },
              description: 'Radius in light-years (20 Ly is standard BGS expansion range).',
            },
            {
              name: 'limit',
              in: 'query',
              schema: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
            },
          ],
          responses: { 200: { description: 'Nearby systems sorted by distance.' } },
        },
      },
      '/api/factions': {
        get: {
          tags: ['Factions'],
          summary: 'Search minor factions',
          parameters: [
            { name: 'q', in: 'query', schema: { type: 'string' }, description: 'Faction name substring.' },
            {
              name: 'sort',
              in: 'query',
              schema: { type: 'string', enum: ['systems', 'name', 'updated'], default: 'systems' },
            },
            {
              name: 'limit',
              in: 'query',
              schema: { type: 'integer', minimum: 1, maximum: 100, default: 25 },
            },
            {
              name: 'offset',
              in: 'query',
              schema: { type: 'integer', minimum: 0, default: 0 },
            },
          ],
          responses: { 200: { description: 'Paginated list of minor factions.' } },
        },
      },
      '/api/factions/{id}': {
        get: {
          tags: ['Factions'],
          summary: 'Faction metadata, summary metrics, system presence, and conflicts',
          parameters: [
            {
              name: 'id',
              in: 'path',
              required: true,
              schema: { type: 'integer' },
              description: 'Numeric Ornis faction ID.',
            },
          ],
          responses: {
            200: { description: 'Detailed faction object.' },
            404: { description: 'Faction not found.' },
          },
        },
      },
      '/api/factions/{id}/history': {
        get: {
          tags: ['Factions'],
          summary: 'Multi-system influence history for a faction',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'integer' } },
            {
              name: 'days',
              in: 'query',
              schema: { type: 'integer', minimum: 1, maximum: 90, default: 30 },
            },
          ],
          responses: { 200: { description: 'Time-series snapshots across top 8 systems.' } },
        },
      },
      '/api/conflicts': {
        get: {
          tags: ['Conflicts'],
          summary: 'Search active or pending wars, civil wars, and elections',
          parameters: [
            { name: 'q', in: 'query', schema: { type: 'string' }, description: 'System or faction name.' },
            {
              name: 'type',
              in: 'query',
              schema: { type: 'string', enum: ['war', 'civilwar', 'election'] },
            },
            {
              name: 'status',
              in: 'query',
              schema: { type: 'string', enum: ['active', 'pending'] },
            },
            {
              name: 'limit',
              in: 'query',
              schema: { type: 'integer', minimum: 1, maximum: 100, default: 30 },
            },
            {
              name: 'offset',
              in: 'query',
              schema: { type: 'integer', minimum: 0, default: 0 },
            },
          ],
          responses: { 200: { description: 'Paginated list of conflicts.' } },
        },
      },
      '/api/watchlist': {
        get: {
          tags: ['Squadron'],
          summary: 'Batch telemetry for up to 24 systems and 24 factions',
          parameters: [
            {
              name: 'systems',
              in: 'query',
              schema: { type: 'string' },
              description: 'Comma-separated 64-bit SystemAddress strings.',
            },
            {
              name: 'factions',
              in: 'query',
              schema: { type: 'string' },
              description: 'Comma-separated numeric faction IDs.',
            },
          ],
          responses: { 200: { description: 'Batch telemetry snapshot plus latestTick.' } },
        },
      },
      '/api/commodities': {
        get: {
          tags: ['Trade'],
          summary: 'List tracked commodities',
          parameters: [
            { name: 'q', in: 'query', schema: { type: 'string' }, description: 'Filter by commodity name or symbol.' },
          ],
          responses: { 200: { description: 'List of tracked commodities.' } },
        },
      },
      '/api/stations/{marketId}/market': {
        get: {
          tags: ['Trade'],
          summary: 'Live commodity market board for a station or Fleet Carrier',
          parameters: [
            {
              name: 'marketId',
              in: 'path',
              required: true,
              schema: { type: 'string', pattern: '^\\d+$' },
              description: '64-bit Elite Dangerous MarketID.',
            },
          ],
          responses: {
            200: { description: 'Station metadata and active commodity buy/sell prices.' },
            404: { description: 'Station not found.' },
          },
        },
      },
      '/api/markets/best': {
        get: {
          tags: ['Trade'],
          summary: 'Find best buy or sell prices for a commodity (NPC & Fleet Carriers)',
          parameters: [
            { name: 'commodity', in: 'query', required: true, schema: { type: 'string' } },
            { name: 'mode', in: 'query', schema: { type: 'string', enum: ['buy', 'sell'], default: 'buy' } },
            { name: 'near', in: 'query', schema: { type: 'string' } },
            { name: 'radius', in: 'query', schema: { type: 'number', default: 60 } },
            { name: 'minPad', in: 'query', schema: { type: 'string', enum: ['S', 'M', 'L'] } },
            { name: 'minQty', in: 'query', schema: { type: 'integer', default: 1 } },
            { name: 'maxLs', in: 'query', schema: { type: 'number' } },
            { name: 'includeCarriers', in: 'query', schema: { type: 'boolean', default: true } },
            { name: 'faction', in: 'query', schema: { type: 'string' }, description: 'Filter by controlling faction.' },
            { name: 'limit', in: 'query', schema: { type: 'integer', default: 25 } },
          ],
          responses: { 200: { description: 'Ranked list of stations with prices and stock/demand.' } },
        },
      },
      '/api/markets/routes': {
        get: {
          tags: ['Trade'],
          summary: 'Single-hop commodity trade route finder (with BGS faction & carrier filters)',
          parameters: [
            { name: 'near', in: 'query', schema: { type: 'string', default: 'Sol' } },
            { name: 'radius', in: 'query', schema: { type: 'number', default: 50 } },
            { name: 'maxHop', in: 'query', schema: { type: 'number', default: 40 } },
            { name: 'minPad', in: 'query', schema: { type: 'string', enum: ['S', 'M', 'L'], default: 'L' } },
            { name: 'minQty', in: 'query', schema: { type: 'integer', default: 100 } },
            { name: 'cargo', in: 'query', schema: { type: 'integer', default: 720 } },
            { name: 'minProfit', in: 'query', schema: { type: 'integer', default: 1000 } },
            { name: 'includeCarriers', in: 'query', schema: { type: 'boolean', default: true } },
            { name: 'commodity', in: 'query', schema: { type: 'string' } },
            { name: 'sellFaction', in: 'query', schema: { type: 'string' }, description: 'Filter sell stations by controlling faction for BGS.' },
            { name: 'limit', in: 'query', schema: { type: 'integer', default: 25 } },
          ],
          responses: { 200: { description: 'Top profitable trade routes.' } },
        },
      },
      '/api/carriers': {
        get: {
          tags: ['Fleet Carriers'],
          summary: 'Search and filter live EDDN Fleet Carriers',
          parameters: [
            { name: 'q', in: 'query', schema: { type: 'string' }, description: 'Carrier callsign/name or system name substring.' },
            { name: 'near', in: 'query', schema: { type: 'string' }, description: 'Reference system name for 3D Ly distance search (e.g. Sol).' },
            { name: 'radius', in: 'query', schema: { type: 'number', minimum: 1, maximum: 500, default: 60 }, description: 'Search radius in light-years when near is provided.' },
            { name: 'commodity', in: 'query', schema: { type: 'string' }, description: 'Filter carriers actively buying or selling this commodity (symbol or name).' },
            { name: 'hasMarket', in: 'query', schema: { type: 'boolean', default: false }, description: 'Only return carriers with active commodity stock or demand.' },
            { name: 'verified', in: 'query', schema: { type: 'boolean', default: false }, description: 'Only return EDDN-verified Fleet Carriers.' },
            { name: 'sort', in: 'query', schema: { type: 'string', enum: ['updated', 'items', 'distance', 'name'] }, description: 'Sort order (defaults to distance when near is set, otherwise updated).' },
            { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100, default: 25 } },
            { name: 'offset', in: 'query', schema: { type: 'integer', minimum: 0, default: 0 } },
          ],
          responses: { 200: { description: 'Paginated list of Fleet Carriers with system coordinates, market item counts, and verification status.' } },
        },
      },
      '/api/carriers/{id}': {
        get: {
          tags: ['Fleet Carriers'],
          summary: 'Fleet Carrier profile, live commodity market, and active promotions',
          parameters: [
            {
              name: 'id',
              in: 'path',
              required: true,
              schema: { type: 'string' },
              description: '64-bit MarketID string or Fleet Carrier callsign (e.g. K4V-91B).',
            },
          ],
          responses: {
            200: { description: 'Fleet Carrier metadata, live EDDN market board, and active promoted hauling orders.' },
            404: { description: 'Fleet Carrier not found.' },
          },
        },
      },
      '/api/promotions': {
        get: {
          tags: ['Fleet Carriers'],
          summary: 'Active promoted Fleet Carrier loading & unloading orders',
          parameters: [
            { name: 'order_type', in: 'query', schema: { type: 'string', enum: ['loading', 'unloading'] }, description: 'Filter by loading (carrier buying) or unloading (carrier selling).' },
            { name: 'commodity', in: 'query', schema: { type: 'string' }, description: 'Filter by commodity symbol or name.' },
            { name: 'verified', in: 'query', schema: { type: 'boolean', default: false }, description: 'Only return orders from EDDN-verified carrier owners.' },
            { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100, default: 24 } },
          ],
          responses: { 200: { description: 'List of active promoted carrier orders enriched with live EDDN prices and quantities.' } },
        },
      },
    },
  };
}
