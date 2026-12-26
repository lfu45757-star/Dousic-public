import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../extension/inline-playback.js', import.meta.url), 'utf8');

function fixture(address = 'https://www.douyin.com/user/self?showTab=favorite_collection') {
  class Media {
    constructor() {
      Object.assign(this, { paused: true, ended: false, muted: false, volume: 1, readyState: 2, duration: 20, currentTime: 0,
        seekable: { length: 1, start: () => 0, end: () => 20 }, listeners: new Map() });
    }
    play() { this.paused = false; return Promise.resolve(); }
    pause() { this.paused = true; }
    addEventListener(name, callback) { this.listeners.set(name, callback); }
    emit(name) { this.listeners.get(name)?.({ isTrusted: true }); }
  }
  class Audio extends Media {}
  class Video extends Media {
    constructor() { super(); this.videoWidth = 0; this.isConnected = false; }
  }
  class MediaSession {
    playbackState = 'none';
    setPositionState() {}
    setActionHandler() {}
  }
  const mediaSession = new MediaSession();
  const window = {};
  window.top = window;
  const location = new URL(address);
  const mounted = [];
  const row = { isConnected: true, controls: [], querySelectorAll() { return this.controls; } };
  let now = 0;
  runInNewContext(source, {
    window, location, navigator: { mediaSession }, performance: { now: () => now },
    document: { addEventListener() {}, querySelector: () => row, querySelectorAll: () => mounted },
    HTMLMediaElement: Media, HTMLAudioElement: Audio, HTMLVideoElement: Video
  });
  return { api: window.__dousicPlayback, location, Audio, Video, Media, mediaSession, mounted, row, advance: n => { now += n; } };
}

test('tracks a detached audio-only video via the play function saved before the user picks a song', async () => {
  const { api, location, Media, Video } = fixture();
  const boundPlay = Media.prototype.play;
  api.arm(location.href);
  const video = new Video();
  await boundPlay.call(video);
  assert.equal(api.sample(true).canSeek, true);
  assert.equal(api.seek(8), true);
  api.toggle(false);
  assert.equal(api.sample(false).paused, true);
  assert.equal(video.currentTime, 8);
});

test('does not claim unrelated media that was already playing or comes from another source page', async () => {
  const { api, location, Audio, mounted } = fixture();
  const unrelated = new Audio();
  mounted.push(unrelated);
  await unrelated.play();
  api.arm(location.href);
  assert.equal(api.sample(true), null);
  const song = new Audio();
  await song.play();
  assert.equal(api.sample(true).canSeek, true);
  location.searchParams.set('showTab', 'post');
  assert.equal(api.seek(8), false);
  assert.equal(song.currentTime, 0);
  assert.equal(fixture('https://example.com/user/self').api, undefined);
});

test('uses the site-published Media Session clock and delegates seek to its registered action', () => {
  const { api, location, mediaSession, advance } = fixture();
  let requested;
  mediaSession.setActionHandler('seekto', details => { requested = details.seekTime; });
  api.arm(location.href);
  mediaSession.setPositionState({ duration: 90, position: 12, playbackRate: 1 });
  advance(2250);
  assert.equal(api.sample(true).position, 14.25);
  assert.equal(api.sample(false), null);
  assert.equal(api.seek(36), true);
  assert.equal(requested, 36);
  mediaSession.setActionHandler('seekto', null);
  assert.equal(api.sample(true).canSeek, false);
  assert.equal(api.seek(42), false);
});

test('retains a genuine end event even when the site reuses the same media element for another song', async () => {
  const { api, location, Audio } = fixture();
  api.arm(location.href, 'first-ticket');
  const media = new Audio();
  await media.play();
  assert.equal(api.sample(true, 'first-ticket').ended, false);
  media.emit('ended');
  media.duration = 30;
  media.currentTime = 1;
  const old = api.sample(true, 'first-ticket');
  assert.equal(old.ended, true);
  assert.equal(old.position, 20);
  api.arm(location.href, 'next-ticket');
  assert.equal(api.seek(9, 'first-ticket'), false);
  assert.equal(api.sample(true, 'first-ticket'), null);
});

test('the selected card switching to a Pause control can confirm playback without a fake elapsed time', () => {
  const { api, location, row } = fixture();
  let name = '播放';
  row.controls = [{ getAttribute: attribute => attribute === 'aria-label' ? name : '', matches: () => true }];
  api.arm(location.href, 'ticket');
  assert.equal(api.sample(false, 'ticket'), null);
  name = '暂停音乐';
  const observed = api.sample(false, 'ticket');
  assert.equal(observed.paused, false);
  assert.equal(observed.position, null);
  assert.equal(observed.canSeek, false);
  assert.equal(api.retire('ticket'), false); // No bound media, so switching must isolate the old sound.
});

test('retiring a controlled track pauses it and does not retire an unrelated request', async () => {
  const { api, location, Audio } = fixture();
  api.arm(location.href, 'one');
  const audio = new Audio();
  await audio.play();
  assert.equal(api.sample(false, 'one').canPause, true);
  assert.equal(api.retire('two'), false);
  assert.equal(audio.paused, false);
  assert.equal(api.retire('one'), true);
  assert.equal(audio.paused, true);
  assert.equal(api.sample(false, 'one'), null);
});

test('recovers one unexpected early pause of the automatic next track, but never overrides explicit pause', async () => {
  const { api, location, Audio, advance } = fixture();
  api.arm(location.href, 'handoff', 20, true);
  const media = new Audio();
  await media.play();
  media.currentTime = .4;
  media.pause();
  assert.equal(api.sample(false, 'handoff').buffering, true);
  advance(650);
  assert.equal(api.sample(false, 'handoff').buffering, true);
  assert.equal(media.paused, false);
  api.toggle(false, 'handoff');
  advance(900);
  assert.equal(api.sample(false, 'handoff').paused, true);
  assert.equal(media.paused, true);
});
