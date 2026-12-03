import { type FormEvent, useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Copy,
  Crown,
  ExternalLink,
  Image,
  KeyRound,
  LogOut,
  MapPin,
  Plus,
  RefreshCw,
  Search,
  Send,
  Settings,
  Shield,
  Target,
  Trash2,
  UserMinus,
  UserPlus,
  Users,
} from 'lucide-react';
import type {
  AuthUser,
  FactionSummary,
  SquadronBgsOp,
  SquadronMeResponse,
  SquadronOpObjective,
  SquadronOpPriority,
  SquadronPermission,
  SquadronRank,
  SystemSummary,
} from '../../types';
import { formatRelativeTime } from '../../lib/format';

interface SquadronOpsViewProps {
  user: AuthUser;
}

type SquadronTab = 'ops' | 'pins' | 'roster' | 'ranks' | 'settings';

const PERMISSION_META: { key: SquadronPermission; label: string; hint: string }[] = [
  {
    key: 'manage_webhook',
    label: 'Discord Webhook',
    hint: 'Set, edit, test, or delete the BGS Ops Discord webhook',
  },
  {
    key: 'manage_bio',
    label: 'Squadron Bio & Tag',
    hint: 'Set, edit, or delete the squadron bio and tag',
  },
  {
    key: 'manage_avatar',
    label: 'Squadron Avatar',
    hint: 'Set, edit, or delete the squadron emblem/avatar URL',
  },
  {
    key: 'kick_members',
    label: 'Kick Members',
    hint: 'Remove non-leader members from the squadron',
  },
  {
    key: 'rotate_invite',
    label: 'Rotate Invite Token',
    hint: 'Generate a fresh short invite token (e.g. mio43)',
  },
  {
    key: 'manage_ranks',
    label: 'Ranks & Assignments',
    hint: 'Create, edit, delete custom ranks and assign member ranks',
  },
  {
    key: 'manage_ops',
    label: 'Manage BGS Ops',
    hint: 'Post, complete, delete, and dispatch BGS objectives',
  },
];

const PERM_LABEL_MAP: Record<SquadronPermission, string> = Object.fromEntries(
  PERMISSION_META.map((p) => [p.key, p.label])
) as Record<SquadronPermission, string>;

const OBJECTIVE_LABELS: Record<SquadronOpObjective, string> = {
  influence: 'Influence Push',
  conflict: 'War / Election',
  expansion: 'Expansion',
  retreat: 'Retreat / Defense',
  trade: 'Trade / Boom',
  defense: 'Hold Control',
};

const PRIORITY_BADGE_STYLE: Record<SquadronOpPriority, { color: string; borderColor: string }> = {
  critical: { color: 'var(--err)', borderColor: 'var(--err)' },
  high: { color: 'var(--accent)', borderColor: 'var(--accent)' },
  normal: { color: 'var(--text)', borderColor: 'var(--border-strong)' },
  low: { color: 'var(--muted)', borderColor: 'var(--border)' },
};

export function SquadronOpsView({ user }: SquadronOpsViewProps) {
  const [loading, setLoading] = useState(true);
  const [data, setData] = useState<SquadronMeResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);
  const [subTab, setSubTab] = useState<SquadronTab>('ops');

  // Onboarding forms
  const [createName, setCreateName] = useState('');
  const [createTag, setCreateTag] = useState('');
  const [createBio, setCreateBio] = useState('');
  const [joinToken, setJoinToken] = useState('');
  const [authBusy, setAuthBusy] = useState(false);

  // Header & dangerous confirmations
  const [copiedToken, setCopiedToken] = useState(false);
  const [rotatingToken, setRotatingToken] = useState(false);
  const [confirmLeave, setConfirmLeave] = useState(false);
  const [confirmDisband, setConfirmDisband] = useState(false);
  const [confirmTransferId, setConfirmTransferId] = useState<number | null>(null);
  const [confirmKickId, setConfirmKickId] = useState<number | null>(null);

  // BGS Op creator
  const [opTitle, setOpTitle] = useState('');
  const [opSystem, setOpSystem] = useState('');
  const [opFaction, setOpFaction] = useState('');
  const [opObjective, setOpObjective] = useState<SquadronOpObjective>('influence');
  const [opPriority, setOpPriority] = useState<SquadronOpPriority>('high');
  const [opNotes, setOpNotes] = useState('');
  const [opNotifyDiscord, setOpNotifyDiscord] = useState(true);
  const [opBusy, setOpBusy] = useState(false);

  // Pinned systems & factions search-to-pin state
  const [pinSearchMode, setPinSearchMode] = useState<'factions' | 'systems'>('factions');
  const [pinQuery, setPinQuery] = useState('');
  const [pinFactionFilter, setPinFactionFilter] = useState('');
  const [pinConflicts, setPinConflicts] = useState(true);
  const [pinExpansion, setPinExpansion] = useState(true);
  const [pinRetreat, setPinRetreat] = useState(true);
  const [pinSearching, setPinSearching] = useState(false);
  const [sysSearchResults, setSysSearchResults] = useState<SystemSummary[]>([]);
  const [facSearchResults, setFacSearchResults] = useState<FactionSummary[]>([]);
  const [pinBusyKey, setPinBusyKey] = useState<string | null>(null);
  const [dispatchingKey, setDispatchingKey] = useState<string | null>(null);

  // Ranks editor
  const [editingRankId, setEditingRankId] = useState<number | null>(null);
  const [rankName, setRankName] = useState('');
  const [rankPriority, setRankPriority] = useState('30');
  const [rankPerms, setRankPerms] = useState<SquadronPermission[]>([]);
  const [rankBusy, setRankBusy] = useState(false);

  // Settings drafts
  const [draftName, setDraftName] = useState('');
  const [draftTag, setDraftTag] = useState('');
  const [draftBio, setDraftBio] = useState('');
  const [draftAvatar, setDraftAvatar] = useState('');
  const [draftWebhook, setDraftWebhook] = useState('');
  const [draftTickDigest, setDraftTickDigest] = useState(true);
  const [sendingDigest, setSendingDigest] = useState(false);
  const [settingsBusy, setSettingsBusy] = useState<string | null>(null);
  const [latestTick, setLatestTick] = useState<string | null>(null);

  const syncDraftsFromSnapshot = useCallback((snapshot: SquadronMeResponse) => {
    if (!snapshot.squadron) return;
    setDraftName(snapshot.squadron.name);
    setDraftTag(snapshot.squadron.tag);
    setDraftBio(snapshot.squadron.bio);
    setDraftAvatar(snapshot.squadron.avatar_url);
    setDraftTickDigest(Boolean(snapshot.squadron.discord_tick_digest));
    if (snapshot.squadron.discord_webhook_url !== undefined) {
      setDraftWebhook(snapshot.squadron.discord_webhook_url);
    }
  }, []);

  const loadSquadron = useCallback(
    async (showSpinner = true) => {
      if (showSpinner) setLoading(true);
      setError(null);
      try {
        const res = await fetch('/api/squadrons/me', { credentials: 'same-origin' });
        const json = (await res.json()) as SquadronMeResponse & { error?: string };
        if (!res.ok) throw new Error(json.error || 'Failed to load squadron');
        setData(json);
        syncDraftsFromSnapshot(json);
      } catch (err) {
        setError((err as Error).message);
      } finally {
        setLoading(false);
      }
    },
    [syncDraftsFromSnapshot]
  );

  useEffect(() => {
    void loadSquadron(true);
    fetch('/api/stats')
      .then((r) => (r.ok ? (r.json() as Promise<{ latestTick?: string | null }>) : null))
      .then((j) => {
        if (j?.latestTick) setLatestTick(j.latestTick);
      })
      .catch(() => {});
  }, [loadSquadron]);

  useEffect(() => {
    if (subTab !== 'pins') return;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      setPinSearching(true);
      try {
        const q = pinQuery.trim();
        const url =
          pinSearchMode === 'factions'
            ? `/api/factions?limit=8${q ? `&q=${encodeURIComponent(q)}` : ''}`
            : `/api/systems?limit=8${q ? `&q=${encodeURIComponent(q)}` : ''}`;
        const res = await fetch(url, { signal: controller.signal });
        if (!res.ok) return;
        const json = (await res.json()) as { data?: unknown[] };
        if (pinSearchMode === 'factions') {
          setFacSearchResults((json.data as FactionSummary[]) ?? []);
        } else {
          setSysSearchResults((json.data as SystemSummary[]) ?? []);
        }
      } catch {
        // Ignore abort / transient search errors
      } finally {
        setPinSearching(false);
      }
    }, 220);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [subTab, pinSearchMode, pinQuery]);

  const can = useCallback(
    (perm: SquadronPermission) => {
      if (!data?.squadron) return false;
      return Boolean(data.isLeader || data.myPermissions?.includes(perm));
    },
    [data]
  );

  async function handleCreateSquadron(e: FormEvent) {
    e.preventDefault();
    setAuthBusy(true);
    setFeedback(null);
    try {
      const res = await fetch('/api/squadrons', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: createName, tag: createTag, bio: createBio }),
      });
      const json = (await res.json()) as SquadronMeResponse & { error?: string };
      if (!res.ok) throw new Error(json.error || 'Failed to create squadron');
      setData(json);
      syncDraftsFromSnapshot(json);
      setCreateName('');
      setCreateTag('');
      setCreateBio('');
      setFeedback({ tone: 'ok', text: `Squadron ${json.squadron?.name} commissioned.` });
    } catch (err) {
      setFeedback({ tone: 'err', text: (err as Error).message });
    } finally {
      setAuthBusy(false);
    }
  }

  async function handleJoinSquadron(e: FormEvent) {
    e.preventDefault();
    setAuthBusy(true);
    setFeedback(null);
    try {
      const res = await fetch('/api/squadrons/join', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ invite_token: joinToken }),
      });
      const json = (await res.json()) as SquadronMeResponse & { error?: string };
      if (!res.ok) throw new Error(json.error || 'Failed to join squadron');
      setData(json);
      syncDraftsFromSnapshot(json);
      setJoinToken('');
      setFeedback({ tone: 'ok', text: `Joined ${json.squadron?.name}.` });
    } catch (err) {
      setFeedback({ tone: 'err', text: (err as Error).message });
    } finally {
      setAuthBusy(false);
    }
  }

  async function copyInviteToken() {
    if (!data?.squadron?.invite_token) return;
    try {
      await navigator.clipboard.writeText(data.squadron.invite_token);
      setCopiedToken(true);
      setTimeout(() => setCopiedToken(false), 1500);
    } catch {
      // Clipboard unavailable
    }
  }

  async function rotateInviteToken() {
    setRotatingToken(true);
    setFeedback(null);
    try {
      const res = await fetch('/api/squadrons/me/rotate-token', {
        method: 'POST',
        credentials: 'same-origin',
      });
      const json = (await res.json()) as { invite_token?: string; error?: string };
      if (!res.ok) throw new Error(json.error || 'Failed to rotate invite token');
      setData((prev) =>
        prev?.squadron
          ? { ...prev, squadron: { ...prev.squadron, invite_token: json.invite_token || '' } }
          : prev
      );
      setFeedback({ tone: 'ok', text: `Invite token rotated to ${json.invite_token}.` });
    } catch (err) {
      setFeedback({ tone: 'err', text: (err as Error).message });
    } finally {
      setRotatingToken(false);
    }
  }

  async function handleLeaveSquadron() {
    setFeedback(null);
    try {
      const res = await fetch('/api/squadrons/leave', {
        method: 'POST',
        credentials: 'same-origin',
      });
      const json = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok) throw new Error(json.error || 'Failed to leave squadron');
      setConfirmLeave(false);
      setData({ squadron: null });
    } catch (err) {
      setFeedback({ tone: 'err', text: (err as Error).message });
      setConfirmLeave(false);
    }
  }

  async function handleDisbandSquadron() {
    setFeedback(null);
    try {
      const res = await fetch('/api/squadrons/me', {
        method: 'DELETE',
        credentials: 'same-origin',
      });
      const json = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok) throw new Error(json.error || 'Failed to disband squadron');
      setConfirmDisband(false);
      setData({ squadron: null });
    } catch (err) {
      setFeedback({ tone: 'err', text: (err as Error).message });
      setConfirmDisband(false);
    }
  }

  async function patchSquadronSettings(
    section: string,
    payload: Record<string, unknown>,
    okMsg: string
  ) {
    setSettingsBusy(section);
    setFeedback(null);
    try {
      const res = await fetch('/api/squadrons/me', {
        method: 'PATCH',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const json = (await res.json()) as SquadronMeResponse & { error?: string };
      if (!res.ok) throw new Error(json.error || 'Failed to save squadron settings');
      setData(json);
      syncDraftsFromSnapshot(json);
      setFeedback({ tone: 'ok', text: okMsg });
    } catch (err) {
      setFeedback({ tone: 'err', text: (err as Error).message });
    } finally {
      setSettingsBusy(null);
    }
  }

  async function testWebhook() {
    setSettingsBusy('test-webhook');
    setFeedback(null);
    try {
      const res = await fetch('/api/squadrons/me/discord/test', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ webhook_url: draftWebhook }),
      });
      const json = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok) throw new Error(json.error || 'Webhook test failed');
      setFeedback({ tone: 'ok', text: 'Test BGS Ops embed delivered to Discord.' });
    } catch (err) {
      setFeedback({ tone: 'err', text: (err as Error).message });
    } finally {
      setSettingsBusy(null);
    }
  }

  async function handleCreateOp(e: FormEvent) {
    e.preventDefault();
    setOpBusy(true);
    setFeedback(null);
    try {
      const res = await fetch('/api/squadrons/me/ops', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: opTitle,
          system_name: opSystem,
          faction_name: opFaction,
          objective_type: opObjective,
          priority: opPriority,
          notes: opNotes,
          notify_discord: opNotifyDiscord,
        }),
      });
      const json = (await res.json()) as {
        data?: SquadronBgsOp;
        discord?: { ok?: boolean; error?: string } | null;
        error?: string;
      };
      if (!res.ok) throw new Error(json.error || 'Failed to create BGS order');
      setOpTitle('');
      setOpSystem('');
      setOpFaction('');
      setOpNotes('');
      await loadSquadron(false);
      if (json.discord && !json.discord.ok) {
        setFeedback({
          tone: 'err',
          text: `Order saved, but Discord delivery failed: ${json.discord.error}`,
        });
      } else {
        setFeedback({
          tone: 'ok',
          text: json.discord?.ok ? 'BGS order posted and dispatched to Discord.' : 'BGS order posted.',
        });
      }
    } catch (err) {
      setFeedback({ tone: 'err', text: (err as Error).message });
    } finally {
      setOpBusy(false);
    }
  }

  async function toggleOpStatus(op: SquadronBgsOp) {
    const nextStatus = op.status === 'active' ? 'completed' : 'active';
    try {
      const res = await fetch(`/api/squadrons/me/ops/${op.id}`, {
        method: 'PATCH',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: nextStatus }),
      });
      const json = (await res.json()) as { error?: string };
      if (!res.ok) throw new Error(json.error || 'Failed to update BGS order');
      await loadSquadron(false);
    } catch (err) {
      setFeedback({ tone: 'err', text: (err as Error).message });
    }
  }

  async function dispatchOpDiscord(opId: number) {
    setFeedback(null);
    try {
      const res = await fetch(`/api/squadrons/me/ops/${opId}/dispatch`, {
        method: 'POST',
        credentials: 'same-origin',
      });
      const json = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok) throw new Error(json.error || 'Discord dispatch failed');
      setFeedback({ tone: 'ok', text: 'BGS order dispatched to Discord.' });
    } catch (err) {
      setFeedback({ tone: 'err', text: (err as Error).message });
    }
  }

  async function deleteOp(opId: number) {
    try {
      const res = await fetch(`/api/squadrons/me/ops/${opId}`, {
        method: 'DELETE',
        credentials: 'same-origin',
      });
      const json = (await res.json()) as { error?: string };
      if (!res.ok) throw new Error(json.error || 'Failed to delete BGS order');
      await loadSquadron(false);
    } catch (err) {
      setFeedback({ tone: 'err', text: (err as Error).message });
    }
  }

  async function assignMemberRank(userId: number, rankId: number | null) {
    setFeedback(null);
    try {
      const res = await fetch(`/api/squadrons/me/members/${userId}/rank`, {
        method: 'PATCH',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rank_id: rankId }),
      });
      const json = (await res.json()) as SquadronMeResponse & { error?: string };
      if (!res.ok) throw new Error(json.error || 'Failed to assign rank');
      setData(json);
      setFeedback({ tone: 'ok', text: 'Member rank updated.' });
    } catch (err) {
      setFeedback({ tone: 'err', text: (err as Error).message });
    }
  }

  async function kickMember(userId: number) {
    setFeedback(null);
    try {
      const res = await fetch(`/api/squadrons/me/members/${userId}`, {
        method: 'DELETE',
        credentials: 'same-origin',
      });
      const json = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok) throw new Error(json.error || 'Failed to kick member');
      setConfirmKickId(null);
      await loadSquadron(false);
      setFeedback({ tone: 'ok', text: 'Member removed from squadron.' });
    } catch (err) {
      setFeedback({ tone: 'err', text: (err as Error).message });
      setConfirmKickId(null);
    }
  }

  async function transferLeader(targetUserId: number) {
    setFeedback(null);
    try {
      const res = await fetch('/api/squadrons/me/transfer-leader', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target_user_id: targetUserId }),
      });
      const json = (await res.json()) as SquadronMeResponse & { error?: string };
      if (!res.ok) throw new Error(json.error || 'Failed to transfer leadership');
      setConfirmTransferId(null);
      setData(json);
      syncDraftsFromSnapshot(json);
      setFeedback({ tone: 'ok', text: 'Squadron leadership transferred.' });
    } catch (err) {
      setFeedback({ tone: 'err', text: (err as Error).message });
      setConfirmTransferId(null);
    }
  }

  function startEditRank(rank: SquadronRank) {
    setEditingRankId(rank.id);
    setRankName(rank.name);
    setRankPriority(String(rank.priority));
    setRankPerms([...rank.permissions]);
  }

  function resetRankForm() {
    setEditingRankId(null);
    setRankName('');
    setRankPriority('30');
    setRankPerms([]);
  }

  function toggleRankPerm(perm: SquadronPermission) {
    setRankPerms((prev) =>
      prev.includes(perm) ? prev.filter((p) => p !== perm) : [...prev, perm]
    );
  }

  async function saveRank(e: FormEvent) {
    e.preventDefault();
    setRankBusy(true);
    setFeedback(null);
    try {
      const url = editingRankId
        ? `/api/squadrons/me/ranks/${editingRankId}`
        : '/api/squadrons/me/ranks';
      const res = await fetch(url, {
        method: editingRankId ? 'PATCH' : 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: rankName,
          priority: Number(rankPriority) || 50,
          permissions: rankPerms,
        }),
      });
      const json = (await res.json()) as { error?: string };
      if (!res.ok) throw new Error(json.error || 'Failed to save rank');
      resetRankForm();
      await loadSquadron(false);
      setFeedback({ tone: 'ok', text: editingRankId ? 'Rank updated.' : 'Rank created.' });
    } catch (err) {
      setFeedback({ tone: 'err', text: (err as Error).message });
    } finally {
      setRankBusy(false);
    }
  }

  async function deleteRank(rankId: number) {
    setFeedback(null);
    try {
      const res = await fetch(`/api/squadrons/me/ranks/${rankId}`, {
        method: 'DELETE',
        credentials: 'same-origin',
      });
      const json = (await res.json()) as { error?: string };
      if (!res.ok) throw new Error(json.error || 'Failed to delete rank');
      if (editingRankId === rankId) resetRankForm();
      await loadSquadron(false);
      setFeedback({ tone: 'ok', text: 'Rank deleted.' });
    } catch (err) {
      setFeedback({ tone: 'err', text: (err as Error).message });
    }
  }

  async function pinSystemEntry(sys: SystemSummary) {
    setPinBusyKey(`sys:${sys.system_address}`);
    setFeedback(null);
    try {
      const res = await fetch('/api/squadrons/me/pinned-systems', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          system_address: sys.system_address,
          system_name: sys.name,
          watched_faction: pinFactionFilter,
          alert_conflicts: pinConflicts,
          alert_expansion: pinExpansion,
          alert_retreat: pinRetreat,
        }),
      });
      const json = (await res.json()) as SquadronMeResponse & { error?: string };
      if (!res.ok) throw new Error(json.error || 'Failed to pin system');
      setData(json);
      setFeedback({ tone: 'ok', text: `Pinned system ${sys.name}.` });
    } catch (err) {
      setFeedback({ tone: 'err', text: (err as Error).message });
    } finally {
      setPinBusyKey(null);
    }
  }

  async function pinFactionEntry(fac: FactionSummary) {
    setPinBusyKey(`fac:${fac.id}`);
    setFeedback(null);
    try {
      const res = await fetch('/api/squadrons/me/pinned-factions', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          faction_id: fac.id,
          faction_name: fac.name,
          alert_conflicts: pinConflicts,
          alert_expansion: pinExpansion,
          alert_retreat: pinRetreat,
        }),
      });
      const json = (await res.json()) as SquadronMeResponse & { error?: string };
      if (!res.ok) throw new Error(json.error || 'Failed to pin faction');
      setData(json);
      setFeedback({ tone: 'ok', text: `Pinned faction ${fac.name}.` });
    } catch (err) {
      setFeedback({ tone: 'err', text: (err as Error).message });
    } finally {
      setPinBusyKey(null);
    }
  }

  async function dispatchPinDiscord(kind: 'system' | 'faction', pinId: number) {
    const key = `${kind}:${pinId}`;
    setDispatchingKey(key);
    setFeedback(null);
    try {
      const endpoint =
        kind === 'faction'
          ? `/api/squadrons/me/pinned-factions/${pinId}/dispatch`
          : `/api/squadrons/me/pinned-systems/${pinId}/dispatch`;
      const res = await fetch(endpoint, {
        method: 'POST',
        credentials: 'same-origin',
      });
      const json = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok) throw new Error(json.error || 'Discord dispatch failed');
      await loadSquadron(false);
      setFeedback({ tone: 'ok', text: 'BGS alert snapshot sent to Discord.' });
    } catch (err) {
      setFeedback({ tone: 'err', text: (err as Error).message });
    } finally {
      setDispatchingKey(null);
    }
  }

  async function unpinEntry(kind: 'system' | 'faction', pinId: number) {
    setFeedback(null);
    try {
      const endpoint =
        kind === 'faction'
          ? `/api/squadrons/me/pinned-factions/${pinId}`
          : `/api/squadrons/me/pinned-systems/${pinId}`;
      const res = await fetch(endpoint, {
        method: 'DELETE',
        credentials: 'same-origin',
      });
      const json = (await res.json()) as { error?: string };
      if (!res.ok) throw new Error(json.error || 'Failed to unpin');
      await loadSquadron(false);
      setFeedback({ tone: 'ok', text: kind === 'faction' ? 'Faction unpinned.' : 'System unpinned.' });
    } catch (err) {
      setFeedback({ tone: 'err', text: (err as Error).message });
    }
  }

  async function sendTickDigest() {
    setSendingDigest(true);
    setFeedback(null);
    try {
      const res = await fetch('/api/squadrons/me/discord/tick-report', {
        method: 'POST',
        credentials: 'same-origin',
      });
      const json = (await res.json()) as {
        ok?: boolean;
        pinnedCount?: number;
        alertCount?: number;
        error?: string;
      };
      if (!res.ok) throw new Error(json.error || 'Failed to send tick report');
      setFeedback({
        tone: 'ok',
        text: `Combined BGS Tick Report sent (${json.pinnedCount ?? 0} pinned targets, ${json.alertCount ?? 0} alerts).`,
      });
    } catch (err) {
      setFeedback({ tone: 'err', text: (err as Error).message });
    } finally {
      setSendingDigest(false);
    }
  }

  if (loading) {
    return (
      <section className="dash-panel">
        <p className="muted" style={{ margin: 0 }}>
          Loading Squadron Operations...
        </p>
      </section>
    );
  }

  if (error) {
    return (
      <section className="dash-panel">
        <p style={{ margin: 0, color: 'var(--err)' }}>{error}</p>
        <button type="button" className="btn btn-sm" onClick={() => void loadSquadron(true)}>
          Retry
        </button>
      </section>
    );
  }

  // Not yet in a squadron — show Create & Join panels
  if (!data?.squadron) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
        {feedback ? (
          <p
            style={{
              margin: 0,
              fontSize: '0.84rem',
              color: feedback.tone === 'ok' ? 'var(--ok)' : 'var(--err)',
            }}
          >
            {feedback.text}
          </p>
        ) : null}

        <div className="dash-grid">
          <form className="dash-panel dash-form" onSubmit={(e) => void handleCreateSquadron(e)}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <Shield size={16} style={{ color: 'var(--accent)' }} aria-hidden="true" />
              <h2 style={{ margin: 0, fontSize: '1rem' }}>Create a Squadron</h2>
            </div>
            <p className="muted" style={{ margin: 0, fontSize: '0.84rem', lineHeight: 1.5 }}>
              Launch your BGS &amp; Squadron Ops hub. You will receive a 5-character invite token to
              share with wingmates and full control over custom ranks and Discord alerts.
            </p>
            <div className="dash-field-row">
              <label className="dash-field" style={{ flex: 2 }}>
                <span>Squadron Name</span>
                <input
                  type="text"
                  className="api-param-input"
                  placeholder="e.g. Ornis Vanguard"
                  minLength={2}
                  maxLength={64}
                  required
                  value={createName}
                  onChange={(e) => setCreateName(e.target.value)}
                />
              </label>
              <label className="dash-field" style={{ maxInlineSize: '130px' }}>
                <span>Tag (optional)</span>
                <input
                  type="text"
                  className="api-param-input mono"
                  placeholder="ORNS"
                  maxLength={8}
                  value={createTag}
                  onChange={(e) => setCreateTag(e.target.value.toUpperCase())}
                />
              </label>
            </div>
            <label className="dash-field">
              <span>Squadron Bio (optional)</span>
              <textarea
                className="api-param-input"
                rows={2}
                maxLength={500}
                placeholder="Home systems, supported minor faction, and BGS focus..."
                value={createBio}
                onChange={(e) => setCreateBio(e.target.value)}
              />
            </label>
            <button type="submit" className="btn btn-primary btn-sm" disabled={authBusy}>
              <Plus size={14} aria-hidden="true" />
              <span>{authBusy ? 'Creating...' : 'Create Squadron'}</span>
            </button>
          </form>

          <form className="dash-panel dash-form" onSubmit={(e) => void handleJoinSquadron(e)}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <UserPlus size={16} style={{ color: 'var(--accent)' }} aria-hidden="true" />
              <h2 style={{ margin: 0, fontSize: '1rem' }}>Join via Short Invite Token</h2>
            </div>
            <p className="muted" style={{ margin: 0, fontSize: '0.84rem', lineHeight: 1.5 }}>
              Have a 5-character squadron code from your Squadron Leader or Officer (like{' '}
              <code className="mono">mio43</code> or <code className="mono">3901z</code>)? Enter it
              below to join operations immediately.
            </p>
            <label className="dash-field">
              <span>Short Invite Token</span>
              <input
                type="text"
                className="api-param-input mono"
                placeholder="e.g. mio43"
                maxLength={12}
                required
                value={joinToken}
                onChange={(e) => setJoinToken(e.target.value.trim())}
              />
            </label>
            <button type="submit" className="btn btn-sm" disabled={authBusy || !joinToken.trim()}>
              <UserPlus size={14} aria-hidden="true" />
              <span>{authBusy ? 'Joining...' : 'Join Squadron'}</span>
            </button>
          </form>
        </div>
      </div>
    );
  }

  const sq = data.squadron;
  const members = data.members ?? [];
  const ranks = data.ranks ?? [];
  const ops = data.ops ?? [];
  const pinnedSystems = data.pinnedSystems ?? [];
  const pinnedFactions = data.pinnedFactions ?? [];
  const totalPins = pinnedSystems.length + pinnedFactions.length;
  const totalPinnedAlerts =
    pinnedSystems.reduce((sum, p) => sum + p.alerts.length, 0) +
    pinnedFactions.reduce((sum, p) => sum + p.alerts.length, 0);
  const pinnedSystemAddrs = new Set(pinnedSystems.map((p) => p.system_address));
  const pinnedFactionIds = new Set(pinnedFactions.map((p) => p.faction_id));
  const warRoomAlerts = [
    ...pinnedFactions.flatMap((pf) =>
      pf.alerts
        .filter((a) => a.kind === 'conflict')
        .map((a) => ({ label: pf.faction_name, summary: a.summary }))
    ),
    ...pinnedSystems.flatMap((ps) =>
      ps.alerts
        .filter((a) => a.kind === 'conflict')
        .map((a) => ({ label: ps.system_name, summary: a.summary }))
    ),
  ];
  const latestTickMs = latestTick ? new Date(latestTick).getTime() : 0;
  const myMember = members.find((m) => Number(m.user_id) === Number(user.id));

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      {/* Squadron Overview Hero */}
      <section className="dash-panel" style={{ gap: '14px' }}>
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'flex-start',
            gap: '14px',
            flexWrap: 'wrap',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '14px', minInlineSize: 0 }}>
            {sq.avatar_url ? (
              <img
                src={sq.avatar_url}
                alt={`${sq.name} avatar`}
                style={{
                  inlineSize: '56px',
                  blockSize: '56px',
                  borderRadius: '10px',
                  objectFit: 'cover',
                  border: '1px solid var(--border-strong)',
                  flexShrink: 0,
                }}
              />
            ) : (
              <div
                style={{
                  inlineSize: '56px',
                  blockSize: '56px',
                  borderRadius: '10px',
                  border: '1px solid var(--border-strong)',
                  background: 'var(--bg-elevated)',
                  display: 'grid',
                  placeItems: 'center',
                  color: 'var(--accent)',
                  fontWeight: 700,
                  flexShrink: 0,
                }}
                className="mono"
              >
                {sq.tag || sq.name.slice(0, 3).toUpperCase()}
              </div>
            )}

            <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <h2 style={{ margin: 0, fontSize: '1.15rem' }}>{sq.name}</h2>
                {sq.tag ? <span className="sub-state-tag mono">[{sq.tag}]</span> : null}
                {data.isLeader ? (
                  <span className="verified-badge" style={{ color: 'var(--accent)' }}>
                    <Crown size={12} aria-hidden="true" />
                    <span>Leader</span>
                  </span>
                ) : (
                  <span className="sub-state-tag">
                    {myMember?.rank_name || 'Member'}
                  </span>
                )}
              </div>
              <p className="muted" style={{ margin: 0, fontSize: '0.84rem', lineHeight: 1.45 }}>
                {sq.bio || 'No squadron bio set yet.'}
              </p>
            </div>
          </div>

          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
              flexWrap: 'wrap',
            }}
          >
            <div
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                padding: '5px 10px',
                borderRadius: '6px',
                border: '1px solid var(--border-strong)',
                background: 'var(--bg-elevated)',
              }}
            >
              <KeyRound size={13} style={{ color: 'var(--accent)' }} aria-hidden="true" />
              <span className="muted" style={{ fontSize: '0.76rem' }}>
                Invite:
              </span>
              <code className="mono" style={{ fontSize: '0.88rem', fontWeight: 700 }}>
                {sq.invite_token}
              </code>
              <button
                type="button"
                className="link-btn"
                style={{ fontSize: '0.76rem' }}
                onClick={() => void copyInviteToken()}
                title="Copy short invite token"
              >
                {copiedToken ? <Check size={13} /> : <Copy size={13} />}
              </button>
              {can('rotate_invite') ? (
                <button
                  type="button"
                  className="link-btn"
                  style={{ fontSize: '0.76rem' }}
                  disabled={rotatingToken}
                  onClick={() => void rotateInviteToken()}
                  title="Rotate short invite token"
                >
                  <RefreshCw size={13} />
                </button>
              ) : null}
            </div>

            {data.isLeader ? (
              confirmDisband ? (
                <div style={{ display: 'inline-flex', gap: '6px', alignItems: 'center' }}>
                  <button
                    type="button"
                    className="btn btn-sm"
                    style={{ color: 'var(--err)', borderColor: 'var(--err)' }}
                    onClick={() => void handleDisbandSquadron()}
                  >
                    Confirm Disband
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => setConfirmDisband(false)}
                  >
                    Cancel
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  className="btn btn-sm"
                  style={{ color: 'var(--err)' }}
                  onClick={() => setConfirmDisband(true)}
                >
                  <Trash2 size={13} aria-hidden="true" />
                  <span>Disband</span>
                </button>
              )
            ) : confirmLeave ? (
              <div style={{ display: 'inline-flex', gap: '6px', alignItems: 'center' }}>
                <button
                  type="button"
                  className="btn btn-sm"
                  style={{ color: 'var(--err)', borderColor: 'var(--err)' }}
                  onClick={() => void handleLeaveSquadron()}
                >
                  Confirm Leave
                </button>
                <button type="button" className="btn btn-sm" onClick={() => setConfirmLeave(false)}>
                  Cancel
                </button>
              </div>
            ) : (
              <button type="button" className="btn btn-sm" onClick={() => setConfirmLeave(true)}>
                <LogOut size={13} aria-hidden="true" />
                <span>Leave</span>
              </button>
            )}
          </div>
        </div>

        <div
          className="dash-telemetry-row"
          style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(130px, 1fr))' }}
        >
          <div className="dash-telemetry-item">
            <span className="dash-telemetry-label">Members</span>
            <span className="dash-telemetry-val mono">{members.length}</span>
          </div>
          <div className="dash-telemetry-item">
            <span className="dash-telemetry-label">Active BGS Orders</span>
            <span className="dash-telemetry-val mono">
              {ops.filter((o) => o.status === 'active').length}
            </span>
          </div>
          <div className="dash-telemetry-item">
            <span className="dash-telemetry-label">Custom Ranks</span>
            <span className="dash-telemetry-val mono">{ranks.length}</span>
          </div>
          <div className="dash-telemetry-item">
            <span className="dash-telemetry-label">Pinned Alerts</span>
            <span
              className="dash-telemetry-val mono"
              style={totalPinnedAlerts > 0 ? { color: 'var(--accent)' } : undefined}
            >
              {totalPinnedAlerts} / {totalPins} pinned
            </span>
          </div>
          <div className="dash-telemetry-item">
            <span className="dash-telemetry-label">BGS Discord Relay</span>
            <span className="dash-telemetry-val">
              {sq.has_webhook ? 'Connected' : 'Not configured'}
            </span>
          </div>
        </div>
      </section>

      {feedback ? (
        <p
          style={{
            margin: 0,
            fontSize: '0.84rem',
            color: feedback.tone === 'ok' ? 'var(--ok)' : 'var(--err)',
          }}
        >
          {feedback.text}
        </p>
      ) : null}

      {/* Squadron Area Sub-Tabs */}
      <div
        className="dash-seg-tabs"
        style={{
          gridTemplateColumns: 'repeat(5, minmax(96px, 1fr))',
          maxInlineSize: '760px',
        }}
        role="tablist"
        aria-label="Squadron operations sections"
      >
        <button
          type="button"
          role="tab"
          aria-selected={subTab === 'ops'}
          className={subTab === 'ops' ? 'dash-seg-tab active' : 'dash-seg-tab'}
          onClick={() => setSubTab('ops')}
        >
          <Target size={13} aria-hidden="true" />
          <span>BGS Orders</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subTab === 'pins'}
          className={subTab === 'pins' ? 'dash-seg-tab active' : 'dash-seg-tab'}
          onClick={() => setSubTab('pins')}
        >
          <MapPin size={13} aria-hidden="true" />
          <span>Pinned ({totalPins})</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subTab === 'roster'}
          className={subTab === 'roster' ? 'dash-seg-tab active' : 'dash-seg-tab'}
          onClick={() => setSubTab('roster')}
        >
          <Users size={13} aria-hidden="true" />
          <span>Roster ({members.length})</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subTab === 'ranks'}
          className={subTab === 'ranks' ? 'dash-seg-tab active' : 'dash-seg-tab'}
          onClick={() => setSubTab('ranks')}
        >
          <Shield size={13} aria-hidden="true" />
          <span>Ranks ({ranks.length})</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subTab === 'settings'}
          className={subTab === 'settings' ? 'dash-seg-tab active' : 'dash-seg-tab'}
          onClick={() => setSubTab('settings')}
        >
          <Settings size={13} aria-hidden="true" />
          <span>Settings</span>
        </button>
      </div>

      {/* Tab 1: BGS Orders */}
      {subTab === 'ops' ? (
        <div className={can('manage_ops') ? 'dash-grid' : ''}>
          {can('manage_ops') ? (
            <form className="dash-panel dash-form" onSubmit={(e) => void handleCreateOp(e)}>
              <h3 style={{ margin: 0, fontSize: '0.96rem' }}>Post BGS Operation Order</h3>
              <label className="dash-field">
                <span>Order Title</span>
                <input
                  type="text"
                  className="api-param-input"
                  placeholder="e.g. Win Election in Lave"
                  maxLength={120}
                  required
                  value={opTitle}
                  onChange={(e) => setOpTitle(e.target.value)}
                />
              </label>
              <div className="dash-field-row">
                <label className="dash-field">
                  <span>Star System</span>
                  <input
                    type="text"
                    className="api-param-input"
                    placeholder="e.g. Sol"
                    maxLength={128}
                    required
                    value={opSystem}
                    onChange={(e) => setOpSystem(e.target.value)}
                  />
                </label>
                <label className="dash-field">
                  <span>Target Faction (optional)</span>
                  <input
                    type="text"
                    className="api-param-input"
                    placeholder="e.g. Mother Gaia"
                    maxLength={128}
                    value={opFaction}
                    onChange={(e) => setOpFaction(e.target.value)}
                  />
                </label>
              </div>
              <div className="dash-field-row">
                <label className="dash-field">
                  <span>Objective</span>
                  <select
                    className="api-param-input"
                    value={opObjective}
                    onChange={(e) => setOpObjective(e.target.value as SquadronOpObjective)}
                  >
                    {Object.entries(OBJECTIVE_LABELS).map(([k, label]) => (
                      <option key={k} value={k}>
                        {label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="dash-field">
                  <span>Priority</span>
                  <select
                    className="api-param-input"
                    value={opPriority}
                    onChange={(e) => setOpPriority(e.target.value as SquadronOpPriority)}
                  >
                    <option value="critical">Critical</option>
                    <option value="high">High</option>
                    <option value="normal">Normal</option>
                    <option value="low">Low</option>
                  </select>
                </label>
              </div>
              <label className="dash-field">
                <span>Directives / Notes</span>
                <textarea
                  className="api-param-input"
                  rows={2}
                  maxLength={500}
                  placeholder="Run INF++++ missions, avoid bounty hunting against target..."
                  value={opNotes}
                  onChange={(e) => setOpNotes(e.target.value)}
                />
              </label>
              {sq.has_webhook ? (
                <label
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '6px',
                    fontSize: '0.82rem',
                    cursor: 'pointer',
                  }}
                >
                  <input
                    type="checkbox"
                    checked={opNotifyDiscord}
                    onChange={(e) => setOpNotifyDiscord(e.target.checked)}
                  />
                  <span>Dispatch order embed to Discord webhook</span>
                </label>
              ) : null}
              <button type="submit" className="btn btn-primary btn-sm" disabled={opBusy}>
                <Plus size={14} aria-hidden="true" />
                <span>{opBusy ? 'Posting...' : 'Post BGS Order'}</span>
              </button>
            </form>
          ) : null}

          <section className="dash-panel" style={{ gap: '10px' }}>
            <h3 style={{ margin: 0, fontSize: '0.96rem' }}>Squadron Operations Board</h3>
            {ops.length === 0 ? (
              <p className="muted" style={{ margin: 0, fontSize: '0.84rem' }}>
                No BGS orders posted yet. Officers with BGS Ops permission can coordinate missions,
                conflicts, and expansions here.
              </p>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                {ops.map((op) => (
                  <div
                    key={op.id}
                    className="dash-promo-box"
                    style={{
                      opacity: op.status === 'active' ? 1 : 0.65,
                      gap: '6px',
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'flex-start',
                        gap: '8px',
                        flexWrap: 'wrap',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                        <span
                          className="sub-state-tag mono"
                          style={PRIORITY_BADGE_STYLE[op.priority]}
                        >
                          {op.priority.toUpperCase()}
                        </span>
                        <span className="sub-state-tag">{OBJECTIVE_LABELS[op.objective_type]}</span>
                        <strong style={{ fontSize: '0.9rem' }}>{op.title}</strong>
                      </div>
                      <span className="muted mono" style={{ fontSize: '0.75rem' }}>
                        {op.status === 'completed' ? 'Completed' : 'Active'} ·{' '}
                        {formatRelativeTime(op.created_at)}
                      </span>
                    </div>

                    <div style={{ fontSize: '0.82rem' }}>
                      <span className="muted">System:</span>{' '}
                      <strong className="mono">{op.system_name}</strong>
                      {op.faction_name ? (
                        <>
                          {' '}
                          · <span className="muted">Faction:</span> <strong>{op.faction_name}</strong>
                        </>
                      ) : null}
                    </div>

                    {op.notes ? (
                      <p className="muted" style={{ margin: 0, fontSize: '0.81rem', lineHeight: 1.4 }}>
                        {op.notes}
                      </p>
                    ) : null}

                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: '8px',
                        flexWrap: 'wrap',
                        paddingBlockStart: '4px',
                      }}
                    >
                      <span className="muted" style={{ fontSize: '0.75rem' }}>
                        {op.created_by_username ? `Issued by CMDR ${op.created_by_username}` : ''}
                      </span>

                      <div style={{ display: 'inline-flex', gap: '6px', flexWrap: 'wrap' }}>
                        {can('manage_ops') ? (
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => void toggleOpStatus(op)}
                          >
                            <Check size={12} aria-hidden="true" />
                            <span>{op.status === 'active' ? 'Complete' : 'Reopen'}</span>
                          </button>
                        ) : null}
                        {(can('manage_ops') || can('manage_webhook')) && sq.has_webhook ? (
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => void dispatchOpDiscord(op.id)}
                          >
                            <Send size={12} aria-hidden="true" />
                            <span>Discord</span>
                          </button>
                        ) : null}
                        {can('manage_ops') ? (
                          <button
                            type="button"
                            className="btn btn-sm"
                            style={{ color: 'var(--err)' }}
                            onClick={() => void deleteOp(op.id)}
                            aria-label={`Delete ${op.title}`}
                          >
                            <Trash2 size={12} aria-hidden="true" />
                          </button>
                        ) : null}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      ) : null}

      {/* Tab 1.5: Pinned Factions & Systems + Explorer Search */}
      {subTab === 'pins' ? (
        <div className={can('manage_ops') ? 'dash-grid' : ''}>
          {can('manage_ops') ? (
            <section className="dash-panel dash-form">
              <h3 style={{ margin: 0, fontSize: '0.96rem' }}>Search &amp; Pin for BGS Alerts</h3>
              <p className="muted" style={{ margin: 0, fontSize: '0.8rem', lineHeight: 1.45 }}>
                Search Minor Factions or Star Systems just like Explorer and pin them here. Ornis
                watches live EDDN updates for Conflicts, Expansion (&ge;70%), and Retreat (&le;5%)
                and automatically sends one alert to Discord per state change.
              </p>

              <div
                className="dash-seg-tabs"
                style={{ gridTemplateColumns: '1fr 1fr', maxInlineSize: '280px' }}
                role="tablist"
                aria-label="Pin search mode"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={pinSearchMode === 'factions'}
                  className={pinSearchMode === 'factions' ? 'dash-seg-tab active' : 'dash-seg-tab'}
                  onClick={() => setPinSearchMode('factions')}
                >
                  <span>Minor Factions</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={pinSearchMode === 'systems'}
                  className={pinSearchMode === 'systems' ? 'dash-seg-tab active' : 'dash-seg-tab'}
                  onClick={() => setPinSearchMode('systems')}
                >
                  <span>Star Systems</span>
                </button>
              </div>

              <label className="dash-field">
                <span>
                  {pinSearchMode === 'factions' ? 'Search Faction Name' : 'Search System Name'}
                </span>
                <div style={{ position: 'relative', display: 'flex', alignItems: 'center' }}>
                  <Search
                    size={14}
                    className="muted"
                    style={{ position: 'absolute', insetInlineStart: '10px', pointerEvents: 'none' }}
                    aria-hidden="true"
                  />
                  <input
                    type="search"
                    className="api-param-input"
                    style={{ paddingInlineStart: '30px', inlineSize: '100%' }}
                    placeholder={
                      pinSearchMode === 'factions'
                        ? 'Search faction (e.g. Dark Wheel)...'
                        : 'Search system (e.g. Lave)...'
                    }
                    value={pinQuery}
                    onChange={(e) => setPinQuery(e.target.value)}
                  />
                </div>
              </label>

              {pinSearchMode === 'systems' ? (
                <label className="dash-field">
                  <span>Filter Watched Faction (optional)</span>
                  <input
                    type="text"
                    className="api-param-input"
                    placeholder="Leave blank to watch all factions in the system"
                    maxLength={128}
                    value={pinFactionFilter}
                    onChange={(e) => setPinFactionFilter(e.target.value)}
                  />
                </label>
              ) : null}

              <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap', fontSize: '0.8rem' }}>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
                  <input
                    type="checkbox"
                    checked={pinConflicts}
                    onChange={(e) => setPinConflicts(e.target.checked)}
                  />
                  <span>Conflicts</span>
                </label>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
                  <input
                    type="checkbox"
                    checked={pinExpansion}
                    onChange={(e) => setPinExpansion(e.target.checked)}
                  />
                  <span>Expansion &ge;70%</span>
                </label>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
                  <input
                    type="checkbox"
                    checked={pinRetreat}
                    onChange={(e) => setPinRetreat(e.target.checked)}
                  />
                  <span>Retreat &le;5%</span>
                </label>
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                {pinSearching ? (
                  <span className="muted" style={{ fontSize: '0.8rem' }}>
                    Searching...
                  </span>
                ) : pinSearchMode === 'factions' ? (
                  facSearchResults.length === 0 ? (
                    <span className="muted" style={{ fontSize: '0.8rem' }}>
                      No matching minor factions found.
                    </span>
                  ) : (
                    facSearchResults.map((fac) => {
                      const already = pinnedFactionIds.has(fac.id);
                      const busy = pinBusyKey === `fac:${fac.id}`;
                      return (
                        <div
                          key={fac.id}
                          className="dash-promo-box"
                          style={{
                            flexDirection: 'row',
                            justifyContent: 'space-between',
                            alignItems: 'center',
                            gap: '8px',
                            padding: '8px 10px',
                          }}
                        >
                          <div style={{ minInlineSize: 0 }}>
                            <strong style={{ fontSize: '0.85rem', display: 'block' }}>
                              {fac.name}
                            </strong>
                            <span className="muted" style={{ fontSize: '0.74rem' }}>
                              {fac.system_count} systems
                              {fac.allegiance ? ` · ${fac.allegiance}` : ''}
                            </span>
                          </div>
                          <button
                            type="button"
                            className={already ? 'btn btn-sm' : 'btn btn-primary btn-sm'}
                            disabled={busy}
                            onClick={() => void pinFactionEntry(fac)}
                          >
                            <MapPin size={12} aria-hidden="true" />
                            <span>{busy ? 'Pinning...' : already ? 'Update Pin' : 'Pin'}</span>
                          </button>
                        </div>
                      );
                    })
                  )
                ) : sysSearchResults.length === 0 ? (
                  <span className="muted" style={{ fontSize: '0.8rem' }}>
                    No matching star systems found.
                  </span>
                ) : (
                  sysSearchResults.map((sys) => {
                    const already = pinnedSystemAddrs.has(sys.system_address);
                    const busy = pinBusyKey === `sys:${sys.system_address}`;
                    return (
                      <div
                        key={sys.system_address}
                        className="dash-promo-box"
                        style={{
                          flexDirection: 'row',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          gap: '8px',
                          padding: '8px 10px',
                        }}
                      >
                        <div style={{ minInlineSize: 0 }}>
                          <strong style={{ fontSize: '0.85rem', display: 'block' }}>
                            {sys.name}
                          </strong>
                          <span className="muted" style={{ fontSize: '0.74rem' }}>
                            {sys.controlling_faction || 'Uncontrolled'}
                            {sys.security ? ` · ${sys.security}` : ''}
                          </span>
                        </div>
                        <button
                          type="button"
                          className={already ? 'btn btn-sm' : 'btn btn-primary btn-sm'}
                          disabled={busy}
                          onClick={() => void pinSystemEntry(sys)}
                        >
                          <MapPin size={12} aria-hidden="true" />
                          <span>{busy ? 'Pinning...' : already ? 'Update Pin' : 'Pin'}</span>
                        </button>
                      </div>
                    );
                  })
                )}
              </div>
            </section>
          ) : null}

          <section className="dash-panel" style={{ gap: '12px' }}>
            {warRoomAlerts.length > 0 ? (
              <div
                className="dash-promo-box"
                style={{ borderColor: 'var(--err)', gap: '6px' }}
                role="status"
              >
                <strong style={{ fontSize: '0.86rem', color: 'var(--err)', display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                  <AlertTriangle size={14} aria-hidden="true" />
                  <span>Conflict War Room ({warRoomAlerts.length} Active / Pending)</span>
                </strong>
                {warRoomAlerts.slice(0, 5).map((w, idx) => (
                  <div key={`war-${idx}`} style={{ fontSize: '0.8rem' }}>
                    <strong>{w.label}:</strong> {w.summary}
                  </div>
                ))}
              </div>
            ) : null}
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: '8px',
                flexWrap: 'wrap',
              }}
            >
              <h3 style={{ margin: 0, fontSize: '0.96rem' }}>Pinned BGS Watchlist</h3>
              {(can('manage_ops') || can('manage_webhook')) && sq.has_webhook && totalPins > 0 ? (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={sendingDigest}
                  onClick={() => void sendTickDigest()}
                >
                  <Send size={12} aria-hidden="true" />
                  <span>{sendingDigest ? 'Sending...' : 'Send Tick Report'}</span>
                </button>
              ) : null}
            </div>
            {totalPins === 0 ? (
              <p className="muted" style={{ margin: 0, fontSize: '0.84rem' }}>
                No factions or systems pinned yet. Search on the left to pin your squadron&apos;s
                minor faction or home systems.
              </p>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                {pinnedFactions.map((pin) => (
                  <div key={`fac-${pin.id}`} className="dash-promo-box" style={{ gap: '8px' }}>
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: '8px',
                        flexWrap: 'wrap',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                        <span className="sub-state-tag">FACTION</span>
                        <a
                          href={`/faction/${pin.faction_id}`}
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '5px',
                            fontWeight: 700,
                            fontSize: '0.92rem',
                            textDecoration: 'none',
                            color: 'var(--text)',
                          }}
                        >
                          <span>{pin.faction_name}</span>
                          <ExternalLink size={12} className="muted" aria-hidden="true" />
                        </a>
                        <span className="muted mono" style={{ fontSize: '0.75rem' }}>
                          {pin.system_count} sys
                        </span>
                      </div>
                      <span className="muted mono" style={{ fontSize: '0.74rem' }}>
                        {pin.faction_updated_at
                          ? `EDDN ${formatRelativeTime(pin.faction_updated_at)}`
                          : ''}
                      </span>
                    </div>

                    {pin.alerts.length === 0 ? (
                      <div
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '6px',
                          fontSize: '0.8rem',
                          color: 'var(--ok)',
                        }}
                      >
                        <Check size={13} aria-hidden="true" />
                        <span>All clear across watched systems</span>
                      </div>
                    ) : (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                        {pin.alerts.slice(0, 6).map((a, idx) => (
                          <div
                            key={`fac-${pin.id}-${idx}`}
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              gap: '6px',
                              fontSize: '0.8rem',
                              color: a.severity === 'critical' ? 'var(--err)' : 'var(--accent)',
                            }}
                          >
                            <AlertTriangle size={13} aria-hidden="true" />
                            <span>{a.summary}</span>
                          </div>
                        ))}
                        {pin.alerts.length > 6 ? (
                          <span className="muted" style={{ fontSize: '0.75rem' }}>
                            +{pin.alerts.length - 6} more alerts
                          </span>
                        ) : null}
                      </div>
                    )}

                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: '8px',
                        flexWrap: 'wrap',
                        paddingBlockStart: '2px',
                      }}
                    >
                      <span className="muted" style={{ fontSize: '0.74rem' }}>
                        {pin.last_alerted_at
                          ? `Last Discord alert ${formatRelativeTime(pin.last_alerted_at)}`
                          : 'No Discord alert sent yet'}
                      </span>
                      <div style={{ display: 'inline-flex', gap: '6px' }}>
                        {(can('manage_ops') || can('manage_webhook')) && sq.has_webhook ? (
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={dispatchingKey === `faction:${pin.id}`}
                            onClick={() => void dispatchPinDiscord('faction', pin.id)}
                          >
                            <Send size={12} aria-hidden="true" />
                            <span>
                              {dispatchingKey === `faction:${pin.id}`
                                ? 'Sending...'
                                : 'Send to Discord'}
                            </span>
                          </button>
                        ) : null}
                        {can('manage_ops') ? (
                          <button
                            type="button"
                            className="btn btn-sm"
                            style={{ color: 'var(--err)' }}
                            onClick={() => void unpinEntry('faction', pin.id)}
                            aria-label={`Unpin ${pin.faction_name}`}
                          >
                            <Trash2 size={12} aria-hidden="true" />
                          </button>
                        ) : null}
                      </div>
                    </div>
                  </div>
                ))}

                {pinnedSystems.map((pin) => (
                  <div key={`sys-${pin.id}`} className="dash-promo-box" style={{ gap: '8px' }}>
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: '8px',
                        flexWrap: 'wrap',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                        <span className="sub-state-tag">SYSTEM</span>
                        <a
                          href={`/system/${pin.system_address}`}
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '5px',
                            fontWeight: 700,
                            fontSize: '0.92rem',
                            textDecoration: 'none',
                            color: 'var(--text)',
                          }}
                        >
                          <span>{pin.system_name}</span>
                          <ExternalLink size={12} className="muted" aria-hidden="true" />
                        </a>
                        {pin.watched_faction ? (
                          <span className="sub-state-tag">{pin.watched_faction}</span>
                        ) : (
                          <span className="muted" style={{ fontSize: '0.75rem' }}>
                            All factions
                          </span>
                        )}
                        {latestTickMs > 0 &&
                        (!pin.system_updated_at ||
                          new Date(pin.system_updated_at).getTime() < latestTickMs) ? (
                          <span
                            className="state-pill state-warn"
                            title="EDDN data is older than the latest Galaxy Tick"
                          >
                            Needs Scout
                          </span>
                        ) : null}
                      </div>
                      <span className="muted mono" style={{ fontSize: '0.74rem' }}>
                        {pin.system_updated_at
                          ? `EDDN ${formatRelativeTime(pin.system_updated_at)}`
                          : ''}
                      </span>
                    </div>

                    {pin.alerts.length === 0 ? (
                      <div
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '6px',
                          fontSize: '0.8rem',
                          color: 'var(--ok)',
                        }}
                      >
                        <Check size={13} aria-hidden="true" />
                        <span>All clear — no active BGS alerts</span>
                      </div>
                    ) : (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                        {pin.alerts.map((a, idx) => (
                          <div
                            key={`sys-${pin.id}-${idx}`}
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              gap: '6px',
                              fontSize: '0.8rem',
                              color: a.severity === 'critical' ? 'var(--err)' : 'var(--accent)',
                            }}
                          >
                            <AlertTriangle size={13} aria-hidden="true" />
                            <span>{a.summary}</span>
                          </div>
                        ))}
                      </div>
                    )}

                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: '8px',
                        flexWrap: 'wrap',
                        paddingBlockStart: '2px',
                      }}
                    >
                      <span className="muted" style={{ fontSize: '0.74rem' }}>
                        {pin.last_alerted_at
                          ? `Last Discord alert ${formatRelativeTime(pin.last_alerted_at)}`
                          : 'No Discord alert sent yet'}
                      </span>
                      <div style={{ display: 'inline-flex', gap: '6px' }}>
                        {(can('manage_ops') || can('manage_webhook')) && sq.has_webhook ? (
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={dispatchingKey === `system:${pin.id}`}
                            onClick={() => void dispatchPinDiscord('system', pin.id)}
                          >
                            <Send size={12} aria-hidden="true" />
                            <span>
                              {dispatchingKey === `system:${pin.id}`
                                ? 'Sending...'
                                : 'Send to Discord'}
                            </span>
                          </button>
                        ) : null}
                        {can('manage_ops') ? (
                          <button
                            type="button"
                            className="btn btn-sm"
                            style={{ color: 'var(--err)' }}
                            onClick={() => void unpinEntry('system', pin.id)}
                            aria-label={`Unpin ${pin.system_name}`}
                          >
                            <Trash2 size={12} aria-hidden="true" />
                          </button>
                        ) : null}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      ) : null}

      {/* Tab 2: Roster */}
      {subTab === 'roster' ? (
        <section className="dash-panel" style={{ gap: '10px' }}>
          <h3 style={{ margin: 0, fontSize: '0.96rem' }}>Squadron Roster</h3>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
            {members.map((m) => {
              const isSelf = Number(m.user_id) === Number(user.id);
              return (
                <div
                  key={m.user_id}
                  className="dash-promo-box"
                  style={{
                    flexDirection: 'row',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    flexWrap: 'wrap',
                    gap: '10px',
                  }}
                >
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                      <strong style={{ fontSize: '0.9rem' }}>
                        CMDR {m.username}
                        {isSelf ? ' (You)' : ''}
                      </strong>
                      {m.is_leader ? (
                        <span className="verified-badge" style={{ color: 'var(--accent)' }}>
                          <Crown size={12} aria-hidden="true" />
                          <span>Squadron Leader</span>
                        </span>
                      ) : (
                        <span className="sub-state-tag">{m.rank_name || 'Unranked'}</span>
                      )}
                    </div>
                    <span className="muted" style={{ fontSize: '0.76rem' }}>
                      Joined {formatRelativeTime(m.joined_at)}
                    </span>
                  </div>

                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                    {can('manage_ranks') && !m.is_leader ? (
                      <select
                        className="api-param-input"
                        style={{ padding: '4px 8px', fontSize: '0.8rem', minInlineSize: '130px' }}
                        aria-label={`Assign rank to ${m.username}`}
                        value={m.rank_id ?? ''}
                        onChange={(e) =>
                          void assignMemberRank(
                            m.user_id,
                            e.target.value ? Number(e.target.value) : null
                          )
                        }
                      >
                        <option value="">Unranked</option>
                        {ranks.map((r) => (
                          <option key={r.id} value={r.id}>
                            {r.name}
                          </option>
                        ))}
                      </select>
                    ) : null}

                    {data.isLeader && !m.is_leader ? (
                      confirmTransferId === m.user_id ? (
                        <div style={{ display: 'inline-flex', gap: '6px' }}>
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            onClick={() => void transferLeader(m.user_id)}
                          >
                            Confirm Transfer
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => setConfirmTransferId(null)}
                          >
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => setConfirmTransferId(m.user_id)}
                          title="Transfer Squadron Leadership to this member"
                        >
                          <Crown size={12} aria-hidden="true" />
                          <span>Make Leader</span>
                        </button>
                      )
                    ) : null}

                    {can('kick_members') && !m.is_leader && !isSelf ? (
                      confirmKickId === m.user_id ? (
                        <div style={{ display: 'inline-flex', gap: '6px' }}>
                          <button
                            type="button"
                            className="btn btn-sm"
                            style={{ color: 'var(--err)', borderColor: 'var(--err)' }}
                            onClick={() => void kickMember(m.user_id)}
                          >
                            Confirm Kick
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => setConfirmKickId(null)}
                          >
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          className="btn btn-sm"
                          style={{ color: 'var(--err)' }}
                          onClick={() => setConfirmKickId(m.user_id)}
                        >
                          <UserMinus size={12} aria-hidden="true" />
                          <span>Kick</span>
                        </button>
                      )
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      ) : null}

      {/* Tab 3: Custom Ranks & Permissions */}
      {subTab === 'ranks' ? (
        <div className={can('manage_ranks') ? 'dash-grid' : ''}>
          {can('manage_ranks') ? (
            <form className="dash-panel dash-form" onSubmit={(e) => void saveRank(e)}>
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                }}
              >
                <h3 style={{ margin: 0, fontSize: '0.96rem' }}>
                  {editingRankId ? 'Edit Custom Rank' : 'Create Custom Rank'}
                </h3>
                {editingRankId ? (
                  <button type="button" className="link-btn" onClick={resetRankForm}>
                    Cancel edit
                  </button>
                ) : null}
              </div>

              <div className="dash-field-row">
                <label className="dash-field" style={{ flex: 2 }}>
                  <span>Rank Name</span>
                  <input
                    type="text"
                    className="api-param-input"
                    placeholder="e.g. BGS Strategist"
                    maxLength={32}
                    required
                    value={rankName}
                    onChange={(e) => setRankName(e.target.value)}
                  />
                </label>
                <label className="dash-field" style={{ maxInlineSize: '120px' }}>
                  <span>Order (1 = top)</span>
                  <input
                    type="number"
                    className="api-param-input mono"
                    min={1}
                    max={999}
                    value={rankPriority}
                    onChange={(e) => setRankPriority(e.target.value)}
                  />
                </label>
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                <span className="muted" style={{ fontSize: '0.78rem' }}>
                  Granted Permissions (Leadership transfer &amp; Disband stay Leader-only):
                </span>
                {PERMISSION_META.map((perm) => (
                  <label
                    key={perm.key}
                    style={{
                      display: 'flex',
                      alignItems: 'flex-start',
                      gap: '8px',
                      fontSize: '0.82rem',
                      cursor: 'pointer',
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={rankPerms.includes(perm.key)}
                      onChange={() => toggleRankPerm(perm.key)}
                      style={{ marginBlockStart: '2px' }}
                    />
                    <span>
                      <strong>{perm.label}</strong>
                      <span className="muted" style={{ display: 'block', fontSize: '0.76rem' }}>
                        {perm.hint}
                      </span>
                    </span>
                  </label>
                ))}
              </div>

              <button type="submit" className="btn btn-primary btn-sm" disabled={rankBusy}>
                <Plus size={14} aria-hidden="true" />
                <span>
                  {rankBusy ? 'Saving...' : editingRankId ? 'Update Rank' : 'Create Rank'}
                </span>
              </button>
            </form>
          ) : null}

          <section className="dash-panel" style={{ gap: '10px' }}>
            <h3 style={{ margin: 0, fontSize: '0.96rem' }}>Configured Ranks</h3>
            {ranks.length === 0 ? (
              <p className="muted" style={{ margin: 0, fontSize: '0.84rem' }}>
                No custom ranks defined yet.
              </p>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                {ranks.map((r) => (
                  <div key={r.id} className="dash-promo-box" style={{ gap: '6px' }}>
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: '8px',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                        <span className="muted mono" style={{ fontSize: '0.76rem' }}>
                          #{r.priority}
                        </span>
                        <strong style={{ fontSize: '0.9rem' }}>{r.name}</strong>
                      </div>
                      {can('manage_ranks') ? (
                        <div style={{ display: 'inline-flex', gap: '6px' }}>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => startEditRank(r)}
                          >
                            Edit
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm"
                            style={{ color: 'var(--err)' }}
                            onClick={() => void deleteRank(r.id)}
                            aria-label={`Delete ${r.name}`}
                          >
                            <Trash2 size={12} aria-hidden="true" />
                          </button>
                        </div>
                      ) : null}
                    </div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px' }}>
                      {r.permissions.length === 0 ? (
                        <span className="muted" style={{ fontSize: '0.76rem' }}>
                          Standard member (read-only access)
                        </span>
                      ) : (
                        r.permissions.map((p) => (
                          <span key={p} className="sub-state-tag">
                            {PERM_LABEL_MAP[p] || p}
                          </span>
                        ))
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      ) : null}

      {/* Tab 4: Settings (Bio, Avatar, Discord Webhook) */}
      {subTab === 'settings' ? (
        <div className="dash-grid">
          <section className="dash-panel dash-form">
            <h3 style={{ margin: 0, fontSize: '0.96rem' }}>Squadron Profile &amp; Avatar</h3>

            {data.isLeader ? (
              <label className="dash-field">
                <span>Squadron Name</span>
                <input
                  type="text"
                  className="api-param-input"
                  maxLength={64}
                  value={draftName}
                  onChange={(e) => setDraftName(e.target.value)}
                />
              </label>
            ) : null}

            <label className="dash-field">
              <span>Squadron Tag</span>
              <input
                type="text"
                className="api-param-input mono"
                maxLength={8}
                disabled={!can('manage_bio')}
                value={draftTag}
                onChange={(e) => setDraftTag(e.target.value.toUpperCase())}
              />
            </label>

            <label className="dash-field">
              <span>Squadron Bio</span>
              <textarea
                className="api-param-input"
                rows={3}
                maxLength={500}
                disabled={!can('manage_bio')}
                placeholder="Describe your squadron mission, home space, and active hours..."
                value={draftBio}
                onChange={(e) => setDraftBio(e.target.value)}
              />
            </label>

            {can('manage_bio') ? (
              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={settingsBusy === 'bio'}
                  onClick={() =>
                    void patchSquadronSettings(
                      'bio',
                      {
                        ...(data.isLeader ? { name: draftName } : {}),
                        tag: draftTag,
                        bio: draftBio,
                      },
                      'Squadron profile saved.'
                    )
                  }
                >
                  Save Bio &amp; Profile
                </button>
                {sq.bio ? (
                  <button
                    type="button"
                    className="btn btn-sm"
                    style={{ color: 'var(--err)' }}
                    disabled={settingsBusy === 'bio'}
                    onClick={() => {
                      setDraftBio('');
                      void patchSquadronSettings('bio', { bio: '' }, 'Squadron bio cleared.');
                    }}
                  >
                    <Trash2 size={12} aria-hidden="true" />
                    <span>Delete Bio</span>
                  </button>
                ) : null}
              </div>
            ) : (
              <p className="muted" style={{ margin: 0, fontSize: '0.78rem' }}>
                Your current rank does not include Squadron Bio permission.
              </p>
            )}

            <hr style={{ border: 0, borderTop: '1px solid var(--border)', margin: '4px 0' }} />

            <label className="dash-field">
              <span>Squadron Avatar URL (HTTPS image)</span>
              <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                <Image size={15} className="muted" aria-hidden="true" />
                <input
                  type="url"
                  className="api-param-input"
                  placeholder="https://example.com/emblem.png"
                  maxLength={500}
                  disabled={!can('manage_avatar')}
                  value={draftAvatar}
                  onChange={(e) => setDraftAvatar(e.target.value)}
                />
              </div>
            </label>

            {can('manage_avatar') ? (
              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={settingsBusy === 'avatar'}
                  onClick={() =>
                    void patchSquadronSettings(
                      'avatar',
                      { avatar_url: draftAvatar },
                      'Squadron avatar saved.'
                    )
                  }
                >
                  Save Avatar
                </button>
                {sq.avatar_url ? (
                  <button
                    type="button"
                    className="btn btn-sm"
                    style={{ color: 'var(--err)' }}
                    disabled={settingsBusy === 'avatar'}
                    onClick={() => {
                      setDraftAvatar('');
                      void patchSquadronSettings(
                        'avatar',
                        { avatar_url: '' },
                        'Squadron avatar removed.'
                      );
                    }}
                  >
                    <Trash2 size={12} aria-hidden="true" />
                    <span>Delete Avatar</span>
                  </button>
                ) : null}
              </div>
            ) : (
              <p className="muted" style={{ margin: 0, fontSize: '0.78rem' }}>
                Your current rank does not include Squadron Avatar permission.
              </p>
            )}
          </section>

          <section className="dash-panel dash-form">
            <h3 style={{ margin: 0, fontSize: '0.96rem' }}>BGS Operations Discord Webhook</h3>
            <p className="muted" style={{ margin: 0, fontSize: '0.82rem', lineHeight: 1.5 }}>
              Connect a Discord channel webhook to automatically dispatch high-priority BGS orders
              and war/expansion alerts to your squadron.
            </p>

            {can('manage_webhook') ? (
              <>
                <label className="dash-field">
                  <span>Discord Webhook URL</span>
                  <input
                    type="url"
                    className="api-param-input mono"
                    placeholder="https://discord.com/api/webhooks/..."
                    maxLength={255}
                    value={draftWebhook}
                    onChange={(e) => setDraftWebhook(e.target.value)}
                  />
                </label>
                <label
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '6px',
                    fontSize: '0.82rem',
                    cursor: 'pointer',
                  }}
                >
                  <input
                    type="checkbox"
                    checked={draftTickDigest}
                    onChange={(e) => setDraftTickDigest(e.target.checked)}
                  />
                  <span>
                    Auto-send Combined BGS Tick Report after each daily Galaxy Tick
                  </span>
                </label>
                <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={settingsBusy === 'webhook'}
                    onClick={() =>
                      void patchSquadronSettings(
                        'webhook',
                        {
                          discord_webhook_url: draftWebhook,
                          discord_tick_digest: draftTickDigest,
                        },
                        'Discord webhook settings updated.'
                      )
                    }
                  >
                    Save Webhook
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={settingsBusy === 'test-webhook' || !draftWebhook.trim()}
                    onClick={() => void testWebhook()}
                  >
                    <Send size={12} aria-hidden="true" />
                    <span>{settingsBusy === 'test-webhook' ? 'Sending...' : 'Test'}</span>
                  </button>
                  {sq.has_webhook ? (
                    <button
                      type="button"
                      className="btn btn-sm"
                      style={{ color: 'var(--err)' }}
                      disabled={settingsBusy === 'webhook'}
                      onClick={() => {
                        setDraftWebhook('');
                        void patchSquadronSettings(
                          'webhook',
                          { discord_webhook_url: '' },
                          'Discord webhook deleted.'
                        );
                      }}
                    >
                      <Trash2 size={12} aria-hidden="true" />
                      <span>Delete Webhook</span>
                    </button>
                  ) : null}
                </div>
              </>
            ) : (
              <p className="muted" style={{ margin: 0, fontSize: '0.82rem' }}>
                {sq.has_webhook
                  ? 'A Discord webhook is configured for this squadron (URL hidden for ranks without Discord Webhook permission).'
                  : 'No Discord webhook configured yet. Ask your Squadron Leader or an authorized Officer to configure it.'}
              </p>
            )}
          </section>
        </div>
      ) : null}
    </div>
  );
}
