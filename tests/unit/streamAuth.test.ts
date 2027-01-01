import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createHlsAuthXhrSetup,
  isServerUrl,
  stripUrlToken,
  withUrlToken,
} from '../../src/utils/streamAuth';

const SERVER = 'https://media.example.test';
const read = (file: string) => fs.readFileSync(path.resolve(__dirname, '../..', file), 'utf8');

class FakeXhr {
  readyState = 0;
  opened: Array<[string, string, boolean]> = [];
  headers: Record<string, string> = {};
  open(method: string, url: string, async: boolean) {
    this.opened.push([method, url, async]);
    this.readyState = 1;
  }
  setRequestHeader(name: string, value: string) {
    if (this.readyState === 0) throw new Error('InvalidStateError: not opened');
    this.headers[name] = value;
  }
}
const asXhr = (x: FakeXhr) => x as unknown as XMLHttpRequest;

describe('stream auth: the token travels in a header, in the URL only where no header can be sent', () => {
  it('only the Jellyfin server origin counts as the server', () => {
    expect(isServerUrl(`${SERVER}/Videos/1/master.m3u8`, SERVER)).toBe(true);
    expect(isServerUrl(`${SERVER}:443/Videos/1/main.m3u8`, `${SERVER}/`)).toBe(true);
    expect(isServerUrl('https://media.example.test.evil.test/Videos/1', SERVER)).toBe(false);
    expect(isServerUrl('http://media.example.test/Videos/1', SERVER)).toBe(false);
    expect(isServerUrl('https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8', SERVER)).toBe(false);
    expect(isServerUrl('blob:https://stream.example.test/1234', SERVER)).toBe(false);
    expect(isServerUrl('hls1/main/0.ts', SERVER)).toBe(false);
    expect(isServerUrl(`${SERVER}/x`, 'not a url')).toBe(false);
  });

  it('strips api_key and ApiKey (any case) and keeps every other parameter', () => {
    const url = `${SERVER}/Videos/1/master.m3u8?MediaSourceId=1&ApiKey=secret&TranscodeReasons=a&api_key=secret2&APIKEY=s3`;
    const out = new URL(stripUrlToken(url));
    expect([...out.searchParams.keys()]).toEqual(['MediaSourceId', 'TranscodeReasons']);
    expect(out.toString()).not.toMatch(/secret|s3/);
    const clean = `${SERVER}/Videos/1/Subtitles/2/0/Stream.vtt`;
    expect(stripUrlToken(clean)).toBe(clean);
    expect(stripUrlToken('not a url')).toBe('not a url');
  });

  it('adds api_key only for server URLs that have no token yet', () => {
    const direct = `${SERVER}/Videos/1/stream?static=true&mediaSourceId=1`;
    expect(new URL(withUrlToken(direct, 'tok', SERVER)).searchParams.get('api_key')).toBe('tok');
    const already = `${direct}&api_key=tok`;
    expect(withUrlToken(already, 'other', SERVER)).toBe(already);
    const jellyfinKey = `${SERVER}/Videos/1/master.m3u8?ApiKey=tok`;
    expect(withUrlToken(jellyfinKey, 'tok', SERVER)).toBe(jellyfinKey);
    expect(withUrlToken('blob:https://stream.example.test/1234', 'tok', SERVER)).toBe('blob:https://stream.example.test/1234');
    expect(withUrlToken('https://other.example.test/a.m3u8', 'tok', SERVER)).toBe('https://other.example.test/a.m3u8');
    expect(withUrlToken(direct, '', SERVER)).toBe(direct);
    expect(withUrlToken(direct, undefined, SERVER)).toBe(direct);
    expect(new URL(withUrlToken(direct, 'a&b=c', SERVER)).searchParams.get('api_key')).toBe('a&b=c');
  });

  it('hls.js xhrSetup opens the request and sends the header to the server only', () => {
    const setup = createHlsAuthXhrSetup(SERVER, () => 'MediaBrowser Token="tok"');
    const seg = new FakeXhr();
    setup(asXhr(seg), `${SERVER}/videos/1/hls1/main/0.ts?PlaySessionId=p`);
    expect(seg.opened).toEqual([['GET', `${SERVER}/videos/1/hls1/main/0.ts?PlaySessionId=p`, true]]);
    expect(seg.headers).toEqual({ Authorization: 'MediaBrowser Token="tok"' });

    const reopened = new FakeXhr();
    reopened.readyState = 1;
    setup(asXhr(reopened), `${SERVER}/Videos/1/main.m3u8`);
    expect(reopened.opened).toEqual([]);
    expect(reopened.headers.Authorization).toBe('MediaBrowser Token="tok"');

    const other = new FakeXhr();
    setup(asXhr(other), 'https://cdn.example.test/seg.ts');
    expect(other.opened).toEqual([]);
    expect(other.headers).toEqual({});

    const demo = new FakeXhr();
    createHlsAuthXhrSetup(SERVER, () => undefined)(asXhr(demo), `${SERVER}/Videos/1/master.m3u8`);
    expect(demo.opened).toEqual([]);
    expect(demo.headers).toEqual({});
  });

  it('the app builds no token into HLS, subtitle or in-app download URLs', () => {
    const jellyfin = read('src/services/jellyfin.ts');
    expect(jellyfin).not.toMatch(/Stream\.vtt\?api_key/);
    expect(jellyfin).not.toContain("searchParams.set('api_key'");
    // The only api_key parameter left in a params object is the Chromecast fallback stream.
    expect(jellyfin.match(/api_key: session\.accessToken/g)?.length).toBe(1);
    expect(jellyfin).toContain("DeviceId: `${getDeviceId()}-cast`,\n    api_key: session.accessToken,");
    expect(jellyfin).toContain('hlsUrl = stripUrlToken(parsed.toString());');
    expect(jellyfin.match(/&api_key=\$\{token\}/g)?.length).toBe(2); // Direct Play + Cast Direct Play
    expect(jellyfin).toContain('forInAppPlayer ? url : withUrlToken(url, session.accessToken, session.serverUrl)');
    expect(jellyfin.match(/forDevice\(/g)?.length).toBe(4);
  });

  it('every consumer sends the header or adds the token where no header can be sent', () => {
    const player = read('src/components/VideoPlayer.tsx');
    expect(player).toContain('xhrSetup: createHlsAuthXhrSetup(currentSession.serverUrl');
    expect(player).toContain(
      'withUrlToken(playback.streamUrl, currentSession.accessToken, currentSession.serverUrl)'
    );
    expect(player).toContain('withUrlToken(s.url!, session.accessToken, session.serverUrl)');
    expect(player).toContain('fetchSubtitleCues(selectedSub.url, authHeader,');

    const offline = read('src/services/offlineDownloads.ts');
    expect(offline).toContain('fetch(sub.url!, { signal, headers: { Authorization: authHeader } })');
    expect(offline).toMatch(/fetch\(info\.downloadUrl, \{\s+signal: controller\.signal,\s+headers: \{ Authorization: authHeader \},/);
    expect(offline).toContain('getDownloadStreamInfo(session, item, presetId, false)');
  });
});
