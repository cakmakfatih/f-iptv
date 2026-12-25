/**
 * Watch progress ("Continue watching"), stored per account in
 * localStorage. Items from another server or user are purged on read, and
 * episode stream URLs are rebuilt for the current account.
 */
import { api, EVENTS } from './api';

export interface WatchProgressItem {
  contentId: string;
  streamType: 'vod' | 'series';
  title: string;
  subtitle: string;
  streamUrl: string;
  cover?: string;
  seriesId?: number | string;
  seriesName?: string;
  episodeId?: string | number;
  seasonNum?: number;
  episodeNum?: number;
  currentTime: number;
  duration: number;
  progressPercent: number;
  updatedAt: number;
  accountKey?: string;
  serverUrl?: string;
  username?: string;
}

export type ProgressInput = Omit<WatchProgressItem, 'progressPercent' | 'updatedAt' | 'accountKey' | 'serverUrl' | 'username'>;

const KEY_PREFIX = 'watch_progress';
const MAX_ITEMS = 40;

let cache: { raw: string; sig: string; items: WatchProgressItem[] } | null = null;

function storageKey(): string {
  return `${KEY_PREFIX}_${api.getAccountKey()}`;
}

function notify() {
  window.dispatchEvent(new CustomEvent(EVENTS.historyUpdated));
}

function sessionSig(): string {
  return `${api.getAccountKey()}|${api.serverUrl}|${api.username}`;
}

function write(items: WatchProgressItem[]) {
  try {
    const raw = JSON.stringify(items);
    localStorage.setItem(storageKey(), raw);
    cache = { raw, sig: sessionSig(), items: items.slice() };
    notify();
  } catch {
    // ignore
  }
}

function extractHost(url?: string): string {
  if (!url) return '';
  try {
    return new URL(url.startsWith('http') ? url : `http://${url}`).host.toLowerCase();
  } catch {
    const m = url.match(/https?:\/\/([^/:]+(?::\d+)?)/i);
    return m ? m[1].toLowerCase() : '';
  }
}

function extractUserFromUrl(url?: string): string {
  const m = url ? url.match(/\/(?:series|movie|live)\/([^/]+)\//i) : null;
  return m ? m[1].toLowerCase().trim() : '';
}

function getAll(): WatchProgressItem[] {
  try {
    const currentHost = extractHost(api.serverUrl);
    const currentUser = api.username.toLowerCase().trim();
    const currentKey = api.getAccountKey();
    if (!currentHost || currentKey === 'guest') return [];
    const key = storageKey();
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    const sig = `${currentKey}|${api.serverUrl}|${api.username}`;
    if (cache && cache.raw === raw && cache.sig === sig) return cache.items.slice();
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    let discarded = false;
    const valid: WatchProgressItem[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') {
        discarded = true;
        continue;
      }
      // Only movies and episodes have a "continue watching"; anything else (live TV) never belongs here.
      if (item.streamType !== 'vod' && item.streamType !== 'series') {
        discarded = true;
        continue;
      }
      if (item.accountKey && item.accountKey !== currentKey) {
        discarded = true;
        continue;
      }
      const itemHost = extractHost(item.serverUrl || item.streamUrl);
      if (itemHost && itemHost !== currentHost) {
        discarded = true;
        continue;
      }
      const itemUser = String(item.username || extractUserFromUrl(item.streamUrl)).toLowerCase().trim();
      if (currentUser && itemUser && itemUser !== currentUser) {
        discarded = true;
        continue;
      }
      let streamUrl = item.streamUrl;
      if (item.streamType === 'series' && item.episodeId) {
        const ext = (streamUrl && streamUrl.split('.').pop()) || 'mp4';
        streamUrl = api.getEpisodeStreamUrl(item.episodeId, ext);
      }
      valid.push({
        ...item,
        accountKey: currentKey,
        serverUrl: api.serverUrl,
        username: api.username,
        streamUrl,
        cover: item.cover ? api.normalizeImageUrl(item.cover) : '',
      });
    }
    if (discarded) {
      try {
        localStorage.setItem(key, JSON.stringify(valid));
      } catch {
        // ignore
      }
    }
    cache = { raw: discarded ? JSON.stringify(valid) : raw, sig, items: valid };
    return valid.slice();
  } catch {
    return [];
  }
}

function episodeOrder(item: { seasonNum?: number; episodeNum?: number }): [number, number] {
  const season = Number(item.seasonNum);
  const episode = Number(item.episodeNum);
  return [Number.isFinite(season) && season > 0 ? season : 1, Number.isFinite(episode) && episode >= 0 ? episode : 0];
}

function isAtOrBeforeEpisode(entry: WatchProgressItem, target: ProgressInput): boolean {
  if (entry.contentId === target.contentId) return true;
  if (target.streamType !== 'series' || target.seriesId == null || entry.streamType !== 'series') return false;
  if (String(entry.seriesId) !== String(target.seriesId)) return false;
  const [es, ee] = episodeOrder(entry);
  const [ts, te] = episodeOrder(target);
  return es < ts || (es === ts && ee <= te);
}

function nextTimestamp(list: WatchProgressItem[]): number {
  let latest = 0;
  for (const x of list) if (x.updatedAt > latest) latest = x.updatedAt;
  return Math.max(Date.now(), latest + 1);
}

export const history = {
  makeContentId(streamType: 'vod' | 'series', id: string | number, epId?: string | number): string {
    return streamType === 'series' && epId != null ? `series_${id}_ep_${epId}` : `vod_${id}`;
  },

  /**
   * Saves a position, including an episode's initial bookmark. Movies under 3 s
   * are ignored; completed items (95 % or more) clear that item (and any earlier
   * unfinished episodes of the same series) and atomically bookmark `nextEpisode`
   * when provided so an abrupt close never resurrects an older episode.
   */
  saveProgress(item: ProgressInput, nextEpisode?: ProgressInput | null): void {
    if (item.streamType !== 'vod' && item.streamType !== 'series') return;
    const cur = Math.floor(item.currentTime || 0);
    if (!isFinite(cur) || cur < 0 || (cur < 3 && item.streamType !== 'series')) return;
    const all = getAll();
    let dur = Math.floor(item.duration || 0);
    if (dur <= 0 || !isFinite(dur)) {
      const prev = all.find((x) => x.contentId === item.contentId);
      dur = prev?.duration && prev.duration > 0 ? prev.duration : Math.max(cur + 60, 2400);
    }
    const pct = cur === 0 ? 0 : Math.min(100, Math.max(1, Math.round((cur / dur) * 100)));
    if (pct >= 95) {
      const list = all.filter((x) => !isAtOrBeforeEpisode(x, item));
      if (nextEpisode && nextEpisode.streamType === 'series') {
        const existing = list.find((x) => x.contentId === nextEpisode.contentId);
        const rest = existing ? list.filter((x) => x.contentId !== nextEpisode.contentId) : list;
        const nextDur = existing?.duration && existing.duration > 0 ? existing.duration : Math.max(Math.floor(nextEpisode.duration || 0), 2400);
        const nextCur = existing ? existing.currentTime : 0;
        const nextPct = existing ? existing.progressPercent : 0;
        rest.unshift({
          ...nextEpisode,
          accountKey: api.getAccountKey(),
          serverUrl: api.serverUrl,
          username: api.username,
          cover: api.normalizeImageUrl(nextEpisode.cover || existing?.cover || ''),
          currentTime: nextCur,
          duration: nextDur,
          progressPercent: nextPct,
          updatedAt: nextTimestamp(all),
        });
        if (rest.length > MAX_ITEMS) rest.length = MAX_ITEMS;
        write(rest);
        return;
      }
      write(list);
      return;
    }
    const list = all.filter((x) => x.contentId !== item.contentId);
    const record: WatchProgressItem = {
      ...item,
      accountKey: api.getAccountKey(),
      serverUrl: api.serverUrl,
      username: api.username,
      cover: api.normalizeImageUrl(item.cover || ''),
      currentTime: cur,
      duration: dur,
      progressPercent: pct,
      updatedAt: nextTimestamp(all),
    };
    list.unshift(record);
    if (list.length > MAX_ITEMS) list.length = MAX_ITEMS;
    write(list);
  },

  getProgress(contentId: string): WatchProgressItem | null {
    return getAll().find((x) => x.contentId === contentId) || null;
  },

  getEpisodeProgress(seriesId: number | string, epId: string | number): WatchProgressItem | null {
    return history.getProgress(history.makeContentId('series', seriesId, epId));
  },

  /** One entry per series: its most recently watched episode, newest first. */
  getSeriesContinueList(): WatchProgressItem[] {
    const all = getAll().filter((x) => x.streamType === 'series' && x.seriesId != null);
    all.sort((a, b) => b.updatedAt - a.updatedAt);
    const seen = new Set<string>();
    return all.filter((x) => {
      const sid = String(x.seriesId);
      if (seen.has(sid)) return false;
      seen.add(sid);
      return true;
    });
  },

  /** Movies with a saved position, newest first. */
  getVodContinueList(): WatchProgressItem[] {
    return getAll()
      .filter((x) => x.streamType === 'vod')
      .sort((a, b) => b.updatedAt - a.updatedAt);
  },

  /** Newest first; a series appears once, as its most recently played episode. */
  getRecentList(limit = 10): WatchProgressItem[] {
    const seen = new Set<string>();
    return getAll()
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .filter((x) => {
        if (x.streamType !== 'series' || x.seriesId == null) return true;
        const sid = String(x.seriesId);
        if (seen.has(sid)) return false;
        seen.add(sid);
        return true;
      })
      .slice(0, limit);
  },

  clearProgress(contentId: string): void {
    write(getAll().filter((x) => x.contentId !== contentId));
  },

  /** Removes the given list entries in one go: a series entry stands for the whole series, a movie for itself. */
  removeMany(items: WatchProgressItem[]): void {
    const seriesIds = new Set(items.filter((x) => x.streamType === 'series' && x.seriesId != null).map((x) => String(x.seriesId)));
    const contentIds = new Set(items.filter((x) => x.streamType !== 'series').map((x) => x.contentId));
    write(getAll().filter((x) => !(x.streamType === 'series' ? seriesIds.has(String(x.seriesId)) : contentIds.has(x.contentId))));
  },

  /** Deletes the saved history of an account that is no longer a saved profile. */
  clearAccount(accountKey: string): void {
    try {
      localStorage.removeItem(`${KEY_PREFIX}_${accountKey}`);
      if (accountKey === api.getAccountKey()) cache = null;
      notify();
    } catch {
      // ignore
    }
  },
};
