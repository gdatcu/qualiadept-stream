/**
 * Where the Jellyfin access token travels for media requests (plan step C).
 *
 * The app sends it in the `Authorization` header wherever it fetches media itself: hls.js
 * playlists and segments (`createHlsAuthXhrSetup`), subtitle cues (`fetchSubtitleCues`), in-app
 * offline downloads, media segments and trickplay sheets (shown through blob: URLs). Those URLs
 * carry no token, so it stays out of server and proxy logs, the media element and anything copied
 * from it. The header itself goes only to the Jellyfin server (`authHeaderFor`).
 *
 * It stays in the URL (`api_key`) only where the client cannot send a header:
 * - a native `<video src>`: Direct Play MP4/WebM, and native HLS on iOS Safari (no MSE, no hls.js);
 * - the Chromecast receiver, which fetches the stream and the subtitle tracks itself;
 * - a "save to device" link (`<a download>`), which the browser downloads itself.
 * `withUrlToken` adds it at those points, and only to URLs on the Jellyfin server.
 */

// Jellyfin reads the token from `api_key` and `ApiKey` (its own TranscodingUrl uses `ApiKey`).
const TOKEN_PARAM = /^api_?key$/i;

function parseAbsolute(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

function hasUrlToken(parsed: URL): boolean {
  return [...parsed.searchParams.keys()].some((key) => TOKEN_PARAM.test(key));
}

/**
 * True only for a URL on the Jellyfin server's own origin: the token is never sent anywhere else.
 * The protocol is compared too: a `blob:` URL reports the origin it was created on as its own, so
 * `blob:https://<server>/…` must not count as the server.
 */
export function isServerUrl(url: string, serverUrl: string): boolean {
  const target = parseAbsolute(url);
  const server = parseAbsolute(serverUrl);
  return Boolean(
    target && server && target.protocol === server.protocol && target.origin === server.origin
  );
}

/**
 * The Authorization header value to send with a fetch of `url`: the header for a URL on the Jellyfin
 * server, undefined for anything else (offline blob: tracks, demo files, other hosts).
 */
export function authHeaderFor(
  url: string,
  serverUrl: string,
  header: string | undefined
): string | undefined {
  return header && isServerUrl(url, serverUrl) ? header : undefined;
}

/** Removes every `api_key` / `ApiKey` query parameter; any other URL is returned unchanged. */
export function stripUrlToken(url: string): string {
  const parsed = parseAbsolute(url);
  if (!parsed || !hasUrlToken(parsed)) return url;
  for (const key of [...parsed.searchParams.keys()]) {
    if (TOKEN_PARAM.test(key)) parsed.searchParams.delete(key);
  }
  return parsed.toString();
}

/**
 * Adds `api_key` for a client that cannot send headers (see the list above). Unchanged when there is
 * no token, the URL is not on the Jellyfin server (offline blob: URLs, demo streams) or it already has one.
 */
export function withUrlToken(url: string, token: string | undefined, serverUrl: string): string {
  if (!token || !isServerUrl(url, serverUrl)) return url;
  const parsed = new URL(url);
  if (hasUrlToken(parsed)) return url;
  parsed.searchParams.set('api_key', token);
  return parsed.toString();
}

/**
 * hls.js `xhrSetup`: sends the Authorization header on every playlist, segment and key request to the
 * Jellyfin server, and nothing to other hosts. hls.js calls it before opening the request, and
 * `setRequestHeader` throws on an unopened XHR, so it opens the request first (hls.js then skips its own open).
 */
export function createHlsAuthXhrSetup(
  serverUrl: string,
  getAuthHeader: () => string | undefined
): (xhr: XMLHttpRequest, url: string) => void {
  return (xhr, url) => {
    if (!isServerUrl(url, serverUrl)) return;
    const header = getAuthHeader();
    if (!header) return;
    if (xhr.readyState === 0) {
      xhr.open('GET', url, true);
    }
    xhr.setRequestHeader('Authorization', header);
  };
}
