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
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (system_address),
  KEY idx_systems_name (name),
  KEY idx_systems_updated_at (updated_at),
  KEY idx_systems_coords (x, y, z),
  KEY idx_systems_allegiance_updated (allegiance, updated_at),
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
  recorded_at DATETIME(3) NOT NULL,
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
  KEY idx_conflicts_updated (updated_at),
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
  controlling_faction_id INT UNSIGNED DEFAULT NULL,
  economy VARCHAR(32) DEFAULT NULL,
  max_pad_size VARCHAR(8) DEFAULT NULL,
  distance_ls DOUBLE DEFAULT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (market_id),
  KEY idx_stations_system (system_address),
  KEY idx_stations_faction (controlling_faction_id),
  CONSTRAINT fk_stations_system
    FOREIGN KEY (system_address) REFERENCES systems (system_address)
    ON DELETE CASCADE,
  CONSTRAINT fk_stations_faction
    FOREIGN KEY (controlling_faction_id) REFERENCES factions (id)
    ON DELETE SET NULL
) ENGINE=InnoDB;
