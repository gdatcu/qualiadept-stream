/// <reference types="vite/client" />

const HOSTICO_STATIC_VERSION_URL =
  'https://stream.qualiadept.eu/downloads/app-version.json';
const GITHUB_LATEST_RELEASE_URL =
  'https://api.github.com/repos/gdatcu/qualiadept-stream/releases/latest';
const DISMISSED_UPDATE_KEY = 'qualiadept_dismissed_update_v1';
const DISMISS_TTL_MS = 24 * 60 * 60 * 1000;

export const APP_VERSION_NAME: string =
  (import.meta.env.VITE_APP_VERSION as string | undefined) || '1.0.0';

export const APP_VERSION_CODE: number = (() => {
  const parsed = Number(import.meta.env.VITE_APP_VERSION_CODE);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
})();

export interface AppUpdateInfo {
  versionName: string;
  versionCode: number;
  apkUrl: string;
  githubApkUrl?: string;
  apkName: string;
  releaseUrl: string;
  publishedAt?: string;
  changelog: string[];
}

export function isCapacitorNativeApp(): boolean {
  try {
    const win = window as unknown as {
      Capacitor?: { isNativePlatform?: () => boolean };
    };
    return Boolean(win.Capacitor?.isNativePlatform?.());
  } catch {
    return false;
  }
}

function parseVersionCodeFromTag(tag: string): number {
  // Matches e.g. "v1.0.62" or "1.0.62" -> 62
  const match = tag.trim().match(/(\d+)\s*$/);
  if (!match) return 0;
  const num = Number(match[1]);
  return Number.isFinite(num) ? num : 0;
}

function normalizeChangelogLines(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw
      .map((line) => (typeof line === 'string' ? line.trim() : ''))
      .filter((line) => line.length > 0)
      .slice(0, 12);
  }
  if (typeof raw === 'string' && raw.trim()) {
    return raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => /^[-*•]\s+/.test(line))
      .map((line) =>
        line
          .replace(/^[-*•]\s+/, '')
          .replace(/\s+by\s+@\S+(\s+in\s+https?:\/\/\S+)?$/i, '')
          .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
          .trim()
      )
      .filter(
        (line) =>
          line.length > 0 &&
          !/^(Android:|Samsung Smart TV|Download direct:)/i.test(line)
      )
      .slice(0, 12);
  }
  return [];
}

function isDismissedRecently(versionCode: number): boolean {
  try {
    const raw = localStorage.getItem(DISMISSED_UPDATE_KEY);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as { versionCode: number; ts: number };
    return parsed.versionCode === versionCode && Date.now() - parsed.ts < DISMISS_TTL_MS;
  } catch {
    return false;
  }
}

export function dismissAppUpdate(versionCode: number): void {
  try {
    localStorage.setItem(
      DISMISSED_UPDATE_KEY,
      JSON.stringify({ versionCode, ts: Date.now() })
    );
  } catch {
    // Ignore storage errors
  }
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs = 8000): Promise<Response> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    window.clearTimeout(timer);
  }
}

async function fetchHosticoManifest(): Promise<AppUpdateInfo | null> {
  try {
    const res = await fetchWithTimeout(
      `${HOSTICO_STATIC_VERSION_URL}?_=${Date.now()}`,
      { cache: 'no-store' },
      7000
    );
    if (!res.ok) return null;

    const data = (await res.json()) as {
      versionName?: string;
      versionCode?: number;
      apkName?: string;
      apkUrl?: string;
      githubApkUrl?: string;
      releaseUrl?: string;
      publishedAt?: string;
      changelog?: unknown;
    };

    const versionName = String(data.versionName || '').replace(/^v/i, '').trim();
    const remoteCode =
      Number(data.versionCode) > 0
        ? Math.floor(Number(data.versionCode))
        : parseVersionCodeFromTag(versionName);
    const apkUrl = String(data.apkUrl || '').trim();
    if (!remoteCode || !apkUrl) return null;

    return {
      versionName: versionName || `1.0.${remoteCode}`,
      versionCode: remoteCode,
      apkUrl,
      githubApkUrl: data.githubApkUrl ? String(data.githubApkUrl).trim() : undefined,
      apkName: data.apkName || `Qualiadept-Stream-v1.0.${remoteCode}.apk`,
      releaseUrl:
        data.releaseUrl || 'https://github.com/gdatcu/qualiadept-stream/releases/latest',
      publishedAt: data.publishedAt,
      changelog: normalizeChangelogLines(data.changelog),
    };
  } catch {
    return null;
  }
}

async function fetchGitHubReleaseFallback(): Promise<AppUpdateInfo | null> {
  try {
    const res = await fetchWithTimeout(
      GITHUB_LATEST_RELEASE_URL,
      {
        headers: { Accept: 'application/vnd.github+json' },
        cache: 'no-store',
      },
      8000
    );
    if (!res.ok) return null;

    const data = (await res.json()) as {
      tag_name?: string;
      html_url?: string;
      published_at?: string;
      body?: string;
      assets?: Array<{ name?: string; browser_download_url?: string }>;
    };

    const tag = data.tag_name || '';
    const remoteCode = parseVersionCodeFromTag(tag);
    if (!remoteCode) return null;

    const apkAsset = (data.assets || []).find(
      (a) =>
        typeof a.name === 'string' &&
        a.name.toLowerCase().endsWith('.apk') &&
        a.browser_download_url
    );
    // Only prompt once the signed APK asset is actually uploaded to the release
    if (!apkAsset?.browser_download_url) return null;

    return {
      versionName: tag.replace(/^v/i, ''),
      versionCode: remoteCode,
      apkUrl: apkAsset.browser_download_url,
      githubApkUrl: apkAsset.browser_download_url,
      apkName: apkAsset.name || `Qualiadept-Stream-v${tag.replace(/^v/i, '')}.apk`,
      releaseUrl: data.html_url || 'https://github.com/gdatcu/qualiadept-stream/releases/latest',
      publishedAt: data.published_at,
      changelog: normalizeChangelogLines(data.body),
    };
  } catch {
    return null;
  }
}

export async function checkForAppUpdate(options?: {
  force?: boolean;
}): Promise<AppUpdateInfo | null> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return null;

  try {
    const candidate = (await fetchHosticoManifest()) || (await fetchGitHubReleaseFallback());
    if (!candidate) return null;

    const isNewer =
      APP_VERSION_CODE > 0
        ? candidate.versionCode > APP_VERSION_CODE
        : Boolean(options?.force);
    if (!isNewer) return null;

    if (!options?.force && isDismissedRecently(candidate.versionCode)) {
      return null;
    }

    return candidate;
  } catch {
    return null;
  }
}

export function openApkDownload(info: AppUpdateInfo, useGithubMirror = false): void {
  const targetUrl =
    useGithubMirror && info.githubApkUrl ? info.githubApkUrl : info.apkUrl;
  if (!targetUrl) return;
  // Opening the direct .apk URL launches Android's system browser / Download Manager
  // which handles "Install unknown apps" and triggers the in-place APK Update prompt.
  const opened = window.open(targetUrl, '_blank', 'noopener,noreferrer');
  if (!opened) {
    const a = document.createElement('a');
    a.href = targetUrl;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }
}
