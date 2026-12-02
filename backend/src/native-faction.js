export function matchesSystemName(factionName, systemName) {
  if (!factionName || !systemName) return false;
  const sys = String(systemName).trim();
  if (sys.length < 2) return false;
  const escaped = sys.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^a-z0-9])${escaped}($|[^a-z0-9])`, 'i').test(String(factionName));
}

function parseStateList(raw) {
  if (!raw) return [];
  let arr = raw;
  if (typeof raw === 'string') {
    try {
      arr = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(arr)) return [];
  return arr
    .map((item) => {
      if (typeof item === 'string') return item;
      if (item && typeof item === 'object') return String(item.State ?? item.state ?? '');
      return '';
    })
    .filter(Boolean);
}

export function hasRetreatState(state, activeStates, pendingStates) {
  if (typeof state === 'string' && state.toLowerCase() === 'retreat') return true;
  for (const s of parseStateList(activeStates)) {
    if (s.toLowerCase() === 'retreat') return true;
  }
  for (const s of parseStateList(pendingStates)) {
    if (s.toLowerCase() === 'retreat') return true;
  }
  return false;
}

export function isNativeFaction({
  factionName,
  homeSystemAddress,
  systemAddress,
  systemName,
  systemCount,
  state,
  activeStates,
  pendingStates,
}) {
  if (homeSystemAddress !== null && homeSystemAddress !== undefined) {
    return String(homeSystemAddress) === String(systemAddress);
  }
  if (hasRetreatState(state, activeStates, pendingStates)) {
    return false;
  }
  if (matchesSystemName(factionName, systemName)) {
    return true;
  }
  if (Number(systemCount ?? 0) === 1) {
    return true;
  }
  return false;
}
