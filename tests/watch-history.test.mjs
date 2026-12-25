import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

const storage = new Map();
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
  getItem: key => storage.get(key) ?? null,
  setItem: (key, value) => storage.set(key, String(value)),
  removeItem: key => storage.delete(key),
} });
globalThis.window = new EventTarget();
const bundle = await build({ stdin: { contents: "export {history} from './src/services/history'; export {api} from './src/services/api';", resolveDir: process.cwd() }, bundle: true, platform: 'node', format: 'esm', write: false });
const { history, api } = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'));
api.serverUrl = 'https://history.test'; api.username = 'test'; api.password = 'test';
const episode = (id, currentTime, duration = 1000) => ({
  contentId: history.makeContentId('series', 'show', id), streamType: 'series', seriesId: 'show', episodeId: id,
  title: 'Series', subtitle: 'Episode ' + id, seriesName: 'Series', seasonNum: 1, episodeNum: Number(id),
  streamUrl: api.getEpisodeStreamUrl(id, 'mp4'), currentTime, duration,
});

test('finishing an episode and leaving its successor immediately preserves the series resume entry', () => {
  for (const seconds of [0, 1, 2]) {
    storage.clear();
    history.saveProgress(episode('1', 900));
    history.saveProgress(episode('1', 970));
    history.saveProgress(episode('2', seconds, 0));
    const list = history.getSeriesContinueList();
    assert.equal(list.length, 1, 'the series must stay in continue watching at ' + seconds + ' seconds');
    assert.equal(list[0].episodeId, '2');
    assert.equal(list[0].currentTime, seconds);
    assert.ok(list[0].duration > 0);
    if (seconds === 0) assert.equal(list[0].progressPercent, 0);
  }
});

test('a new episode bookmark is updated by real playback duration and position', () => {
  storage.clear();
  history.saveProgress(episode('2', 0, 0));
  history.saveProgress(episode('2', 7, 1800));
  assert.equal(history.getSeriesContinueList()[0].currentTime, 7);
  assert.equal(history.getSeriesContinueList()[0].duration, 1800);
  assert.equal(history.getProgress(episode('2', 0).contentId).episodeId, '2');
});

test('movies still require actual viewing before being added to continue watching', () => {
  storage.clear();
  const movie = { contentId: 'vod_1', streamType: 'vod', title: 'Movie', subtitle: '', streamUrl: api.serverUrl + '/movie/test/test/1.mp4', currentTime: 1, duration: 1000 };
  history.saveProgress(movie);
  assert.equal(history.getVodContinueList().length, 0);
  history.saveProgress({ ...movie, currentTime: 10 });
  assert.equal(history.getVodContinueList().length, 1);
});

test('completing an episode clears older unfinished episodes and atomically bookmarks the next episode', () => {
  storage.clear();
  api.serverUrl = 'https://history.test'; api.username = 'test'; api.password = 'test';
  // Viewer skipped episode 3 at 85% and then finished episode 4 (>= 95%).
  history.saveProgress(episode('3', 850, 1000));
  history.saveProgress(episode('4', 500, 1000));
  history.saveProgress(episode('4', 960, 1000), episode('5', 0, 0));

  const list = history.getSeriesContinueList();
  assert.equal(list.length, 1);
  assert.equal(list[0].episodeId, '5', 'abrupt close after finishing ep 4 resumes at ep 5, never stale ep 3');
  assert.equal(list[0].currentTime, 0);
  assert.equal(history.getEpisodeProgress('show', '3'), null, 'older unfinished ep 3 is cleared');
  assert.equal(history.getEpisodeProgress('show', '4'), null, 'completed ep 4 is cleared');

  // Finishing the final episode (no nextEpisode) removes the series instead of resurrecting an older episode.
  history.saveProgress(episode('5', 800, 1000));
  history.saveProgress(episode('6', 970, 1000), null);
  assert.equal(history.getSeriesContinueList().length, 0);
});

test('completing an episode preserves existing saved progress on the next episode', () => {
  storage.clear();
  api.serverUrl = 'https://history.test'; api.username = 'test'; api.password = 'test';
  history.saveProgress(episode('5', 300, 1000));
  history.saveProgress(episode('4', 970, 1000), episode('5', 0, 0));
  const list = history.getSeriesContinueList();
  assert.equal(list.length, 1);
  assert.equal(list[0].episodeId, '5');
  assert.equal(list[0].currentTime, 300, 'existing position on ep 5 is not wiped back to 0');
});

test('multiple profiles on the same Xtream server and user keep separate IDs, names, and watch histories', async () => {
  storage.clear();
  for (const p of api.listProfiles()) api.removeProfile(p.id);
  api.signOut();
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    user_info: { auth: 1, username: 'shared', status: 'Active', exp_date: '', active_cons: 1, max_connections: 2 },
  }));
  try {
    await api.authenticate('http://iptv.test', 'shared', 'secret', 'Fatih', '1234');
    const first = api.listProfiles()[0];
    assert.equal(api.listProfiles().length, 1);
    assert.equal(first.name, 'Fatih');
    assert.equal(api.profileName, 'Fatih');
    assert.equal(api.getAccountKey(), first.id);

    history.saveProgress(episode('1', 420, 1800));
    assert.equal(history.getSeriesContinueList().length, 1);

    // Adding a second profile on the exact same server + username must not overwrite the first or inherit its history.
    api.signOut();
    await assert.rejects(() => api.authenticate('http://iptv.test', 'shared', 'secret', 'Fatih'), /name|isim|kullanılıyor|already/i);
    await api.authenticate('http://iptv.test', 'shared', 'secret', 'Misafir');
    const profiles = api.listProfiles();
    assert.equal(profiles.length, 2, 'same server + user creates a second distinct profile');
    const second = profiles.find(p => p.name === 'Misafir');
    assert.ok(second && second.id !== first.id);
    assert.equal(profiles.find(p => p.id === first.id)?.name, 'Fatih', 'first profile keeps its name');
    assert.equal(profiles.find(p => p.id === first.id)?.pin, '1234', 'first profile keeps its PIN');
    assert.equal(api.profileName, 'Misafir');
    assert.equal(history.getSeriesContinueList().length, 0, 'new profile starts with an empty continue watching list');

    history.saveProgress({
      contentId: 'vod_99', streamType: 'vod', title: 'Second Movie', subtitle: '',
      streamUrl: api.serverUrl + '/movie/shared/secret/99.mp4', currentTime: 300, duration: 3600,
    });
    assert.equal(history.getVodContinueList().length, 1);

    // Background re-auth on the first profile updates only the first profile and keeps histories isolated.
    api.selectProfile(first.id);
    await api.authenticate();
    assert.equal(api.listProfiles().length, 2);
    assert.equal(api.profileName, 'Fatih');
    assert.equal(history.getSeriesContinueList().length, 1);
    assert.equal(history.getSeriesContinueList()[0].currentTime, 420);
    assert.equal(history.getVodContinueList().length, 0);

    // Editing the second profile to keep the same shared credentials does not conflict with the first profile.
    const edited = await api.updateProfile(second.id, { name: 'Misafir 2', serverUrl: 'http://iptv.test', username: 'shared', password: 'newpass' });
    assert.equal(edited.id, second.id);
    assert.equal(edited.connectionChanged, true);

    // Removing the second profile leaves the first profile and its watch history intact.
    api.removeProfile(second.id);
    history.clearAccount(second.id);
    assert.equal(api.listProfiles().length, 1);
    api.selectProfile(first.id);
    assert.equal(history.getSeriesContinueList().length, 1);
    assert.equal(history.getSeriesContinueList()[0].currentTime, 420);
  } finally {
    globalThis.fetch = oldFetch;
    for (const p of api.listProfiles()) api.removeProfile(p.id);
    api.signOut();
  }
});
