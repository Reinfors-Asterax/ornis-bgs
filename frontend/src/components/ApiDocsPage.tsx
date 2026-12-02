import { useMemo, useState } from 'react';
import { Check, Copy, ExternalLink, Play, RotateCcw, Sparkles } from 'lucide-react';

type SnippetLang = 'curl' | 'js' | 'python' | 'prompt';
type ResponseTab = 'live' | 'schema';
type AiPresetId = 'carrier-board' | 'discord-bot' | 'squadron-dashboard' | 'general-client';
type AiStackId = 'react-ts' | 'node' | 'python' | 'vanilla-js';

interface ParamSpec {
  name: string;
  in: 'path' | 'query';
  type: string;
  required?: boolean;
  defaultValue?: string;
  placeholder?: string;
  options?: string[];
  description: string;
}

interface EndpointSpec {
  id: string;
  group:
    | 'Galaxy & Ticks'
    | 'Systems'
    | 'Factions'
    | 'Fleet Carriers'
    | 'Trade'
    | 'Conflicts & Squadron';
  method: 'GET';
  path: string;
  title: string;
  description: string;
  params: ParamSpec[];
  exampleResponse: string;
}

interface TryResult {
  status: number;
  ms: number;
  remaining: string | null;
  body: string;
}

const ENDPOINTS: EndpointSpec[] = [
  {
    id: 'stats',
    group: 'Galaxy & Ticks',
    method: 'GET',
    path: '/api/stats',
    title: 'Galaxy Statistics',
    description:
      'Returns live totals for populated systems, tracked minor factions, active/pending conflicts, and the latest confirmed UTC tick.',
    params: [],
    exampleResponse: `{
  "systems": 20482,
  "factions": 74190,
  "activeConflicts": 1342,
  "latestTick": "2026-12-01T14:22:10.000Z"
}`,
  },
  {
    id: 'ticks',
    group: 'Galaxy & Ticks',
    method: 'GET',
    path: '/api/ticks',
    title: 'Daily BGS Ticks',
    description: 'Recent confirmed daily BGS tick timestamps in UTC (detected via multi-system quorum).',
    params: [
      {
        name: 'limit',
        in: 'query',
        type: 'integer (1–60)',
        defaultValue: '14',
        placeholder: '14',
        description: 'Maximum number of tick records to return.',
      },
    ],
    exampleResponse: `{
  "data": [
    {
      "id": 42,
      "tick_time": "2026-12-01T14:22:10.000Z",
      "detected_at": "2026-12-01T14:26:03.000Z"
    }
  ]
}`,
  },
  {
    id: 'systems',
    group: 'Systems',
    method: 'GET',
    path: '/api/systems',
    title: 'Search Systems',
    description:
      'Search populated star systems by name prefix, active BGS state, or 3D light-year radius around a reference system.',
    params: [
      {
        name: 'q',
        in: 'query',
        type: 'string',
        placeholder: 'e.g. Sol',
        description: 'System name prefix filter.',
      },
      {
        name: 'state',
        in: 'query',
        type: 'enum',
        defaultValue: 'War',
        options: [
          '',
          'War',
          'CivilWar',
          'Election',
          'Boom',
          'Expansion',
          'Investment',
          'Outbreak',
          'Famine',
          'Lockdown',
          'Bust',
          'Retreat',
        ],
        description: 'Only systems where at least one faction is in this BGS state.',
      },
      {
        name: 'near',
        in: 'query',
        type: 'string',
        defaultValue: 'Sol',
        placeholder: 'e.g. Sol',
        description: 'Origin system name for 3D spherical distance search.',
      },
      {
        name: 'radius',
        in: 'query',
        type: 'number (1–250)',
        defaultValue: '50',
        placeholder: '30',
        description: 'Radius in light-years when "near" is specified.',
      },
      {
        name: 'sort',
        in: 'query',
        type: 'enum',
        options: ['', 'updated', 'population', 'name', 'distance'],
        description: 'Sort order (defaults to distance when "near" is set).',
      },
      {
        name: 'limit',
        in: 'query',
        type: 'integer (1–100)',
        defaultValue: '10',
        placeholder: '25',
        description: 'Results per page.',
      },
      {
        name: 'offset',
        in: 'query',
        type: 'integer (0+)',
        placeholder: '0',
        description: 'Pagination offset. Use when hasMore is true.',
      },
    ],
    exampleResponse: `{
  "origin": { "system_address": "10477373803", "name": "Sol" },
  "radius": 50,
  "offset": 0,
  "limit": 10,
  "hasMore": true,
  "data": [
    {
      "system_address": "3657265287866",
      "name": "Alpha Centauri",
      "population": 12450000,
      "allegiance": "Federation",
      "controlling_faction": "Hutton Orbital Truckers Co-Operative",
      "distance_ly": 4.38,
      "updated_at": "2026-12-01T18:10:00.000Z"
    }
  ]
}`,
  },
  {
    id: 'system-detail',
    group: 'Systems',
    method: 'GET',
    path: '/api/systems/:address',
    title: 'System Details & History',
    description:
      'Complete system snapshot: metadata, present factions with last-tick influence deltas, active conflicts, docked stations, 30-day history, and tick timestamps.',
    params: [
      {
        name: 'address',
        in: 'path',
        type: 'string (64-bit int)',
        required: true,
        defaultValue: '10477373803',
        placeholder: '10477373803',
        description: 'Elite Dangerous SystemAddress (always handle as string).',
      },
    ],
    exampleResponse: `{
  "system": {
    "system_address": "10477373803",
    "name": "Sol",
    "population": 22780871744,
    "controlling_faction": "Mother Gaia"
  },
  "factions": [
    {
      "faction_id": 12,
      "name": "Mother Gaia",
      "influence": 0.6142,
      "influence_delta": 0.0125,
      "state": "Boom",
      "active_states": [{ "State": "Boom" }],
      "pending_states": [],
      "recovering_states": []
    }
  ],
  "conflicts": [],
  "stations": [
    {
      "market_id": "3228827136",
      "name": "Abraham Lincoln",
      "station_type": "Orbis",
      "max_pad_size": "L",
      "controlling_faction": "Mother Gaia"
    }
  ],
  "history": [],
  "ticks": ["2026-12-01T14:22:10.000Z"]
}`,
  },
  {
    id: 'system-nearby',
    group: 'Systems',
    method: 'GET',
    path: '/api/systems/:address/nearby',
    title: 'Nearby Expansion Targets',
    description:
      'Populated systems within a 3D radius (default 20 Ly expansion range), including faction slot counts (X/7) and whether the origin controller is already present.',
    params: [
      {
        name: 'address',
        in: 'path',
        type: 'string (64-bit int)',
        required: true,
        defaultValue: '10477373803',
        placeholder: '10477373803',
        description: 'Origin SystemAddress.',
      },
      {
        name: 'radius',
        in: 'query',
        type: 'number (1–100)',
        defaultValue: '20',
        placeholder: '20',
        description: 'Radius in light-years.',
      },
      {
        name: 'limit',
        in: 'query',
        type: 'integer (1–50)',
        defaultValue: '10',
        placeholder: '20',
        description: 'Maximum nearby systems returned.',
      },
    ],
    exampleResponse: `{
  "origin": { "system_address": "10477373803", "name": "Sol" },
  "radius": 20,
  "data": [
    {
      "system_address": "3657265287866",
      "name": "Alpha Centauri",
      "distance_ly": 4.38,
      "faction_count": 6,
      "controller_present": 0,
      "controlling_faction": "Hutton Orbital Truckers Co-Operative"
    }
  ]
}`,
  },
  {
    id: 'factions',
    group: 'Factions',
    method: 'GET',
    path: '/api/factions',
    title: 'Search Factions',
    description: 'Search minor factions by name substring, ordered by system presence count.',
    params: [
      {
        name: 'q',
        in: 'query',
        type: 'string',
        placeholder: 'e.g. Pilots Federation',
        description: 'Case-insensitive substring match on faction name.',
      },
      {
        name: 'sort',
        in: 'query',
        type: 'enum',
        defaultValue: 'systems',
        options: ['systems', 'name', 'updated'],
        description: 'Sort order.',
      },
      {
        name: 'limit',
        in: 'query',
        type: 'integer (1–100)',
        defaultValue: '10',
        placeholder: '25',
        description: 'Results per page.',
      },
      {
        name: 'offset',
        in: 'query',
        type: 'integer (0+)',
        placeholder: '0',
        description: 'Pagination offset.',
      },
    ],
    exampleResponse: `{
  "offset": 0,
  "limit": 10,
  "hasMore": true,
  "data": [
    {
      "id": 1,
      "name": "Pilots' Federation Local Branch",
      "allegiance": "Independent",
      "government": "Democracy",
      "system_count": 12,
      "updated_at": "2026-12-01T18:05:00.000Z"
    }
  ]
}`,
  },
  {
    id: 'faction-detail',
    group: 'Factions',
    method: 'GET',
    path: '/api/factions/:id',
    title: 'Faction Details & Presence',
    description:
      'Minor faction profile, aggregated control/population summary, active conflicts, and every system where the faction is present (with influence deltas).',
    params: [
      {
        name: 'id',
        in: 'path',
        type: 'integer',
        required: true,
        defaultValue: '1',
        placeholder: '1',
        description: 'Numeric faction ID from /api/factions.',
      },
    ],
    exampleResponse: `{
  "faction": { "id": 1, "name": "Mother Gaia", "allegiance": "Federation" },
  "summary": {
    "total_systems": 8,
    "controlled_systems": 5,
    "controlled_population": 25400000000,
    "avg_influence": 0.421,
    "active_conflicts": 1,
    "state_counts": { "Boom": 5, "War": 1, "None": 2 }
  },
  "systems": [],
  "conflicts": []
}`,
  },
  {
    id: 'faction-history',
    group: 'Factions',
    method: 'GET',
    path: '/api/factions/:id/history',
    title: 'Faction Multi-System History',
    description: 'Influence snapshots across the faction’s top 8 systems over 1–90 days.',
    params: [
      {
        name: 'id',
        in: 'path',
        type: 'integer',
        required: true,
        defaultValue: '1',
        placeholder: '1',
        description: 'Numeric faction ID.',
      },
      {
        name: 'days',
        in: 'query',
        type: 'integer (1–90)',
        defaultValue: '30',
        placeholder: '30',
        description: 'Lookback window in days.',
      },
    ],
    exampleResponse: `{
  "data": [
    {
      "system_address": "10477373803",
      "system_name": "Sol",
      "influence": 0.6142,
      "state": "Boom",
      "recorded_at": "2026-12-01T15:00:00.000Z"
    }
  ],
  "ticks": ["2026-12-01T14:22:10.000Z"]
}`,
  },
  {
    id: 'conflicts',
    group: 'Conflicts & Squadron',
    method: 'GET',
    path: '/api/conflicts',
    title: 'Active & Pending Conflicts',
    description: 'Filter wars, civil wars, and elections by system/faction name, type, and status.',
    params: [
      {
        name: 'q',
        in: 'query',
        type: 'string',
        placeholder: 'System or faction name',
        description: 'Matches system name or either participating faction.',
      },
      {
        name: 'type',
        in: 'query',
        type: 'enum',
        defaultValue: 'war',
        options: ['', 'war', 'civilwar', 'election'],
        description: 'Conflict type filter.',
      },
      {
        name: 'status',
        in: 'query',
        type: 'enum',
        options: ['', 'active', 'pending'],
        description: 'Conflict status filter.',
      },
      {
        name: 'limit',
        in: 'query',
        type: 'integer (1–100)',
        defaultValue: '10',
        placeholder: '30',
        description: 'Results per page.',
      },
      {
        name: 'offset',
        in: 'query',
        type: 'integer (0+)',
        placeholder: '0',
        description: 'Pagination offset.',
      },
    ],
    exampleResponse: `{
  "offset": 0,
  "limit": 10,
  "hasMore": true,
  "data": [
    {
      "system_address": "10477373803",
      "system_name": "Sol",
      "war_type": "war",
      "status": "active",
      "faction1_name": "Faction A",
      "faction1_stake": "Abraham Lincoln",
      "faction1_won_days": 2,
      "faction2_name": "Faction B",
      "faction2_stake": "",
      "faction2_won_days": 1
    }
  ]
}`,
  },
  {
    id: 'watchlist',
    group: 'Conflicts & Squadron',
    method: 'GET',
    path: '/api/watchlist',
    title: 'Batch Squadron Watchlist',
    description:
      'Fetch live telemetry for up to 24 systems and 24 factions in a single HTTP request — ideal for Discord bots and daily briefings.',
    params: [
      {
        name: 'systems',
        in: 'query',
        type: 'csv (strings)',
        defaultValue: '10477373803',
        placeholder: '10477373803,3657265287866',
        description: 'Comma-separated 64-bit SystemAddress values (max 24).',
      },
      {
        name: 'factions',
        in: 'query',
        type: 'csv (integers)',
        defaultValue: '1',
        placeholder: '1,2,3',
        description: 'Comma-separated faction IDs (max 24).',
      },
    ],
    exampleResponse: `{
  "latestTick": "2026-12-01T14:22:10.000Z",
  "systems": [
    {
      "system_address": "10477373803",
      "name": "Sol",
      "controlling_faction": "Mother Gaia",
      "controlling_influence": 0.6142,
      "controlling_state": "Boom",
      "conflict_count": 0,
      "faction_count": 7
    }
  ],
  "factions": [
    {
      "id": 1,
      "name": "Mother Gaia",
      "system_count": 8,
      "controlled_systems": 5,
      "avg_influence": 0.421,
      "conflict_count": 1
    }
  ]
}`,
  },
  {
    id: 'commodities',
    group: 'Trade',
    method: 'GET',
    path: '/api/commodities',
    title: 'List Commodities',
    description: 'Lists all commodities currently tracked from EDDN commodity/3 market snapshots.',
    params: [
      {
        name: 'q',
        in: 'query',
        type: 'string',
        placeholder: 'e.g. tritium',
        description: 'Optional substring filter by name or symbol.',
      },
    ],
    exampleResponse: `{
  "data": [
    { "id": 1, "symbol": "tritium", "name": "Tritium" },
    { "id": 2, "symbol": "gold", "name": "Gold" }
  ]
}`,
  },
  {
    id: 'markets-best',
    group: 'Trade',
    method: 'GET',
    path: '/api/markets/best',
    title: 'Best Buy / Sell Prices',
    description:
      'Find lowest buy or highest sell prices for a commodity across NPC stations and Fleet Carriers.',
    params: [
      {
        name: 'commodity',
        in: 'query',
        type: 'string',
        required: true,
        defaultValue: 'tritium',
        placeholder: 'tritium',
        description: 'Commodity symbol, name, or numeric ID.',
      },
      {
        name: 'mode',
        in: 'query',
        type: 'enum',
        defaultValue: 'buy',
        options: ['buy', 'sell'],
        description: 'Buy (lowest price) or Sell (highest price).',
      },
      {
        name: 'near',
        in: 'query',
        type: 'string',
        defaultValue: 'Sol',
        placeholder: 'Sol',
        description: 'Reference system for distance filtering.',
      },
      {
        name: 'radius',
        in: 'query',
        type: 'number (1–250)',
        defaultValue: '60',
        placeholder: '60',
        description: 'Search radius in Ly.',
      },
      {
        name: 'minPad',
        in: 'query',
        type: 'enum',
        defaultValue: 'L',
        options: ['S', 'M', 'L'],
        description: 'Minimum landing pad size.',
      },
      {
        name: 'includeCarriers',
        in: 'query',
        type: 'enum',
        defaultValue: 'true',
        options: ['true', 'false'],
        description: 'Include Fleet Carrier markets.',
      },
      {
        name: 'faction',
        in: 'query',
        type: 'string',
        placeholder: 'Optional faction name',
        description: 'Filter by controlling faction (for BGS trade).',
      },
    ],
    exampleResponse: `{
  "commodity": { "id": 1, "symbol": "tritium", "name": "Tritium" },
  "mode": "buy",
  "data": [
    {
      "market_id": "3228827136",
      "station_name": "Abraham Lincoln",
      "is_carrier": 0,
      "max_pad_size": "L",
      "system_name": "Sol",
      "buy_price": 49850,
      "stock": 14200,
      "distance_ly": 0
    }
  ]
}`,
  },
  {
    id: 'markets-routes',
    group: 'Trade',
    method: 'GET',
    path: '/api/markets/routes',
    title: 'Trade Route Finder',
    description:
      'Computes top profitable single-hop commodity routes across NPC stations & Fleet Carriers, with optional BGS sell-faction targeting.',
    params: [
      {
        name: 'near',
        in: 'query',
        type: 'string',
        defaultValue: 'Sol',
        placeholder: 'Sol',
        description: 'Center system.',
      },
      {
        name: 'radius',
        in: 'query',
        type: 'number (5–150)',
        defaultValue: '50',
        placeholder: '50',
        description: 'Search sphere radius in Ly.',
      },
      {
        name: 'maxHop',
        in: 'query',
        type: 'number (1–150)',
        defaultValue: '40',
        placeholder: '40',
        description: 'Maximum Ly between buy and sell systems.',
      },
      {
        name: 'cargo',
        in: 'query',
        type: 'integer (1–2000)',
        defaultValue: '720',
        placeholder: '720',
        description: 'Ship cargo capacity in tons.',
      },
      {
        name: 'minPad',
        in: 'query',
        type: 'enum',
        defaultValue: 'L',
        options: ['S', 'M', 'L'],
        description: 'Minimum landing pad size.',
      },
      {
        name: 'includeCarriers',
        in: 'query',
        type: 'enum',
        defaultValue: 'true',
        options: ['true', 'false'],
        description: 'Include Fleet Carrier markets.',
      },
      {
        name: 'sellFaction',
        in: 'query',
        type: 'string',
        placeholder: 'Optional BGS target faction',
        description: 'Only sell at stations controlled by this faction.',
      },
    ],
    exampleResponse: `{
  "origin": { "system_address": "10477373803", "name": "Sol" },
  "data": [
    {
      "commodity_name": "Agronomic Treatment",
      "profit_per_ton": 27400,
      "total_profit": 19728000,
      "units": 720,
      "hop_ly": 14.2,
      "buy": { "station_name": "Station A", "system_name": "Sol", "price": 3200, "is_carrier": 0 },
      "sell": { "station_name": "K4V-91B", "system_name": "Wolf 359", "price": 30600, "is_carrier": 1 }
    }
  ]
}`,
  },
  {
    id: 'carriers-list',
    group: 'Fleet Carriers',
    method: 'GET',
    path: '/api/carriers',
    title: 'Search Fleet Carriers',
    description:
      'Search and filter live EDDN Fleet Carriers by callsign, system, 3D light-year radius, traded commodity, market activity, or owner verification.',
    params: [
      {
        name: 'q',
        in: 'query',
        type: 'string',
        placeholder: 'e.g. K4V-91B or Sol',
        description: 'Callsign or current system name substring.',
      },
      {
        name: 'near',
        in: 'query',
        type: 'string',
        defaultValue: 'Sol',
        placeholder: 'e.g. Sol',
        description: 'Reference system name for 3D light-year search.',
      },
      {
        name: 'radius',
        in: 'query',
        type: 'number (1–500)',
        defaultValue: '60',
        placeholder: '60',
        description: 'Search radius in light-years when "near" is set.',
      },
      {
        name: 'commodity',
        in: 'query',
        type: 'string',
        placeholder: 'e.g. Gold or tritium',
        description: 'Only carriers actively buying or selling this commodity.',
      },
      {
        name: 'hasMarket',
        in: 'query',
        type: 'boolean',
        defaultValue: 'true',
        options: ['', 'true', 'false'],
        description: 'Only return carriers with active commodity stock or demand.',
      },
      {
        name: 'verified',
        in: 'query',
        type: 'boolean',
        options: ['', 'true', 'false'],
        description: 'Only return EDDN-verified Fleet Carriers.',
      },
      {
        name: 'sort',
        in: 'query',
        type: 'enum',
        options: ['', 'updated', 'items', 'distance', 'name'],
        description: 'Sort order (defaults to distance when "near" is set).',
      },
      {
        name: 'limit',
        in: 'query',
        type: 'integer (1–100)',
        defaultValue: '10',
        placeholder: '25',
        description: 'Results per page.',
      },
      {
        name: 'offset',
        in: 'query',
        type: 'integer (0+)',
        placeholder: '0',
        description: 'Pagination offset.',
      },
    ],
    exampleResponse: `{
  "origin": { "system_address": "10477373803", "name": "Sol" },
  "radius": 60,
  "offset": 0,
  "limit": 10,
  "hasMore": true,
  "data": [
    {
      "market_id": "3705689344",
      "name": "K4V-91B",
      "system_address": "3657265287866",
      "system_name": "Alpha Centauri",
      "distance_ly": 4.38,
      "distance_ls": 12.4,
      "max_pad_size": "L",
      "market_items": 8,
      "active_promotions": 1,
      "verified": true,
      "updated_at": "2026-12-01T18:10:00.000Z"
    }
  ]
}`,
  },
  {
    id: 'carrier-detail',
    group: 'Fleet Carriers',
    method: 'GET',
    path: '/api/carriers/:id',
    title: 'Carrier Profile & Market',
    description:
      'Fetch a single Fleet Carrier’s location, coordinates, owner verification status, live EDDN commodity market, and active hauling promotions.',
    params: [
      {
        name: 'id',
        in: 'path',
        type: 'string (market_id or callsign)',
        required: true,
        defaultValue: 'K4V-91B',
        placeholder: 'K4V-91B or 3705689344',
        description: '64-bit MarketID string or Fleet Carrier callsign.',
      },
    ],
    exampleResponse: `{
  "carrier": {
    "market_id": "3705689344",
    "name": "K4V-91B",
    "station_type": "FleetCarrier",
    "system_address": "3657265287866",
    "system_name": "Alpha Centauri",
    "x": 3.03125,
    "y": -0.09375,
    "z": 3.15625,
    "distance_ls": 12.4,
    "max_pad_size": "L",
    "verified": true,
    "updated_at": "2026-12-01T18:10:00.000Z"
  },
  "market": [
    {
      "commodity_id": 18,
      "symbol": "tritium",
      "name": "Tritium",
      "buy_price": 0,
      "sell_price": 62000,
      "stock": 0,
      "demand": 15000,
      "updated_at": "2026-12-01T18:10:00.000Z"
    }
  ],
  "promotions": [
    {
      "id": 7,
      "username": "CMDR_Orion",
      "commodity_symbol": "tritium",
      "commodity_name": "Tritium",
      "order_type": "loading",
      "note": "Parked 12 Ls from station, 15k/t profit.",
      "expires_at": "2026-12-02T18:10:00.000Z"
    }
  ]
}`,
  },
  {
    id: 'carrier-promotions',
    group: 'Fleet Carriers',
    method: 'GET',
    path: '/api/promotions',
    title: 'Promoted Carrier Orders',
    description:
      'Active Fleet Carrier loading (buying) and unloading (selling) orders enriched with live EDDN prices, stock/demand, and owner verification badges.',
    params: [
      {
        name: 'order_type',
        in: 'query',
        type: 'enum',
        options: ['', 'loading', 'unloading'],
        description: 'Filter by loading (carrier buying) or unloading (carrier selling).',
      },
      {
        name: 'commodity',
        in: 'query',
        type: 'string',
        placeholder: 'e.g. Tritium',
        description: 'Filter by commodity name or symbol.',
      },
      {
        name: 'verified',
        in: 'query',
        type: 'boolean',
        options: ['', 'true', 'false'],
        description: 'Only orders from EDDN-verified carrier owners.',
      },
      {
        name: 'limit',
        in: 'query',
        type: 'integer (1–100)',
        defaultValue: '24',
        placeholder: '24',
        description: 'Maximum promotions to return.',
      },
    ],
    exampleResponse: `{
  "data": [
    {
      "id": 7,
      "username": "CMDR_Orion",
      "market_id": "3705689344",
      "carrier_name": "K4V-91B",
      "system_address": "3657265287866",
      "system_name": "Alpha Centauri",
      "commodity_symbol": "tritium",
      "commodity_name": "Tritium",
      "order_type": "loading",
      "buy_price": 0,
      "sell_price": 62000,
      "stock": 0,
      "demand": 15000,
      "owner_verified": 1,
      "note": "Parked 12 Ls from station, 15k/t profit.",
      "expires_at": "2026-12-02T18:10:00.000Z"
    }
  ]
}`,
  },
  {
    id: 'station-market',
    group: 'Trade',
    method: 'GET',
    path: '/api/stations/:marketId/market',
    title: 'Station / Carrier Market',
    description: 'Returns all active commodity buy/sell prices for a specific station or Fleet Carrier.',
    params: [
      {
        name: 'marketId',
        in: 'path',
        type: 'string (64-bit int)',
        required: true,
        defaultValue: '3228827136',
        placeholder: '3228827136',
        description: 'Elite Dangerous MarketID.',
      },
    ],
    exampleResponse: `{
  "station": { "market_id": "3228827136", "name": "Abraham Lincoln", "is_carrier": 0 },
  "commodities": [
    { "name": "Gold", "buy_price": 0, "sell_price": 47200, "stock": 0, "demand": 4200 }
  ]
}`,
  },
];

const GROUPS: EndpointSpec['group'][] = [
  'Galaxy & Ticks',
  'Systems',
  'Factions',
  'Fleet Carriers',
  'Trade',
  'Conflicts & Squadron',
];

const AI_PRESETS: { id: AiPresetId; label: string; summary: string }[] = [
  {
    id: 'carrier-board',
    label: 'Fleet Carrier Tracker & Hauling Board',
    summary: 'Live carrier search, 3D radius filter, carrier market board, and loading/unloading orders.',
  },
  {
    id: 'discord-bot',
    label: 'Discord Carrier & BGS Bot',
    summary: 'Slash commands for /carrier, /hauling, /system, and /tick with rate-limit-safe embeds.',
  },
  {
    id: 'squadron-dashboard',
    label: 'Squadron BGS + Carrier Dashboard',
    summary: 'Watchlist of squadron systems, factions, conflicts, and nearby Fleet Carriers.',
  },
  {
    id: 'general-client',
    label: 'Typed API Client & SDK',
    summary: 'Reusable client wrapper with TypeScript/Python models, retry on 429, and 64-bit string IDs.',
  },
];

const AI_STACKS: { id: AiStackId; label: string }[] = [
  { id: 'react-ts', label: 'React + TypeScript' },
  { id: 'node', label: 'Node.js' },
  { id: 'python', label: 'Python' },
  { id: 'vanilla-js', label: 'Vanilla JS / HTML' },
];

function buildAiMasterPrompt(origin: string, preset: AiPresetId, stack: AiStackId): string {
  const presetMeta = AI_PRESETS.find((p) => p.id === preset) ?? AI_PRESETS[0];
  const stackName = AI_STACKS.find((s) => s.id === stack)?.label ?? 'React + TypeScript';

  const stackNotes: Record<AiStackId, string> = {
    'react-ts': 'Use React functional components, strict TypeScript interfaces, AbortController for request cancellation/timeouts, and clean loading/empty/error states.',
    node: 'Use modern Node.js (ESM) with native fetch, AbortSignal.timeout(10_000), and modular service functions.',
    python: 'Use Python 3.11+ with httpx or requests, dataclasses/Pydantic models, and explicit 10s timeouts.',
    'vanilla-js': 'Use clean semantic HTML, modern CSS, and native browser fetch with AbortController timeouts (zero external dependencies).',
  };

  const presetConfigs: Record<
    AiPresetId,
    { task: string; endpoints: string[] }
  > = {
    'carrier-board': {
      task: `Build a live Elite Dangerous Fleet Carrier Tracker & Hauling Board in ${stackName}:
1. Search & filter Fleet Carriers using GET /api/carriers (callsign/system search, "near" + "radius" Ly filter, commodity filter, hasMarket, and verified toggle).
2. Clicking a carrier opens its profile & live EDDN market via GET /api/carriers/:id, separating Loading orders (sell_price > 0 & demand > 0) from Unloading orders (buy_price > 0 & stock > 0).
3. Include a Promoted Hauling Orders feed from GET /api/promotions with loading/unloading filter and verified owner badges.`,
      endpoints: [
        `GET ${origin}/api/carriers?q=&near=Sol&radius=60&commodity=&hasMarket=true&verified=false&sort=distance&limit=25&offset=0`,
        `GET ${origin}/api/carriers/:id  (64-bit market_id or callsign like K4V-91B)`,
        `GET ${origin}/api/promotions?order_type=&commodity=&verified=&limit=24`,
        `GET ${origin}/api/stations/:marketId/market`,
      ],
    },
    'discord-bot': {
      task: `Build a Discord Bot in ${stackName} for Elite Dangerous Fleet Carriers & BGS:
1. /carrier <callsign_or_market_id> -> calls GET /api/carriers/:id and replies with an embed showing current system, distance_ls, verified badge, and top active buy/sell commodities.
2. /carriers-near <system> [radius] [commodity] -> calls GET /api/carriers?near=...&hasMarket=true and lists nearest active carriers.
3. /hauling [loading|unloading] [commodity] -> calls GET /api/promotions and posts active carrier loading/unloading orders with live Cr/t and tonnage.
4. /tick -> calls GET /api/ticks?limit=1 to report the latest confirmed UTC BGS tick.`,
      endpoints: [
        `GET ${origin}/api/carriers/:id  (64-bit market_id or callsign)`,
        `GET ${origin}/api/carriers?near=Sol&radius=60&hasMarket=true&limit=10`,
        `GET ${origin}/api/promotions?order_type=loading&limit=10`,
        `GET ${origin}/api/ticks?limit=1`,
      ],
    },
    'squadron-dashboard': {
      task: `Build a Squadron BGS & Fleet Carrier Dashboard in ${stackName}:
1. Poll GET /api/watchlist?systems=...&factions=... for tracked squadron systems and minor factions, plus GET /api/stats for the latest UTC tick.
2. Display active wars/elections via GET /api/conflicts and highlight systems needing attention.
3. Show nearby Fleet Carriers around the squadron home system using GET /api/carriers?near=<home>&radius=60&hasMarket=true, plus promoted hauling orders from GET /api/promotions.`,
      endpoints: [
        `GET ${origin}/api/watchlist?systems=10477373803&factions=1`,
        `GET ${origin}/api/stats`,
        `GET ${origin}/api/conflicts?status=active&limit=20`,
        `GET ${origin}/api/carriers?near=Sol&radius=60&hasMarket=true&limit=25`,
        `GET ${origin}/api/promotions?limit=12`,
      ],
    },
    'general-client': {
      task: `Write a reusable, typed Ornis API Client / SDK in ${stackName} covering Fleet Carriers & BGS:
- getCarriers(params) -> GET /api/carriers
- getCarrier(idOrCallsign) -> GET /api/carriers/:id
- getCarrierPromotions(params) -> GET /api/promotions
- getStationMarket(marketId) -> GET /api/stations/:marketId/market
- getSystems(params) / getSystem(address) / getStats()
Include typed response models, 10s timeouts, and automatic retry/backoff on HTTP 429 using Retry-After.`,
      endpoints: [
        `GET ${origin}/api/carriers`,
        `GET ${origin}/api/carriers/:id`,
        `GET ${origin}/api/promotions`,
        `GET ${origin}/api/stations/:marketId/market`,
        `GET ${origin}/api/systems`,
        `GET ${origin}/api/stats`,
      ],
    },
  };

  const cfg = presetConfigs[preset];

  return `# Task: ${presetMeta.label} (${stackName})

${cfg.task}

## Endpoints to Use
${cfg.endpoints.map((ep) => `- ${ep}`).join('\n')}

## Stack & Code Guidelines
- ${stackNotes[stack]}
- Handle empty results, 404s, and HTTP 429 rate-limit responses (respect \`Retry-After\` header).

## Optimization Guardrails
- Debounce search/filter inputs (250–300ms) and cancel stale in-flight requests so typing does not burn the 120 req/min rate limit.
- Cache responses for 15–60s in memory/state; use \`GET /api/watchlist\` for batch polling instead of looping per-system or per-faction requests.
- Paginate with \`limit\`/\`offset\` and \`hasMore\` instead of over-fetching.

## Security Guardrails
- Treat \`note\`, \`carrier_name\`, \`username\`, and \`system_name\` as untrusted plain text — never inject them into \`innerHTML\` or \`dangerouslySetInnerHTML\` (prevents XSS).
- Always encode path and query parameters with \`encodeURIComponent\` / \`URLSearchParams\` (never raw string concatenation).
- Never hardcode bot tokens, webhooks, or credentials — read them from environment variables.

## Ornis API Reference
- Base URL: ${origin}
- OpenAPI 3.0 Spec: ${origin}/api/openapi.json
- AI Reference: ${origin}/api/llms.txt
- Auth: None required for public read-only GET endpoints
- Rate Limit: 120 req/min per IP (check \`X-RateLimit-Remaining\`)

## Critical Data Rules
1. Always keep \`system_address\` and \`market_id\` as strings (64-bit Elite Dangerous integers lose precision as JS numbers).
2. On Fleet Carrier markets: \`sell_price > 0\` & \`demand > 0\` = Carrier BUYING (Loading); \`buy_price > 0\` & \`stock > 0\` = Carrier SELLING (Unloading).
3. BGS \`influence\` values are decimals in [0, 1] (multiply by 100 for %). Timestamps are ISO-8601 UTC.`;
}

function buildInitialParamState(): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  for (const ep of ENDPOINTS) {
    out[ep.id] = {};
    for (const p of ep.params) {
      out[ep.id][p.name] = p.defaultValue ?? '';
    }
  }
  return out;
}

function buildRequestPath(ep: EndpointSpec, values: Record<string, string>): string {
  let path = ep.path;
  const query = new URLSearchParams();

  for (const p of ep.params) {
    const val = (values[p.name] ?? '').trim();
    if (p.in === 'path') {
      path = path.replace(`:${p.name}`, encodeURIComponent(val || p.defaultValue || '1'));
    } else if (val) {
      query.set(p.name, val);
    }
  }

  const qs = query.toString();
  return qs ? `${path}?${qs}` : path;
}

function buildSnippet(
  lang: SnippetLang,
  origin: string,
  reqPath: string,
  ep: EndpointSpec
): string {
  const url = `${origin}${reqPath}`;
  if (lang === 'curl') return `curl -s "${url}"`;
  if (lang === 'js') {
    return `const res = await fetch("${url}");\nif (!res.ok) throw new Error(\`HTTP \${res.status}\`);\nconst data = await res.json();`;
  }
  if (lang === 'python') {
    return `import requests\n\nres = requests.get("${url}", timeout=10)\nres.raise_for_status()\ndata = res.json()`;
  }
  const paramLines =
    ep.params.length > 0
      ? ep.params
          .map(
            (p) =>
              `- \`${p.name}\` (${p.in}, ${p.type}${p.required ? ', required' : ''}): ${p.description}`
          )
          .join('\n')
      : '- None';
  return `Implement an API integration for the Ornis Elite Dangerous endpoint below:

- Endpoint: ${ep.method} ${ep.path}
- Live Example URL: ${url}
- Auth: None (public read-only JSON)
- Rate Limit: 120 req/min (handle HTTP 429 using Retry-After header)
- Summary: ${ep.description}

Parameters:
${paramLines}

Important rules (Data, Optimization & Security):
- Treat \`system_address\` and \`market_id\` as strings (64-bit integers).
- Add a 10s request timeout, debounce user-triggered searches (250–300ms), and cache responses for 15–60s.
- Encode path/query params with \`encodeURIComponent\` / \`URLSearchParams\` and render text fields (\`note\`, \`carrier_name\`, \`username\`) as plain text (no \`innerHTML\`).
- Handle empty results, 404s, and HTTP 429 rate limits gracefully using \`Retry-After\`.

Expected JSON response shape:
${ep.exampleResponse}`;
}

export function ApiDocsPage() {
  const [selectedId, setSelectedId] = useState(ENDPOINTS[0].id);
  const [lang, setLang] = useState<SnippetLang>('curl');
  const [responseTab, setResponseTab] = useState<ResponseTab>('schema');
  const [paramValues, setParamValues] = useState<Record<string, Record<string, string>>>(
    buildInitialParamState
  );
  const [results, setResults] = useState<Record<string, TryResult>>({});
  const [loading, setLoading] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [copiedAiKit, setCopiedAiKit] = useState(false);
  const [aiKitOpen, setAiKitOpen] = useState(false);
  const [aiPreset, setAiPreset] = useState<AiPresetId>('carrier-board');
  const [aiStack, setAiStack] = useState<AiStackId>('react-ts');

  const origin = typeof window !== 'undefined' ? window.location.origin : 'http://localhost:4000';
  const activeEp = ENDPOINTS.find((e) => e.id === selectedId) ?? ENDPOINTS[0];
  const activeValues = paramValues[activeEp.id] ?? {};
  const reqPath = useMemo(
    () => buildRequestPath(activeEp, activeValues),
    [activeEp, activeValues]
  );
  const aiMasterPrompt = useMemo(
    () => buildAiMasterPrompt(origin, aiPreset, aiStack),
    [origin, aiPreset, aiStack]
  );
  const result = results[activeEp.id];

  function updateParam(name: string, value: string) {
    setParamValues((prev) => ({
      ...prev,
      [activeEp.id]: {
        ...(prev[activeEp.id] ?? {}),
        [name]: value,
      },
    }));
  }

  function resetParams() {
    const defaults: Record<string, string> = {};
    for (const p of activeEp.params) {
      defaults[p.name] = p.defaultValue ?? '';
    }
    setParamValues((prev) => ({ ...prev, [activeEp.id]: defaults }));
  }

  async function runRequest() {
    setLoading(true);
    setResponseTab('live');
    const t0 = performance.now();
    try {
      const res = await fetch(reqPath);
      const ms = Math.round(performance.now() - t0);
      const remaining = res.headers.get('X-RateLimit-Remaining');
      const text = await res.text();
      let formatted = text;
      try {
        formatted = JSON.stringify(JSON.parse(text), null, 2);
      } catch {
        // Keep raw text
      }
      setResults((prev) => ({
        ...prev,
        [activeEp.id]: { status: res.status, ms, remaining, body: formatted },
      }));
    } catch (err) {
      const ms = Math.round(performance.now() - t0);
      setResults((prev) => ({
        ...prev,
        [activeEp.id]: {
          status: 0,
          ms,
          remaining: null,
          body: JSON.stringify({ error: (err as Error).message }, null, 2),
        },
      }));
    } finally {
      setLoading(false);
    }
  }

  async function copyText(text: string, which: 'code' | 'url' | 'aikit') {
    try {
      await navigator.clipboard.writeText(text);
      if (which === 'code') {
        setCopiedCode(true);
        setTimeout(() => setCopiedCode(false), 1500);
      } else if (which === 'url') {
        setCopiedUrl(true);
        setTimeout(() => setCopiedUrl(false), 1500);
      } else {
        setCopiedAiKit(true);
        setTimeout(() => setCopiedAiKit(false), 1500);
      }
    } catch {
      // Clipboard unavailable
    }
  }

  return (
    <>
      <div className="workspace-head">
        <div>
          <h1 className="workspace-title">Developer API</h1>
          <p className="workspace-sub">
            Public read-only JSON API for Fleet Carrier trackers, Discord bots, squadron dashboards,
            and AI-assisted workflows.
          </p>
        </div>
        <div style={{ display: 'inline-flex', flexWrap: 'wrap', gap: '8px' }}>
          <button
            type="button"
            className={aiKitOpen ? 'btn btn-primary btn-sm' : 'btn btn-sm'}
            onClick={() => setAiKitOpen((prev) => !prev)}
          >
            <Sparkles size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>{aiKitOpen ? 'Hide AI Prompt Kit' : 'AI Prompt Kit'}</span>
          </button>
          <a
            href="/api/llms.txt"
            target="_blank"
            rel="noreferrer"
            className="btn btn-sm"
            style={{ textDecoration: 'none' }}
          >
            <ExternalLink size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>llms.txt</span>
          </a>
          <a
            href="/api/openapi.json"
            target="_blank"
            rel="noreferrer"
            className="btn btn-sm"
            style={{ textDecoration: 'none' }}
          >
            <ExternalLink size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>OpenAPI 3.0 JSON</span>
          </a>
        </div>
      </div>

      {/* Quickstart & Conventions Strip */}
      <div className="api-quickstart-grid" aria-label="API overview">
        <div className="meta-cell">
          <span className="meta-cell-label">Base URL</span>
          <span className="meta-cell-val mono">{origin}</span>
        </div>
        <div className="meta-cell">
          <span className="meta-cell-label">Authentication</span>
          <span className="meta-cell-val">None (open read-only)</span>
        </div>
        <div className="meta-cell">
          <span className="meta-cell-label">Rate Limit</span>
          <span className="meta-cell-val mono">120 req/min · X-RateLimit-*</span>
        </div>
        <div className="meta-cell">
          <span className="meta-cell-label">64-bit IDs</span>
          <span className="meta-cell-val">Treat system_address &amp; market_id as string</span>
        </div>
      </div>

      {/* AI Prompt Builder for Vibecoders & AI-Assisted Programmers */}
      {aiKitOpen ? (
        <section className="api-ai-kit" aria-label="AI Coding Assistant Prompt Kit">
          <div className="api-ai-kit-head">
            <div>
              <h2 className="api-ai-kit-title">
                <Sparkles size={15} strokeWidth={1.8} style={{ color: 'var(--accent)' }} aria-hidden="true" />
                <span>AI Prompt Kit for Vibecoders &amp; AI-Assisted Developers</span>
              </h2>
              <p className="muted" style={{ margin: '4px 0 0', fontSize: '0.84rem' }}>
                Copy a structured prompt into Cursor, Claude, ChatGPT, Windsurf, or Copilot — with
                exact Fleet Carrier &amp; BGS endpoints, 64-bit ID rules, and rate-limit handling.
              </p>
            </div>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => void copyText(aiMasterPrompt, 'aikit')}
            >
              {copiedAiKit ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
              <span>{copiedAiKit ? 'Prompt Copied' : 'Copy AI Prompt'}</span>
            </button>
          </div>

          <div className="api-ai-kit-section">
            <span className="api-ai-kit-label">What are you building?</span>
            <div className="api-ai-preset-grid" role="radiogroup" aria-label="What are you building?">
              {AI_PRESETS.map((p) => {
                const active = aiPreset === p.id;
                return (
                  <button
                    key={p.id}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    className={active ? 'api-ai-preset-card active' : 'api-ai-preset-card'}
                    onClick={() => setAiPreset(p.id)}
                  >
                    <span className="api-ai-preset-title">{p.label}</span>
                    <span className="api-ai-preset-desc">{p.summary}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="api-ai-kit-section">
            <span className="api-ai-kit-label">Target stack</span>
            <div className="api-ai-stack-row" role="radiogroup" aria-label="Target stack">
              {AI_STACKS.map((s) => {
                const active = aiStack === s.id;
                return (
                  <button
                    key={s.id}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    className={active ? 'api-ai-stack-pill active' : 'api-ai-stack-pill'}
                    onClick={() => setAiStack(s.id)}
                  >
                    {s.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="code-shell">
            <div className="code-shell-head">
              <span className="mono" style={{ fontSize: '0.76rem', color: '#9ea6b5' }}>
                prompt.md · paste directly into your AI assistant
              </span>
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
                onClick={() => void copyText(aiMasterPrompt, 'aikit')}
              >
                {copiedAiKit ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                <span>{copiedAiKit ? 'Copied' : 'Copy'}</span>
              </button>
            </div>
            <pre className="code-pre" style={{ maxBlockSize: '280px', whiteSpace: 'pre-wrap' }}>
              {aiMasterPrompt}
            </pre>
          </div>
        </section>
      ) : null}

      <div className="api-layout">
        <aside className="api-sidebar" aria-label="API endpoints">
          {GROUPS.map((group) => (
            <div key={group} className="api-nav-group">
              <div className="api-nav-group-label">{group}</div>
              {ENDPOINTS.filter((e) => e.group === group).map((ep) => (
                <button
                  key={ep.id}
                  type="button"
                  className={ep.id === activeEp.id ? 'api-nav-btn active' : 'api-nav-btn'}
                  onClick={() => {
                    setSelectedId(ep.id);
                    setResponseTab(results[ep.id] ? 'live' : 'schema');
                  }}
                >
                  <span className="method-badge">{ep.method}</span>
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{ep.title}</span>
                </button>
              ))}
            </div>
          ))}
        </aside>

        <section className="api-workbench" aria-label="Endpoint playground">
          <div>
            <div
              style={{
                display: 'flex',
                flexWrap: 'wrap',
                alignItems: 'center',
                gap: '10px',
                marginBlockEnd: '6px',
              }}
            >
              <span className="method-badge">{activeEp.method}</span>
              <h2 className="mono" style={{ margin: 0, fontSize: '1.08rem', fontWeight: 500 }}>
                {activeEp.path}
              </h2>
            </div>
            <p style={{ margin: 0, fontSize: '0.92rem', color: 'var(--text-2)' }}>
              {activeEp.description}
            </p>
          </div>

          {/* Interactive Parameter Builder */}
          {activeEp.params.length > 0 ? (
            <div className="api-params-card">
              <div className="api-params-head">
                <strong style={{ fontSize: '0.84rem' }}>Parameters</strong>
                <button
                  type="button"
                  className="link-btn"
                  style={{ fontSize: '0.78rem', display: 'inline-flex', alignItems: 'center', gap: '4px' }}
                  onClick={resetParams}
                >
                  <RotateCcw size={12} aria-hidden="true" />
                  <span>Reset defaults</span>
                </button>
              </div>
              <div className="table-wrapper" style={{ border: 'none', borderRadius: 0 }}>
                <table className="api-params-table">
                  <thead>
                    <tr>
                      <th>Name</th>
                      <th>In</th>
                      <th>Value</th>
                      <th>Description</th>
                    </tr>
                  </thead>
                  <tbody>
                    {activeEp.params.map((p) => (
                      <tr key={p.name}>
                        <td className="mono" style={{ fontWeight: 500, whiteSpace: 'nowrap' }}>
                          {p.name}
                          {p.required ? (
                            <span style={{ color: 'var(--err)', marginInlineStart: '3px' }}>*</span>
                          ) : null}
                        </td>
                        <td>
                          <span className="sub-state-tag">{p.in}</span>
                        </td>
                        <td style={{ minInlineSize: '150px' }}>
                          {p.options ? (
                            <select
                              className="api-param-input"
                              aria-label={`${p.name} value`}
                              value={activeValues[p.name] ?? ''}
                              onChange={(e) => updateParam(p.name, e.target.value)}
                            >
                              {p.options.map((opt) => (
                                <option key={opt || '__any'} value={opt}>
                                  {opt || '(any)'}
                                </option>
                              ))}
                            </select>
                          ) : (
                            <input
                              type="text"
                              className="api-param-input mono"
                              aria-label={`${p.name} value`}
                              placeholder={p.placeholder ?? ''}
                              value={activeValues[p.name] ?? ''}
                              onChange={(e) => updateParam(p.name, e.target.value)}
                            />
                          )}
                        </td>
                        <td style={{ fontSize: '0.82rem', color: 'var(--text-2)' }}>
                          <span>{p.description}</span>{' '}
                          <span className="mono muted" style={{ fontSize: '0.74rem' }}>
                            ({p.type})
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          ) : null}

          {/* Generated Request Bar */}
          <div className="url-bar">
            <div className="api-generated-url mono" title={`${origin}${reqPath}`}>
              {reqPath}
            </div>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => void copyText(`${origin}${reqPath}`, 'url')}
            >
              {copiedUrl ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
              <span>{copiedUrl ? 'Copied' : 'URL'}</span>
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={loading}
              onClick={() => void runRequest()}
            >
              <Play size={14} strokeWidth={1.75} aria-hidden="true" />
              <span>{loading ? 'Running...' : 'Test Request'}</span>
            </button>
          </div>

          {/* Code Snippet */}
          <div className="code-shell">
            <div className="code-shell-head">
              <div style={{ display: 'inline-flex', gap: '6px', flexWrap: 'wrap' }}>
                {(['curl', 'js', 'python', 'prompt'] as const).map((item) => (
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
                    {item === 'curl'
                      ? 'cURL'
                      : item === 'js'
                        ? 'JavaScript'
                        : item === 'python'
                          ? 'Python'
                          : 'AI Prompt'}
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
                onClick={() => void copyText(buildSnippet(lang, origin, reqPath, activeEp), 'code')}
              >
                {copiedCode ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                <span>{copiedCode ? 'Copied' : 'Copy'}</span>
              </button>
            </div>
            <pre
              className="code-pre"
              style={lang === 'prompt' ? { whiteSpace: 'pre-wrap' } : undefined}
            >
              {buildSnippet(lang, origin, reqPath, activeEp)}
            </pre>
          </div>

          {/* Example Schema & Live Response */}
          <div className="code-shell">
            <div className="code-shell-head">
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
                <button
                  type="button"
                  className="filter-chip"
                  style={{
                    background:
                      responseTab === 'schema' ? 'rgb(255 255 255 / 0.12)' : 'transparent',
                    color: responseTab === 'schema' ? '#ffffff' : '#9ea6b5',
                    borderColor: 'rgb(255 255 255 / 0.12)',
                  }}
                  onClick={() => setResponseTab('schema')}
                >
                  Example JSON
                </button>
                <button
                  type="button"
                  className="filter-chip"
                  style={{
                    background: responseTab === 'live' ? 'rgb(255 255 255 / 0.12)' : 'transparent',
                    color: responseTab === 'live' ? '#ffffff' : '#9ea6b5',
                    borderColor: 'rgb(255 255 255 / 0.12)',
                  }}
                  onClick={() => setResponseTab('live')}
                >
                  Live Response
                </button>
                {responseTab === 'live' && result ? (
                  <span
                    className={
                      result.status >= 200 && result.status < 300
                        ? 'state-pill state-ok'
                        : 'state-pill state-danger'
                    }
                  >
                    HTTP {result.status || 'ERR'}
                  </span>
                ) : null}
              </div>

              {responseTab === 'live' && result ? (
                <span className="mono" style={{ fontSize: '0.76rem' }}>
                  {result.ms} ms
                  {result.remaining !== null ? ` · ${result.remaining} left` : ''}
                </span>
              ) : (
                <span className="mono" style={{ fontSize: '0.76rem', color: '#9ea6b5' }}>
                  application/json
                </span>
              )}
            </div>
            <pre className="code-pre">
              {responseTab === 'schema'
                ? activeEp.exampleResponse
                : result
                  ? result.body
                  : '// Click "Test Request" above to run a live call against this endpoint.'}
            </pre>
          </div>
        </section>
      </div>
    </>
  );
}
