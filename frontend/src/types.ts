export interface BgsStats {
  systems: number;
  factions: number;
  activeConflicts: number;
  latestTick: string | null;
  recentSystems15m?: number;
  recentMarkets15m?: number;
  latestSystemUpdate?: string | null;
}

export interface SystemSummary {
  system_address: string;
  name: string;
  x?: number;
  y?: number;
  z?: number;
  population: number;
  allegiance: string | null;
  government: string | null;
  security: string | null;
  economy: string | null;
  power?: string | null;
  power_state?: string | null;
  controlling_faction: string | null;
  distance_ly?: number;
  updated_at: string;
}

export interface NearbySystem {
  system_address: string;
  name: string;
  population: number;
  allegiance: string | null;
  controlling_faction: string | null;
  faction_count: number;
  controller_present: number;
  distance_ly: number;
  updated_at: string;
}

export interface FactionStateTag {
  State: string;
  Trend?: number;
}

export interface FactionPresence {
  faction_id: number;
  name: string;
  allegiance: string | null;
  government: string | null;
  influence: number;
  influence_delta?: number | null;
  state: string;
  happiness: string | null;
  active_states?: FactionStateTag[] | string | null;
  pending_states?: FactionStateTag[] | string | null;
  recovering_states?: FactionStateTag[] | string | null;
  is_native?: number;
  updated_at: string;
}

export interface Conflict {
  system_address?: string;
  system_name?: string;
  war_type: string;
  status: string;
  faction1_name: string;
  faction1_stake: string;
  faction1_won_days: number;
  faction2_name: string;
  faction2_stake: string;
  faction2_won_days: number;
  updated_at?: string;
}

export interface StationInfo {
  market_id: string;
  name: string;
  station_type: string | null;
  is_carrier?: number;
  market_items?: number;
  controlling_faction: string | null;
  economy: string | null;
  max_pad_size: string | null;
  distance_ls: number | null;
  updated_at: string;
}

export interface CommodityInfo {
  id: number;
  symbol: string;
  name: string;
}

export interface StationMarketItem {
  commodity_id: number;
  symbol: string;
  name: string;
  buy_price: number;
  sell_price: number;
  stock: number;
  demand: number;
  updated_at: string;
}

export interface MarketBestEntry {
  market_id: string;
  station_name: string;
  station_type: string | null;
  is_carrier: number;
  max_pad_size: string | null;
  distance_ls: number | null;
  system_address: string;
  system_name: string;
  controlling_faction: string | null;
  buy_price: number;
  sell_price: number;
  stock: number;
  demand: number;
  distance_ly?: number;
  updated_at: string;
}

export interface TradeRouteLeg {
  market_id: string;
  station_name: string;
  station_type: string | null;
  is_carrier: number;
  max_pad_size: string | null;
  distance_ls: number | null;
  system_address: string;
  system_name: string;
  controlling_faction: string | null;
  price: number;
  stock?: number;
  demand?: number;
  updated_at: string;
}

export interface TradeRoute {
  commodity_id: number;
  commodity_symbol: string;
  commodity_name: string;
  profit_per_ton: number;
  total_profit: number;
  units: number;
  hop_ly: number;
  buy: TradeRouteLeg;
  sell: TradeRouteLeg;
}

export interface TradeLoop {
  hop_ly: number;
  total_profit_per_ton: number;
  total_profit: number;
  leg1: TradeRoute;
  leg2: TradeRoute;
}

export interface HistoryPoint {
  faction_id?: number;
  system_address?: string;
  name?: string;
  system_name?: string;
  influence: number;
  state: string;
  recorded_at: string;
}

export interface SystemDetail {
  system: SystemSummary;
  factions: FactionPresence[];
  conflicts: Conflict[];
  stations?: StationInfo[];
  history: HistoryPoint[];
  ticks?: string[];
}

export interface FactionSummary {
  id: number;
  name: string;
  allegiance: string | null;
  government: string | null;
  system_count: number;
  updated_at: string;
}

export interface FactionSystemPresence {
  system_address: string;
  system_name: string;
  population: number;
  allegiance?: string | null;
  influence: number;
  influence_delta?: number | null;
  state: string;
  happiness: string | null;
  active_states?: FactionStateTag[] | string | null;
  pending_states?: FactionStateTag[] | string | null;
  recovering_states?: FactionStateTag[] | string | null;
  is_controlling: number;
  is_native?: number;
  updated_at: string;
}

export interface FactionSummaryMetrics {
  total_systems: number;
  controlled_systems: number;
  controlled_population: number;
  avg_influence: number;
  active_conflicts: number;
  state_counts: Record<string, number>;
}

export interface FactionDetail {
  faction: {
    id: number;
    name: string;
    allegiance: string | null;
    government: string | null;
    is_player_faction: number | null;
    home_system_address: string | null;
    home_system_name: string | null;
    updated_at: string;
  };
  summary: FactionSummaryMetrics;
  systems: FactionSystemPresence[];
  conflicts: Conflict[];
}

export interface TickRecord {
  id: number;
  tick_time: string;
  detected_at: string;
}

export interface WatchlistSystemTelemetry {
  system_address: string;
  name: string;
  allegiance: string | null;
  population: number;
  controlling_faction: string | null;
  controlling_influence: number | null;
  controlling_state: string | null;
  conflict_count: number;
  faction_count: number;
  updated_at: string;
}

export interface WatchlistFactionTelemetry {
  id: number;
  name: string;
  allegiance: string | null;
  government: string | null;
  system_count: number;
  controlled_systems: number;
  avg_influence: number;
  conflict_count: number;
  updated_at: string;
}

export interface WatchlistTelemetry {
  latestTick: string | null;
  systems: WatchlistSystemTelemetry[];
  factions: WatchlistFactionTelemetry[];
}

export interface AuthUser {
  id: number;
  username: string;
  asterlyth_status: string;
  created_at?: string;
}

export interface CarrierClaim {
  market_id: string;
  callsign: string;
  status: 'pending' | 'verified';
  verified_via?: 'edmc' | 'legacy';
  challenge_commodity: string;
  challenge_price: number;
  verified_at?: string | null;
  system_name?: string | null;
}

export interface CarrierSearchItem {
  market_id: string;
  name: string;
  system_address: string;
  system_name: string;
  claim_status: 'pending' | 'verified' | null;
  claimed_by_user_id: number | null;
  market_items: number;
  updated_at: string;
}

export interface CarrierPromotion {
  id: number;
  user_id: number;
  username: string;
  market_id: string;
  carrier_name: string;
  max_pad_size: string | null;
  distance_ls: number | null;
  system_address: string;
  system_name: string;
  commodity_id: number;
  commodity_symbol: string;
  commodity_name: string;
  order_type: 'loading' | 'unloading';
  note: string;
  buy_price: number;
  sell_price: number;
  stock: number;
  demand: number;
  market_updated_at: string | null;
  owner_verified: number;
  expires_at: string;
  created_at: string;
}

export type DockingAccess = 'all' | 'squadronfriends' | 'squadron' | 'friends' | 'none';

export interface DiscordAlerts {
  departure: boolean;
  cancelled: boolean;
  arrival: boolean;
  promotions: boolean;
}

export interface CarrierSettings {
  display_name: string;
  docking_access: DockingAccess;
  notorious_allowed: boolean;
  tariff_pct: number;
  services: string[];
  squadron_tag: string;
  jump_destination: string;
  jump_eta: string;
  public_note: string;
  is_public: boolean;
  discord_webhook_url?: string;
  discord_notify_jumps?: boolean;
  discord_alerts?: DiscordAlerts;
  carrier_image_url?: string;
  updated_at?: string | null;
}

export interface EdmcTokenStatus {
  has_token: boolean;
  token_preview: string | null;
  last_used_at: string | null;
  created_at?: string | null;
}

export interface CarrierTelemetry {
  fuel_level: number | null;
  jump_range_curr: number | null;
  cargo_used: number | null;
  cargo_capacity: number | null;
}

export interface CarrierPublicDetail {
  carrier: {
    market_id: string;
    name: string;
    station_type: string;
    system_address: string;
    system_name: string;
    x: number;
    y: number;
    z: number;
    distance_ls: number | null;
    max_pad_size: string;
    services: string[];
    telemetry: CarrierTelemetry | null;
    verified: boolean;
    updated_at: string;
  };
  settings: CarrierSettings | null;
  market: StationMarketItem[];
  promotions: CarrierPromotion[];
  jump_history?: {
    system_address: string;
    system_name: string;
    jumped_at: string;
  }[];
}

export interface DashboardCarrier {
  market_id: string;
  callsign: string;
  status: 'pending' | 'verified';
  verified_via?: 'edmc' | 'legacy';
  challenge_commodity: string;
  challenge_price: number;
  verified_at: string | null;
  system_address: string | null;
  system_name: string | null;
  distance_ls: number | null;
  max_pad_size: string;
  market_items: number;
  active_promotions: number;
  eddn_updated_at: string | null;
  eddn_services: string[];
  telemetry?: CarrierTelemetry | null;
  settings: CarrierSettings;
}

export type SquadronPermission =
  | 'manage_webhook'
  | 'manage_bio'
  | 'manage_avatar'
  | 'kick_members'
  | 'rotate_invite'
  | 'manage_ranks'
  | 'manage_ops';

export interface SquadronRank {
  id: number;
  name: string;
  priority: number;
  permissions: SquadronPermission[];
}

export interface SquadronMember {
  user_id: number;
  username: string;
  rank_id: number | null;
  rank_name: string | null;
  is_leader: boolean;
  joined_at: string;
}

export type SquadronOpObjective =
  | 'influence'
  | 'conflict'
  | 'expansion'
  | 'retreat'
  | 'trade'
  | 'defense';

export type SquadronOpPriority = 'critical' | 'high' | 'normal' | 'low';
export type SquadronOpStatus = 'active' | 'completed' | 'archived';

export interface SquadronBgsOp {
  id: number;
  title: string;
  system_name: string;
  faction_name: string;
  objective_type: SquadronOpObjective;
  priority: SquadronOpPriority;
  notes: string;
  status: SquadronOpStatus;
  created_by_user_id: number | null;
  created_by_username: string | null;
  created_at: string;
  updated_at: string;
}

export interface SquadronInfo {
  id: number;
  name: string;
  tag: string;
  bio: string;
  avatar_url: string;
  has_webhook: boolean;
  discord_tick_digest: boolean;
  discord_webhook_url?: string;
  invite_token: string;
  leader_user_id: number;
  created_at: string;
  updated_at: string;
}

export interface SquadronBgsAlert {
  kind: 'conflict' | 'expansion' | 'retreat' | 'anomaly';
  severity: 'critical' | 'high';
  summary: string;
}

export interface ExpansionTarget {
  system_address: string;
  name: string;
  population: number;
  security: string | null;
  controlling_faction: string | null;
  faction_count: number;
  distance_ly: number;
  from_system: string;
}

export interface StationServiceResult {
  market_id: string;
  name: string;
  station_type: string | null;
  is_carrier: number;
  max_pad_size: string | null;
  distance_ls: number | null;
  economy: string | null;
  updated_at: string;
  system_address: string;
  system_name: string;
  security: string | null;
  controlling_faction: string | null;
  distance_ly: number;
}

export interface MassacreHub {
  system_address: string;
  name: string;
  controlling_faction: string | null;
  security: string | null;
  population: number;
  faction_count: number;
  busy_faction_count?: number;
  active_faction_count?: number;
  distance_ly: number;
  anarchy_targets_10ly?: number;
  target_system: {
    system_address: string;
    name: string;
    distance_ly: number;
    pirate_faction?: string;
    is_native_pirate?: boolean;
  };
}

export interface SquadronPinnedSystem {
  id: number;
  system_address: string;
  system_name: string;
  watched_faction: string;
  alert_conflicts: boolean;
  alert_expansion: boolean;
  alert_retreat: boolean;
  last_alerted_at: string | null;
  system_updated_at: string | null;
  alerts: SquadronBgsAlert[];
}

export interface SquadronPinnedFaction {
  id: number;
  faction_id: number;
  faction_name: string;
  system_count: number;
  alert_conflicts: boolean;
  alert_expansion: boolean;
  alert_retreat: boolean;
  last_alerted_at: string | null;
  faction_updated_at: string | null;
  alerts: SquadronBgsAlert[];
}

export interface SquadronMeResponse {
  squadron: SquadronInfo | null;
  ranks?: SquadronRank[];
  members?: SquadronMember[];
  ops?: SquadronBgsOp[];
  pinnedSystems?: SquadronPinnedSystem[];
  pinnedFactions?: SquadronPinnedFaction[];
  myPermissions?: SquadronPermission[];
  isLeader?: boolean;
}
