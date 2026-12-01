export interface BgsStats {
  systems: number;
  factions: number;
  activeConflicts: number;
  latestTick: string | null;
}

export interface SystemSummary {
  system_address: number;
  name: string;
  x?: number;
  y?: number;
  z?: number;
  population: number;
  allegiance: string | null;
  government: string | null;
  security: string | null;
  economy: string | null;
  controlling_faction: string | null;
  distance_ly?: number;
  updated_at: string;
}

export interface NearbySystem {
  system_address: number;
  name: string;
  population: number;
  allegiance: string | null;
  controlling_faction: string | null;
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
  state: string;
  happiness: string | null;
  active_states?: FactionStateTag[] | string | null;
  pending_states?: FactionStateTag[] | string | null;
  recovering_states?: FactionStateTag[] | string | null;
  updated_at: string;
}

export interface Conflict {
  system_address?: number;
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

export interface HistoryPoint {
  faction_id: number;
  name: string;
  influence: number;
  state: string;
  recorded_at: string;
}

export interface SystemDetail {
  system: SystemSummary;
  factions: FactionPresence[];
  conflicts: Conflict[];
  history: HistoryPoint[];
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
  system_address: number;
  system_name: string;
  population: number;
  allegiance?: string | null;
  influence: number;
  state: string;
  happiness: string | null;
  active_states?: FactionStateTag[] | string | null;
  pending_states?: FactionStateTag[] | string | null;
  recovering_states?: FactionStateTag[] | string | null;
  is_controlling: number;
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
    home_system_address: number | null;
    home_system_name: string | null;
    updated_at: string;
  };
  summary: FactionSummaryMetrics;
  systems: FactionSystemPresence[];
  conflicts: Conflict[];
}
