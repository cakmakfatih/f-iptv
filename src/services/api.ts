/**
 * Xtream Codes API client: login, categories, live/VOD/series lists, series
 * info and stream URLs. Lists are cached (shared in-flight requests, 12 min
 * TTL) and refreshed in the background every 10 minutes; views are told what
 * changed through the `app:content-updated` window event.
 */
import { t } from '../i18n';
import { readCatalogList, writeCatalogList, removeCatalogLists, type CatalogKey } from './catalog-cache';

/** Normalize Xtream rating scales and retain server order for tied or unrated entries. */
function sortByRating<T extends { rating?: unknown; rating_5based?: unknown }>(list: T[]): T[] {
  return list.map((item, index) => {
    const five = Number(item.rating_5based);
    const raw = parseFloat(String(item.rating ?? ''));
    const rating = Number.isFinite(five) && five > 0 && five <= 5 ? five * 2
      : Number.isFinite(raw) && raw > 0 ? (raw > 10 ? raw / 10 : raw) : 0;
    return { item, index, rating };
  }).sort((a, b) => b.rating - a.rating || a.index - b.index).map(row => row.item);
}

export interface XtreamUser {
  username: string;
  status: string;
  /** Expiry as epoch seconds ("" = no expiry). Older saved profiles hold an already formatted text. */
  exp_date: string;
  active_cons: number;
  max_connections: number;
  server_url: string;
}

/** A saved login (Netflix-style "who is watching"); its id is the account key that scopes watch history. */
export interface Profile {
  id: string;
  /** Name shown in the picker; unique among profiles ("Profile 1" when not chosen). */
  name: string;
  serverUrl: string;
  username: string;
  password: string;
  user: XtreamUser | null;
  addedAt: number;
  /** Optional PIN (4 to 8 digits): asked before the profile is opened or edited, never before it is forgotten. */
  pin?: string;
}

export interface Category {
  category_id: string;
  category_name: string;
}

export const EVENTS = {
  contentUpdated: 'app:content-updated',
  historyUpdated: 'app:history-updated',
  authChanged: 'app:auth-changed',
} as const;

const CREDS_KEY = 'creds_key';
const PROFILES_KEY = 'profiles_key';
// Generic names ("Session 1", "Oturum 1", older "Profile 1") are shown in the current language.
const GENERIC_NAME = /^(?:profile|session|oturum) (\d+)$/i;

/** Name to show for a saved profile: a generic one follows the UI language, a chosen one is kept. */
export function profileLabel(name: string): string {
  const m = GENERIC_NAME.exec((name || '').trim());
  return m ? t('profile.autoName', { n: Number(m[1]) }) : name;
}

/** Same number in any language compares equal; chosen names compare case-insensitively. */
function nameKey(name: string): string {
  const m = GENERIC_NAME.exec((name || '').trim());
  return m ? 'session ' + Number(m[1]) : (name || '').trim().toLowerCase();
}

/** The server answered but rejected the credentials (as opposed to being unreachable). */
export class LoginRejected extends Error {}

/** Saved logins the picker holds at most. */
export const MAX_PROFILES = 4;
export const profileLimitMessage = () => t('profile.limit', { n: MAX_PROFILES });
const LIST_TTL = 12 * 60 * 1000;
const REFRESH_EVERY = 10 * 60 * 1000;
const CACHED_REFRESH_DELAY = 15000;

interface CacheEntry {
  at: number;
  data: any[];
  text: string;
  post?: (list: any[]) => any[];
  catalogKey?: CatalogKey;
  byCategory?: Map<string, any[]>;
}

function categorySlice(entry: CacheEntry, categoryId: string): any[] | null {
  if (!entry.byCategory) {
    const map = new Map<string, any[]>();
    for (const item of entry.data) {
      const ids = Array.isArray(item?.category_ids) && item.category_ids.length
        ? item.category_ids
        : item?.category_id != null && item.category_id !== ''
          ? [item.category_id]
          : [];
      for (const raw of ids) {
        const key = String(raw);
        if (!key) continue;
        let bucket = map.get(key);
        if (!bucket) {
          bucket = [];
          map.set(key, bucket);
        }
        bucket.push(item);
      }
    }
    entry.byCategory = map;
  }
  if (entry.byCategory.size === 0) return null;
  return entry.byCategory.get(String(categoryId)) ?? [];
}

function listEntry(text: string, at: number, post?: CacheEntry['post'], catalogKey?: CatalogKey): CacheEntry | null {
  let list: unknown;
  try { list = JSON.parse(text); } catch { return null; }
  if (!Array.isArray(list)) return null;
  return { at, text, data: post ? post(list) : list, post, catalogKey };
}

class ApiService {
  serverUrl = '';
  username = '';
  password = '';
  user: XtreamUser | null = null;
  private activeProfileId = '';
  private coverCache = new Map<string, string>();
  private listCache = new Map<string, CacheEntry>();
  private inflight = new Map<string, Promise<any[]>>();
  private profiles: Profile[] = [];

  constructor() {
    this.loadProfiles();
  }

  get isLoggedIn(): boolean {
    return !!(this.serverUrl && this.username);
  }

  /** Stable per-profile key used to scope watch history; falls back to host_port_user for direct sessions. */
  getAccountKey(): string {
    return this.activeProfileId || this.accountKeyOf(this.serverUrl, this.username);
  }

  private newProfileId(serverUrl: string, username: string): string {
    const base = this.accountKeyOf(serverUrl, username);
    const used = new Set(this.profiles.map((p) => p.id));
    if (!used.has(base)) return base;
    const stamp = Date.now().toString(36);
    let candidate = `${base}_${stamp}`;
    let n = 2;
    while (used.has(candidate)) candidate = `${base}_${stamp}_${n++}`;
    return candidate;
  }

  private accountKeyOf(serverUrl: string, username: string): string {
    const s = serverUrl.trim().toLowerCase();
    const u = username.trim().toLowerCase();
    if (!s && !u) return 'guest';
    let host = 'server';
    try {
      const parsed = new URL(s);
      host = parsed.hostname.replace(/[^a-zA-Z0-9]/g, '_') + (parsed.port ? `_${parsed.port}` : '');
    } catch {
      host = s.replace(/[^a-zA-Z0-9]/g, '_').slice(-20);
    }
    return `${host}_${u.replace(/[^a-zA-Z0-9]/g, '_')}`;
  }

  /** Rewrites panel-local image URLs (loopback addresses, /p/...) to the server the user logged into. */
  normalizeImageUrl(url?: string): string {
    if (!url) return '';
    let clean = String(url).trim();
    if (this.serverUrl) {
      clean = clean.replace(/https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/g, this.serverUrl);
      if (clean.startsWith('/p/')) clean = this.serverUrl + clean;
      else if (clean.startsWith('p/')) clean = `${this.serverUrl}/${clean}`;
    }
    return clean;
  }

  /** True when the app's own server offers /img (see image-proxy.ts); set by detectImageProxy. */
  private imageProxy = false;

  detectImageProxy(): Promise<void> {
    return fetch('./img')
      .then((r) => {
        this.imageProxy = r.headers.get('x-image-proxy') === '1';
      })
      .catch(() => {});
  }

  /** True when the URL points at the server the user logged into (the TV reaches it directly, and the proxy refuses LAN hosts). */
  private isOwnServer(url: string): boolean {
    try {
      return new URL(url).host === new URL(this.serverUrl).host;
    } catch {
      return false;
    }
  }

  /** Channel logos come from third-party hosts the TV may not reach; go through our server when it can fetch them. */
  logoUrl(url?: string): string {
    const clean = this.normalizeImageUrl(url);
    if (!this.imageProxy || !/^https?:\/\//i.test(clean) || this.isOwnServer(clean)) return clean;
    return `./img?u=${encodeURIComponent(clean)}`;
  }

  getCachedCover(seriesId: string | number): string {
    return this.coverCache.get(String(seriesId)) || '';
  }

  setCachedCover(seriesId: string | number, url: string) {
    if (seriesId && url) this.coverCache.set(String(seriesId), this.normalizeImageUrl(url));
  }

  // ---- profiles ----------------------------------------------------------

  /** Saved logins. The app always opens on the profile picker; nothing is signed in until one is selected. */
  private loadProfiles() {
    try {
      const saved = localStorage.getItem(PROFILES_KEY);
      if (saved) {
        const list = JSON.parse(saved);
        if (Array.isArray(list)) this.profiles = list.filter((p) => p && p.id && p.serverUrl && p.username);
        this.ensureNames();
        return;
      }
      // Older versions kept one login in creds_key: it becomes the first profile.
      const old = localStorage.getItem(CREDS_KEY);
      if (old) {
        const p = JSON.parse(old);
        if (p.serverUrl && p.username) {
          this.profiles = [
            { id: this.accountKeyOf(p.serverUrl, p.username), name: t('profile.autoName', { n: 1 }), serverUrl: p.serverUrl, username: p.username, password: p.password || '', user: p.user || null, addedAt: Date.now() },
          ];
          this.persistProfiles();
        }
        localStorage.removeItem(CREDS_KEY);
      }
    } catch {
      // corrupt data: start without profiles
    }
  }

  /** Smallest "Session N" ("Oturum N" in Turkish) that no profile uses yet, in either language. */
  private autoName(): string {
    const used = new Set(this.profiles.map((p) => nameKey(p.name)));
    let n = 1;
    while (used.has('session ' + n)) n++;
    return t('profile.autoName', { n });
  }

  /** Profiles saved before names existed get one. */
  private ensureNames() {
    let changed = false;
    for (const p of this.profiles) {
      if (p.name) continue;
      p.name = this.autoName();
      changed = true;
    }
    if (changed) this.persistProfiles();
  }

  /** True when another profile (not `exceptId`) already has this name (case-insensitive). */
  isNameTaken(name: string, exceptId?: string): boolean {
    const n = nameKey(name);
    return !!n && this.profiles.some((p) => p.id !== exceptId && nameKey(p.name) === n);
  }

  private persistProfiles() {
    try {
      localStorage.setItem(PROFILES_KEY, JSON.stringify(this.profiles));
    } catch {
      // storage full or blocked: profiles last until reload
    }
  }

  listProfiles(): Profile[] {
    return this.profiles.slice();
  }

  /** Signs in with a saved profile (no network); callers re-check the login in the background. */
  selectProfile(id: string): boolean {
    const p = this.profiles.find((x) => x.id === id);
    if (!p) return false;
    this.activeProfileId = p.id;
    this.serverUrl = p.serverUrl;
    this.username = p.username;
    this.password = p.password;
    this.user = p.user;
    this.coverCache.clear();
    this.listCache.clear();
    return true;
  }

  /** Removes a saved login. Its local watch history is removed by the caller (history.clearAccount). */
  removeProfile(id: string) {
    const profile = this.profiles.find(p => p.id === id);
    this.profiles = this.profiles.filter((p) => p.id !== id);
    if (this.activeProfileId === id) this.activeProfileId = '';
    if (profile && !this.profiles.some((p) => p.serverUrl === profile.serverUrl && p.username === profile.username)) {
      void removeCatalogLists(profile.serverUrl, profile.username);
    }
    this.persistProfiles();
  }

  private saveSession(serverUrl: string, user: string, pass: string, info: XtreamUser, name?: string, pin?: string, targetId?: string) {
    if (this.serverUrl !== serverUrl || this.username !== user || this.password !== pass) {
      this.coverCache.clear();
      this.listCache.clear();
    }
    const prev = targetId ? this.profiles.find((p) => p.id === targetId) : undefined;
    const id = prev ? prev.id : this.newProfileId(serverUrl, user);
    this.activeProfileId = id;
    this.serverUrl = serverUrl;
    this.username = user;
    this.password = pass;
    this.user = info;
    // A chosen name wins; otherwise an existing profile keeps its name, and a new one gets the next free auto-name.
    const keptPin = prev && prev.pin ? prev.pin : pin || undefined;
    const profile: Profile = { id, name: (name || '').trim() || (prev ? prev.name : this.autoName()), serverUrl, username: user, password: pass, user: info, addedAt: prev ? prev.addedAt : Date.now() };
    if (keptPin) profile.pin = keptPin;
    this.profiles = prev ? this.profiles.map((p) => (p.id === id ? profile : p)) : [...this.profiles, profile];
    this.persistProfiles();
  }

  /** Leaves the current profile (it stays saved) and tells the app to show the picker. */
  signOut() {
    this.activeProfileId = '';
    this.user = null;
    this.serverUrl = '';
    this.username = '';
    this.password = '';
    this.coverCache.clear();
    this.listCache.clear();
    window.dispatchEvent(new CustomEvent(EVENTS.authChanged));
  }

  private base(action?: string): string {
    const q = `${this.serverUrl}/player_api.php?username=${encodeURIComponent(this.username)}&password=${encodeURIComponent(this.password)}`;
    return action ? `${q}&action=${action}` : q;
  }

  /** The id a login for this server + user is saved under (same as the account key). */
  profileIdFor(serverUrl: string, user: string): string {
    return this.accountKeyOf(this.normalizeServerUrl(serverUrl), user);
  }

  private normalizeServerUrl(serverUrl: string): string {
    const s = serverUrl.trim().replace(/\/+$/, '');
    return s && !/^https?:\/\//i.test(s) ? 'http://' + s : s;
  }

  /** Name of the profile that is signed in ("" when none). */
  get profileName(): string {
    const p = this.profiles.find((x) => x.id === this.getAccountKey());
    return p ? profileLabel(p.name) : '';
  }

  getProfile(id: string): Profile | undefined {
    return this.profiles.find((p) => p.id === id);
  }

  /**
   * Edits a saved login from the picker (nothing is signed in). The name can change on its own; when the
   * server, user or password change, the new login is checked first and nothing is saved if it fails.
   * The caller removes the old account's history when `connectionChanged` (history.clearAccount(oldId)).
   */
  async updateProfile(id: string, edit: { name: string; serverUrl: string; username: string; password: string; pin?: string }): Promise<{ id: string; connectionChanged: boolean }> {
    const prev = this.profiles.find((p) => p.id === id);
    if (!prev) throw new Error(t('error.profileNotFound'));
    const sUrl = this.normalizeServerUrl(edit.serverUrl);
    const u = edit.username.trim();
    const connectionChanged = this.connectionChanged(prev, edit);
    // An emptied name keeps the current one.
    const name = edit.name.trim() || prev.name;
    if (this.isNameTaken(name, id)) throw new Error(t('error.nameTaken'));
    let next: Profile = { ...prev, name };
    // An empty PIN removes it.
    if (edit.pin) next.pin = edit.pin;
    else delete next.pin;
    if (connectionChanged) {
      const info = await this.checkLogin(sUrl, u, edit.password);
      next = { ...next, serverUrl: sUrl, username: u, password: edit.password, user: info };
    }
    this.profiles = this.profiles.map((p) => (p.id === id ? next : p));
    if (connectionChanged && !this.profiles.some((p) => p.serverUrl === prev.serverUrl && p.username === prev.username)) {
      void removeCatalogLists(prev.serverUrl, prev.username);
    }
    this.persistProfiles();
    return { id: next.id, connectionChanged };
  }

  /** True when the server, user or password differ from the saved profile. */
  connectionChanged(prev: Profile, edit: { serverUrl: string; username: string; password: string }): boolean {
    return this.normalizeServerUrl(edit.serverUrl) !== prev.serverUrl || edit.username.trim() !== prev.username || edit.password !== prev.password;
  }

  /** Asks the server whether this login works; changes nothing here. */
  private async checkLogin(sUrl: string, u: string, p: string): Promise<XtreamUser> {
    const url =`${sUrl}/player_api.php?username=${encodeURIComponent(u)}&password=${encodeURIComponent(p)}`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10000);
    let data: any;
    try {
      const res = await fetch(url, { signal: ctrl.signal });
      if (!res.ok) throw new Error(t('error.http', { status: res.status }));
      data = await res.json();
    } catch (e) {
      const err = e as Error;
      if (err.name === 'AbortError') throw new Error(t('error.timeout'));
      // fetch rejects with a TypeError both when the host cannot be reached and when the browser blocks the answer
      // (no CORS headers). A no-cors request tells the two apart: it only fails if the host is truly unreachable.
      if (err instanceof TypeError) {
        const probe = new AbortController();
        const probeTimer = setTimeout(() => probe.abort(), 6000);
        const reachable = await fetch(url, { mode: 'no-cors', signal: probe.signal }).then(
          () => true,
          () => false,
        );
        clearTimeout(probeTimer);
        throw new Error(
          reachable
            ? t('error.blocked')
            : t('error.unreachable', { url: sUrl }),
        );
      }
      if (err instanceof SyntaxError) throw new Error(t('error.notXtream'));
      throw e;
    } finally {
      clearTimeout(timer);
    }
    if (!data || !data.user_info || data.user_info.auth === 0) {
      throw new LoginRejected(t('error.loginFailed'));
    }
    const info = data.user_info;
    const expSec = Number(info.exp_date);
    const exp = info.exp_date && !isNaN(expSec) && expSec > 0 ? String(expSec) : '';
    const userObj: XtreamUser = {
      username: info.username || u,
      status: info.status || '',
      exp_date: exp,
      active_cons: Number(info.active_cons || 0),
      max_connections: Number(info.max_connections || 1),
      server_url: sUrl,
    };
    return userObj;
  }

  async authenticate(serverUrl?: string, user?: string, pass?: string, name?: string, pin?: string): Promise<XtreamUser> {
    const isNewProfile = serverUrl !== undefined;
    const targetId = isNewProfile ? undefined : this.activeProfileId || undefined;
    const sUrl = this.normalizeServerUrl(serverUrl || this.serverUrl);
    const u = user ?? this.username;
    const p = pass ?? this.password;
    // Adding a new profile needs a free slot; background re-checks update the active profile in place.
    if (isNewProfile && this.profiles.length >= MAX_PROFILES) {
      throw new Error(profileLimitMessage());
    }
    if (name && this.isNameTaken(name, targetId)) throw new Error(t('error.nameTaken'));
    const userObj = await this.checkLogin(sUrl, u, p);
    if (!isNewProfile && targetId && this.activeProfileId !== targetId) return userObj;
    if (isNewProfile && this.profiles.length >= MAX_PROFILES) throw new Error(profileLimitMessage());
    if (name && this.isNameTaken(name, targetId)) throw new Error(t('error.nameTaken'));
    this.saveSession(sUrl, u, p, userObj, name, pin, targetId);
    return userObj;
  }

  private currentSession(): () => boolean {
    const { activeProfileId, serverUrl, username, password } = this;
    return () => this.activeProfileId === activeProfileId && this.serverUrl === serverUrl && this.username === username && this.password === password;
  }

  /** Serve saved catalog lists first; concurrent callers share the same read or request. */
  private fetchList(action: string, post?: CacheEntry['post'], categoryId?: string): Promise<any[]> {
    const filtered = !!categoryId && categoryId !== 'all';
    if (filtered) {
      const allHit = this.listCache.get(this.base(action));
      if (allHit && (allHit.catalogKey || Date.now() - allHit.at < LIST_TTL)) {
        if (allHit.catalogKey && Date.now() - allHit.at >= REFRESH_EVERY) this.scheduleCachedRefresh();
        const sliced = categorySlice(allHit, categoryId);
        if (sliced !== null) return Promise.resolve(sliced);
      }
    }
    const url = this.base(action) + (filtered ? `&category_id=${encodeURIComponent(categoryId)}` : '');
    const hit = this.listCache.get(url);
    if (hit && (hit.catalogKey || Date.now() - hit.at < LIST_TTL)) {
      if (hit.catalogKey && Date.now() - hit.at >= REFRESH_EVERY) this.scheduleCachedRefresh();
      return Promise.resolve(hit.data);
    }
    const pending = this.inflight.get(url);
    if (pending) return pending;
    const current = this.currentSession();
    // Keep one saved copy per full catalog; category-specific lists use the RAM cache.
    const key: CatalogKey | undefined = this.isLoggedIn && !filtered && !action.startsWith('get_live_')
      ? [this.serverUrl, this.username, action] : undefined;
    const task = (async () => {
      try {
        if (key) {
          const saved = await readCatalogList(key);
          if (!current()) return [];
          if (saved) {
            const cached = listEntry(saved.text, saved.at, post, key);
            if (cached) {
              this.listCache.set(url, cached);
              if (Date.now() - cached.at >= REFRESH_EVERY) this.scheduleCachedRefresh();
              return cached.data;
            }
          }
        }
        const res = await fetch(url);
        if (!res.ok) return hit?.data ?? [];
        const text = await res.text();
        if (!current()) return [];
        const entry = listEntry(text, Date.now(), post, key);
        if (!entry) return hit?.data ?? [];
        if (key || entry.data.length) this.listCache.set(url, entry);
        if (key) void writeCatalogList(key, { at: entry.at, text });
        return entry.data;
      } catch {
        return hit?.data ?? [];
      } finally {
        this.inflight.delete(url);
      }
    })();
    this.inflight.set(url, task);
    return task;
  }

  // ---- background refresh ------------------------------------------------

  private refreshTimer: ReturnType<typeof setInterval> | null = null;
  private cachedRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private refreshing = false;
  private lastRefresh = Date.now();
  private isBusy: () => boolean = () => false;

  private scheduleCachedRefresh() {
    if (this.cachedRefreshTimer !== null) return;
    this.cachedRefreshTimer = setTimeout(() => {
      this.cachedRefreshTimer = null;
      void this.refreshContent(true);
    }, CACHED_REFRESH_DELAY);
  }

  /** isBusy returns true while fullscreen playback runs; refreshing then waits. */
  startAutoRefresh(isBusy: () => boolean) {
    this.isBusy = isBusy;
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    this.refreshTimer = setInterval(() => this.refreshContent(), REFRESH_EVERY);
  }

  /** Catch up after playback if the periodic refresh was skipped meanwhile. */
  refreshIfStale() {
    if (Date.now() - this.lastRefresh >= REFRESH_EVERY) this.refreshContent();
  }

  /**
   * Re-fetches every cached list. A list is only re-parsed when its raw text
   * changed; requests are spaced 200 ms apart and stop if playback starts.
   */
  async refreshContent(staleOnly = false): Promise<void> {
    if (this.refreshing || !this.isLoggedIn || this.isBusy()) return;
    this.refreshing = true;
    const current = this.currentSession();
    const changed = new Set<string>();
    let completed = true;
    try {
      for (const [url, entry] of [...this.listCache]) {
        if (this.isBusy() || !current()) {
          completed = false;
          break;
        }
        if (staleOnly && (!entry.catalogKey || Date.now() - entry.at < REFRESH_EVERY)) continue;
        try {
          const res = await fetch(url);
          if (res.ok) {
            const text = await res.text();
            if (this.isBusy() || !current()) {
              completed = false;
              break;
            }
            const at = Date.now();
            if (text === entry.text) {
              entry.at = at;
              if (entry.catalogKey) void writeCatalogList(entry.catalogKey, { at, text });
            } else {
              const updated = listEntry(text, at, entry.post, entry.catalogKey);
              if (updated) {
                this.listCache.set(url, updated);
                if (entry.catalogKey) void writeCatalogList(entry.catalogKey, { at, text });
                changed.add(url.includes('get_live') ? 'live' : url.includes('get_vod') ? 'vod' : 'series');
              }
            }
          }
        } catch {
          // keep the old data while the server is unreachable
        }
        await new Promise((r) => setTimeout(r, 200));
      }
      if (completed && current() && !staleOnly) this.lastRefresh = Date.now();
    } finally {
      this.refreshing = false;
    }
    if (current() && changed.size) window.dispatchEvent(new CustomEvent(EVENTS.contentUpdated, { detail: { kinds: [...changed] } }));
  }

  // ---- endpoints ---------------------------------------------------------

  getLiveCategories(): Promise<Category[]> {
    return this.fetchList('get_live_categories');
  }

  getLiveStreams(categoryId?: string): Promise<any[]> {
    return this.fetchList('get_live_streams', (list) => list.map((ch) => ({ ...ch, stream_url: this.liveUrl(ch.stream_id) })), categoryId);
  }

  getVodCategories(): Promise<Category[]> {
    return this.fetchList('get_vod_categories');
  }

  getVodStreams(categoryId?: string): Promise<any[]> {
    return this.fetchList('get_vod_streams', (list) =>
      sortByRating(list).map((m) => ({ ...m, stream_url: `${this.serverUrl}/movie/${this.username}/${this.password}/${m.stream_id}.${m.container_extension || 'mp4'}` })),
      categoryId,
    );
  }

  getSeriesCategories(): Promise<Category[]> {
    return this.fetchList('get_series_categories');
  }

  getSeriesList(categoryId?: string): Promise<any[]> {
    return this.fetchList('get_series', (list) => {
      for (const s of list) {
        if (s.series_id && s.cover) {
          s.cover = this.normalizeImageUrl(s.cover);
          this.setCachedCover(s.series_id, s.cover);
        }
      }
      return sortByRating(list);
    }, categoryId);
  }

  async getVodInfo(id: string | number): Promise<any> {
    try {
      const res = await fetch(`${this.base('get_vod_info')}&vod_id=${encodeURIComponent(String(id))}`);
      return res.ok ? await res.json() : null;
    } catch { return null; }
  }

  async getSeriesInfo(seriesId: string | number): Promise<any> {
    try {
      const res = await fetch(`${this.base('get_series_info')}&series_id=${encodeURIComponent(String(seriesId))}`);
      const data = res.ok ? await res.json() : null;
      if (data?.info?.cover) {
        data.info.cover = this.normalizeImageUrl(data.info.cover);
        this.setCachedCover(seriesId, data.info.cover);
      }
      return data;
    } catch {
      return null;
    }
  }

  liveUrl(streamId: string | number, ext = 'm3u8'): string {
    return `${this.serverUrl}/live/${this.username}/${this.password}/${streamId}.${ext}`;
  }

  getEpisodeStreamUrl(streamId: string | number, containerExtension = 'mp4'): string {
    const ext = containerExtension.replace('.', '') || 'mp4';
    return `${this.serverUrl}/series/${this.username}/${this.password}/${streamId}.${ext}`;
  }
}

export const api = new ApiService();
