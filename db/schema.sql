-- Ornis Elite Dangerous BGS - MariaDB Schema
-- Normalized for low storage overhead across the entire populated galaxy.

CREATE TABLE IF NOT EXISTS factions (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  name VARCHAR(128) NOT NULL,
  allegiance VARCHAR(32) DEFAULT NULL,
  government VARCHAR(32) DEFAULT NULL,
  is_player_faction TINYINT(1) DEFAULT NULL,
  home_system_address BIGINT UNSIGNED DEFAULT NULL,
  system_count INT UNSIGNED NOT NULL DEFAULT 0,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_factions_name (name),
  KEY idx_factions_sys_count (system_count)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS systems (
  system_address BIGINT UNSIGNED NOT NULL,
  name VARCHAR(128) NOT NULL,
  x DOUBLE NOT NULL,
  y DOUBLE NOT NULL,
  z DOUBLE NOT NULL,
  population BIGINT UNSIGNED NOT NULL DEFAULT 0,
  controlling_faction_id INT UNSIGNED DEFAULT NULL,
  allegiance VARCHAR(32) DEFAULT NULL,
  government VARCHAR(32) DEFAULT NULL,
  security VARCHAR(32) DEFAULT NULL,
  economy VARCHAR(32) DEFAULT NULL,
  power VARCHAR(40) DEFAULT NULL,
  power_state VARCHAR(32) DEFAULT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (system_address),
  KEY idx_systems_name (name),
  KEY idx_systems_updated_at (updated_at),
  KEY idx_systems_coords (x, y, z),
  CONSTRAINT fk_systems_controlling_faction
    FOREIGN KEY (controlling_faction_id) REFERENCES factions (id)
    ON DELETE SET NULL
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS faction_presence (
  system_address BIGINT UNSIGNED NOT NULL,
  faction_id INT UNSIGNED NOT NULL,
  influence DECIMAL(7,6) NOT NULL DEFAULT 0.000000,
  state VARCHAR(32) NOT NULL DEFAULT 'None',
  happiness VARCHAR(32) DEFAULT NULL,
  active_states JSON DEFAULT NULL,
  pending_states JSON DEFAULT NULL,
  recovering_states JSON DEFAULT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (system_address, faction_id),
  KEY idx_presence_faction (faction_id),
  KEY idx_presence_state_sys (state, system_address),
  CONSTRAINT fk_presence_system
    FOREIGN KEY (system_address) REFERENCES systems (system_address)
    ON DELETE CASCADE,
  CONSTRAINT fk_presence_faction
    FOREIGN KEY (faction_id) REFERENCES factions (id)
    ON DELETE CASCADE
) ENGINE=InnoDB;

-- Delta-only history: rows are inserted only when influence or state changes.
CREATE TABLE IF NOT EXISTS faction_history (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  system_address BIGINT UNSIGNED NOT NULL,
  faction_id INT UNSIGNED NOT NULL,
  influence DECIMAL(7,6) NOT NULL,
  state VARCHAR(32) NOT NULL DEFAULT 'None',
  happiness VARCHAR(32) DEFAULT NULL,
  recorded_at TIMESTAMP NOT NULL,
  PRIMARY KEY (id),
  KEY idx_history_sys_fac_time (system_address, faction_id, recorded_at),
  KEY idx_history_recorded_at (recorded_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS conflicts (
  system_address BIGINT UNSIGNED NOT NULL,
  war_type VARCHAR(24) NOT NULL,
  status VARCHAR(24) NOT NULL,
  faction1_id INT UNSIGNED NOT NULL,
  faction1_stake VARCHAR(128) DEFAULT '',
  faction1_won_days TINYINT UNSIGNED NOT NULL DEFAULT 0,
  faction2_id INT UNSIGNED NOT NULL,
  faction2_stake VARCHAR(128) DEFAULT '',
  faction2_won_days TINYINT UNSIGNED NOT NULL DEFAULT 0,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (system_address, faction1_id, faction2_id),
  KEY idx_conflicts_status (status),
  KEY idx_conflicts_type_updated (war_type, updated_at),
  KEY idx_conflicts_f1 (faction1_id),
  KEY idx_conflicts_f2 (faction2_id),
  CONSTRAINT fk_conflicts_system
    FOREIGN KEY (system_address) REFERENCES systems (system_address)
    ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS ticks (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  tick_time DATETIME(3) NOT NULL,
  detected_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_ticks_time (tick_time)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS stations (
  market_id BIGINT UNSIGNED NOT NULL,
  system_address BIGINT UNSIGNED NOT NULL,
  name VARCHAR(128) NOT NULL,
  station_type VARCHAR(48) DEFAULT NULL,
  is_carrier TINYINT(1) NOT NULL DEFAULT 0,
  controlling_faction_id INT UNSIGNED DEFAULT NULL,
  economy VARCHAR(32) DEFAULT NULL,
  max_pad_size VARCHAR(8) DEFAULT NULL,
  distance_ls DOUBLE DEFAULT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (market_id),
  KEY idx_stations_system (system_address),
  KEY idx_stations_faction (controlling_faction_id),
  KEY idx_stations_carrier (is_carrier, system_address),
  CONSTRAINT fk_stations_system
    FOREIGN KEY (system_address) REFERENCES systems (system_address)
    ON DELETE CASCADE,
  CONSTRAINT fk_stations_faction
    FOREIGN KEY (controlling_faction_id) REFERENCES factions (id)
    ON DELETE SET NULL
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS commodities (
  id SMALLINT UNSIGNED NOT NULL AUTO_INCREMENT,
  symbol VARCHAR(64) NOT NULL,
  name VARCHAR(96) NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_commodities_symbol (symbol)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS station_markets (
  market_id BIGINT UNSIGNED NOT NULL,
  commodity_id SMALLINT UNSIGNED NOT NULL,
  buy_price MEDIUMINT UNSIGNED NOT NULL DEFAULT 0,
  sell_price MEDIUMINT UNSIGNED NOT NULL DEFAULT 0,
  stock MEDIUMINT UNSIGNED NOT NULL DEFAULT 0,
  demand MEDIUMINT UNSIGNED NOT NULL DEFAULT 0,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (market_id, commodity_id),
  KEY idx_markets_buy (commodity_id, buy_price, stock),
  KEY idx_markets_sell (commodity_id, sell_price, demand),
  KEY idx_markets_updated (updated_at),
  CONSTRAINT fk_markets_station
    FOREIGN KEY (market_id) REFERENCES stations (market_id)
    ON DELETE CASCADE,
  CONSTRAINT fk_markets_commodity
    FOREIGN KEY (commodity_id) REFERENCES commodities (id)
    ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS users (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  username VARCHAR(40) NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  asterlyth_status VARCHAR(24) NOT NULL DEFAULT 'passed',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_users_username (username)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS sessions (
  token_hash CHAR(64) NOT NULL,
  user_id INT UNSIGNED NOT NULL,
  expires_at DATETIME(3) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (token_hash),
  KEY idx_sessions_user (user_id),
  KEY idx_sessions_expires (expires_at),
  CONSTRAINT fk_sessions_user
    FOREIGN KEY (user_id) REFERENCES users (id)
    ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS carrier_claims (
  market_id BIGINT UNSIGNED NOT NULL,
  user_id INT UNSIGNED NOT NULL,
  callsign VARCHAR(128) NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'pending',
  verified_via VARCHAR(16) NOT NULL DEFAULT 'legacy',
  challenge_commodity VARCHAR(64) NOT NULL,
  challenge_price INT UNSIGNED NOT NULL,
  verified_at DATETIME(3) DEFAULT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (market_id),
  KEY idx_claims_user (user_id),
  CONSTRAINT fk_claims_station
    FOREIGN KEY (market_id) REFERENCES stations (market_id)
    ON DELETE CASCADE,
  CONSTRAINT fk_claims_user
    FOREIGN KEY (user_id) REFERENCES users (id)
    ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS carrier_promotions (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id INT UNSIGNED NOT NULL,
  market_id BIGINT UNSIGNED NOT NULL,
  commodity_id SMALLINT UNSIGNED NOT NULL,
  order_type VARCHAR(16) NOT NULL DEFAULT 'loading',
  note VARCHAR(240) DEFAULT '',
  expires_at DATETIME(3) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_promos_expires (expires_at),
  KEY idx_promos_user (user_id),
  CONSTRAINT fk_promos_user
    FOREIGN KEY (user_id) REFERENCES users (id)
    ON DELETE CASCADE,
  CONSTRAINT fk_promos_station
    FOREIGN KEY (market_id) REFERENCES stations (market_id)
    ON DELETE CASCADE,
  CONSTRAINT fk_promos_commodity
    FOREIGN KEY (commodity_id) REFERENCES commodities (id)
    ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS carrier_settings (
  market_id BIGINT UNSIGNED NOT NULL,
  user_id INT UNSIGNED NOT NULL,
  display_name VARCHAR(96) DEFAULT '',
  docking_access VARCHAR(24) NOT NULL DEFAULT 'all',
  notorious_allowed TINYINT(1) NOT NULL DEFAULT 1,
  tariff_pct TINYINT UNSIGNED NOT NULL DEFAULT 0,
  services JSON DEFAULT NULL,
  squadron_tag VARCHAR(16) DEFAULT '',
  jump_destination VARCHAR(128) DEFAULT '',
  jump_eta VARCHAR(64) DEFAULT '',
  public_note VARCHAR(280) DEFAULT '',
  is_public TINYINT(1) NOT NULL DEFAULT 1,
  discord_webhook_url VARCHAR(255) DEFAULT '',
  discord_notify_jumps TINYINT(1) NOT NULL DEFAULT 1,
  discord_alerts JSON DEFAULT NULL,
  carrier_image_url VARCHAR(500) DEFAULT '',
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (market_id),
  KEY idx_carrier_settings_user (user_id),
  CONSTRAINT fk_carrier_settings_station
    FOREIGN KEY (market_id) REFERENCES stations (market_id)
    ON DELETE CASCADE,
  CONSTRAINT fk_carrier_settings_user
    FOREIGN KEY (user_id) REFERENCES users (id)
    ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS carrier_eddn_meta (
  market_id BIGINT UNSIGNED NOT NULL,
  services JSON DEFAULT NULL,
  fuel_level SMALLINT UNSIGNED DEFAULT NULL,
  jump_range_curr DOUBLE DEFAULT NULL,
  cargo_used INT UNSIGNED DEFAULT NULL,
  cargo_capacity INT UNSIGNED DEFAULT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (market_id),
  CONSTRAINT fk_carrier_eddn_meta_station
    FOREIGN KEY (market_id) REFERENCES stations (market_id)
    ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS user_recovery_keys (
  user_id INT UNSIGNED NOT NULL,
  key_hash CHAR(64) NOT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (user_id),
  UNIQUE KEY uq_recovery_key_hash (key_hash),
  CONSTRAINT fk_recovery_keys_user
    FOREIGN KEY (user_id) REFERENCES users (id)
    ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS carrier_recovery_challenges (
  id CHAR(32) NOT NULL,
  user_id INT UNSIGNED NOT NULL,
  market_id BIGINT UNSIGNED NOT NULL,
  callsign VARCHAR(128) NOT NULL,
  challenge_commodity VARCHAR(64) NOT NULL,
  challenge_price INT UNSIGNED NOT NULL,
  expires_at DATETIME(3) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_carrier_recovery_expires (expires_at),
  CONSTRAINT fk_carrier_recovery_user
    FOREIGN KEY (user_id) REFERENCES users (id)
    ON DELETE CASCADE,
  CONSTRAINT fk_carrier_recovery_station
    FOREIGN KEY (market_id) REFERENCES stations (market_id)
    ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS user_edmc_tokens (
  user_id INT UNSIGNED NOT NULL,
  token_hash CHAR(64) NOT NULL,
  token_preview VARCHAR(32) NOT NULL,
  last_used_at DATETIME(3) DEFAULT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (user_id),
  UNIQUE KEY uq_edmc_token_hash (token_hash),
  CONSTRAINT fk_edmc_tokens_user
    FOREIGN KEY (user_id) REFERENCES users (id)
    ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS squadrons (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  name VARCHAR(64) NOT NULL,
  tag VARCHAR(8) DEFAULT '',
  bio VARCHAR(500) DEFAULT '',
  avatar_url VARCHAR(500) DEFAULT '',
  discord_webhook_url VARCHAR(255) DEFAULT '',
  discord_tick_digest TINYINT(1) NOT NULL DEFAULT 1,
  invite_token VARCHAR(12) NOT NULL,
  leader_user_id INT UNSIGNED NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_squadrons_invite_token (invite_token),
  KEY idx_squadrons_leader (leader_user_id),
  CONSTRAINT fk_squadrons_leader
    FOREIGN KEY (leader_user_id) REFERENCES users (id)
    ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS squadron_ranks (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  squadron_id INT UNSIGNED NOT NULL,
  name VARCHAR(32) NOT NULL,
  priority SMALLINT UNSIGNED NOT NULL DEFAULT 10,
  permissions JSON NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_squadron_ranks_sq (squadron_id, priority),
  CONSTRAINT fk_squadron_ranks_sq
    FOREIGN KEY (squadron_id) REFERENCES squadrons (id)
    ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS squadron_members (
  squadron_id INT UNSIGNED NOT NULL,
  user_id INT UNSIGNED NOT NULL,
  rank_id INT UNSIGNED DEFAULT NULL,
  joined_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (squadron_id, user_id),
  UNIQUE KEY uq_squadron_members_user (user_id),
  KEY idx_squadron_members_rank (rank_id),
  CONSTRAINT fk_squadron_members_sq
    FOREIGN KEY (squadron_id) REFERENCES squadrons (id)
    ON DELETE CASCADE,
  CONSTRAINT fk_squadron_members_user
    FOREIGN KEY (user_id) REFERENCES users (id)
    ON DELETE CASCADE,
  CONSTRAINT fk_squadron_members_rank
    FOREIGN KEY (rank_id) REFERENCES squadron_ranks (id)
    ON DELETE SET NULL
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS squadron_bgs_ops (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  squadron_id INT UNSIGNED NOT NULL,
  title VARCHAR(120) NOT NULL,
  system_name VARCHAR(128) NOT NULL,
  faction_name VARCHAR(128) DEFAULT '',
  objective_type VARCHAR(32) NOT NULL DEFAULT 'influence',
  priority VARCHAR(16) NOT NULL DEFAULT 'normal',
  notes VARCHAR(500) DEFAULT '',
  status VARCHAR(16) NOT NULL DEFAULT 'active',
  created_by_user_id INT UNSIGNED DEFAULT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_squadron_ops_sq_status (squadron_id, status),
  CONSTRAINT fk_squadron_ops_sq
    FOREIGN KEY (squadron_id) REFERENCES squadrons (id)
    ON DELETE CASCADE,
  CONSTRAINT fk_squadron_ops_creator
    FOREIGN KEY (created_by_user_id) REFERENCES users (id)
    ON DELETE SET NULL
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS squadron_pinned_systems (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  squadron_id INT UNSIGNED NOT NULL,
  system_address BIGINT UNSIGNED NOT NULL,
  system_name VARCHAR(128) NOT NULL,
  watched_faction VARCHAR(128) DEFAULT '',
  alert_conflicts TINYINT(1) NOT NULL DEFAULT 1,
  alert_expansion TINYINT(1) NOT NULL DEFAULT 1,
  alert_retreat TINYINT(1) NOT NULL DEFAULT 1,
  last_alert_hash VARCHAR(64) DEFAULT '',
  last_alerted_at DATETIME(3) DEFAULT NULL,
  created_by_user_id INT UNSIGNED DEFAULT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_squadron_pin_sys (squadron_id, system_address),
  KEY idx_squadron_pin_addr (system_address),
  CONSTRAINT fk_squadron_pins_sq
    FOREIGN KEY (squadron_id) REFERENCES squadrons (id)
    ON DELETE CASCADE,
  CONSTRAINT fk_squadron_pins_sys
    FOREIGN KEY (system_address) REFERENCES systems (system_address)
    ON DELETE CASCADE,
  CONSTRAINT fk_squadron_pins_creator
    FOREIGN KEY (created_by_user_id) REFERENCES users (id)
    ON DELETE SET NULL
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS squadron_pinned_factions (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  squadron_id INT UNSIGNED NOT NULL,
  faction_id INT UNSIGNED NOT NULL,
  faction_name VARCHAR(128) NOT NULL,
  alert_conflicts TINYINT(1) NOT NULL DEFAULT 1,
  alert_expansion TINYINT(1) NOT NULL DEFAULT 1,
  alert_retreat TINYINT(1) NOT NULL DEFAULT 1,
  last_alert_hash VARCHAR(64) DEFAULT '',
  last_alerted_at DATETIME(3) DEFAULT NULL,
  created_by_user_id INT UNSIGNED DEFAULT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_squadron_pin_fac (squadron_id, faction_id),
  KEY idx_squadron_pin_fac_id (faction_id),
  CONSTRAINT fk_squadron_pfac_sq
    FOREIGN KEY (squadron_id) REFERENCES squadrons (id)
    ON DELETE CASCADE,
  CONSTRAINT fk_squadron_pfac_fac
    FOREIGN KEY (faction_id) REFERENCES factions (id)
    ON DELETE CASCADE,
  CONSTRAINT fk_squadron_pfac_creator
    FOREIGN KEY (created_by_user_id) REFERENCES users (id)
    ON DELETE SET NULL
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS carrier_jump_history (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  market_id BIGINT UNSIGNED NOT NULL,
  system_address BIGINT UNSIGNED NOT NULL,
  system_name VARCHAR(128) NOT NULL,
  jumped_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_cjh_market_time (market_id, jumped_at),
  CONSTRAINT fk_cjh_station
    FOREIGN KEY (market_id) REFERENCES stations (market_id)
    ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS bodies (
  system_address BIGINT UNSIGNED NOT NULL,
  body_id INT UNSIGNED NOT NULL,
  name VARCHAR(128) NOT NULL,
  body_type VARCHAR(24) DEFAULT NULL,
  sub_type VARCHAR(48) DEFAULT NULL,
  is_landable TINYINT(1) NOT NULL DEFAULT 0,
  atmosphere_type VARCHAR(48) DEFAULT NULL,
  gravity DOUBLE DEFAULT NULL,
  surface_temperature DOUBLE DEFAULT NULL,
  surface_pressure DOUBLE DEFAULT NULL,
  volcanism_type VARCHAR(64) DEFAULT NULL,
  distance_ls DOUBLE DEFAULT NULL,
  terraforming_state VARCHAR(32) DEFAULT NULL,
  bio_signals TINYINT UNSIGNED NOT NULL DEFAULT 0,
  geo_signals TINYINT UNSIGNED NOT NULL DEFAULT 0,
  bio_genus JSON DEFAULT NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (system_address, body_id),
  KEY idx_bodies_exobio (is_landable, bio_signals, system_address),
  KEY idx_bodies_updated (updated_at),
  CONSTRAINT fk_bodies_system
    FOREIGN KEY (system_address) REFERENCES systems (system_address)
    ON DELETE CASCADE
) ENGINE=InnoDB ROW_FORMAT=COMPRESSED;
