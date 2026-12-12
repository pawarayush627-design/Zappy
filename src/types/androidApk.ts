export interface AndroidApkConfig {
  enabled: boolean;
  appName: string;
  version: string;
  apkUrl: string;
  fileName: string;
  fileSizeMb: string;
  minAndroid: string;
  releaseNotes: string;
  updatedAtMs?: number;
}

export const DEFAULT_ANDROID_APK_CONFIG: AndroidApkConfig = {
  enabled: false,
  appName: 'ZappyFun Android',
  version: '1.0.0',
  apkUrl: '',
  fileName: 'ZappyFun-v1.0.0.apk',
  fileSizeMb: '',
  minAndroid: 'Android 8.0+',
  releaseNotes:
    'Watch full movies in 4K UHD with instant Vidly playback, synced watchlists, and fast native Android navigation.',
};

/**
 * Validates and normalizes an APK download URL.
 * - Accepts https://, http://, or local /downloads/... paths only (blocks javascript:, data:, etc.)
 * - Automatically converts Google Drive share links and Dropbox links into direct download URLs.
 */
export function normalizeDirectApkDownloadUrl(rawUrl: string): string {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '';

  if (trimmed.startsWith('/downloads/')) {
    return trimmed.replace(/[^a-zA-Z0-9/._-]/g, '');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return '';
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return '';
  }

  const host = parsed.hostname.toLowerCase();

  // Auto-convert Google Drive share links -> direct download link
  if (host === 'drive.google.com') {
    const fileMatch = parsed.pathname.match(/\/file\/d\/([a-zA-Z0-9_-]+)/);
    const idParam = parsed.searchParams.get('id');
    const fileId = fileMatch?.[1] || idParam;
    if (fileId) {
      return `https://drive.google.com/uc?export=download&id=${encodeURIComponent(fileId)}`;
    }
  }

  // Auto-convert Dropbox links (?dl=0 -> ?dl=1)
  if (host.endsWith('dropbox.com')) {
    parsed.searchParams.set('dl', '1');
    return parsed.toString();
  }

  return parsed.toString();
}

export function normalizeAndroidApkConfig(
  raw?: Partial<AndroidApkConfig> | null
): AndroidApkConfig {
  const src = raw && typeof raw === 'object' ? raw : {};
  const cleanUrl = normalizeDirectApkDownloadUrl(String(src.apkUrl || ''));
  const cleanVersion = String(src.version || DEFAULT_ANDROID_APK_CONFIG.version)
    .trim()
    .slice(0, 40);
  const defaultFileName = `ZappyFun-v${cleanVersion.replace(/[^a-zA-Z0-9._-]/g, '') || '1.0.0'}.apk`;
  const rawFileName = String(src.fileName || '').trim();
  const safeFileName = rawFileName
    ? (rawFileName.toLowerCase().endsWith('.apk') ? rawFileName : `${rawFileName}.apk`).slice(0, 120)
    : defaultFileName;

  return {
    enabled: Boolean(src.enabled) && Boolean(cleanUrl),
    appName:
      String(src.appName || DEFAULT_ANDROID_APK_CONFIG.appName)
        .trim()
        .slice(0, 80) || DEFAULT_ANDROID_APK_CONFIG.appName,
    version: cleanVersion || DEFAULT_ANDROID_APK_CONFIG.version,
    apkUrl: cleanUrl,
    fileName: safeFileName,
    fileSizeMb: String(src.fileSizeMb || '').trim().slice(0, 30),
    minAndroid:
      String(src.minAndroid || DEFAULT_ANDROID_APK_CONFIG.minAndroid)
        .trim()
        .slice(0, 40) || DEFAULT_ANDROID_APK_CONFIG.minAndroid,
    releaseNotes: String(
      src.releaseNotes ?? DEFAULT_ANDROID_APK_CONFIG.releaseNotes
    )
      .trim()
      .slice(0, 2000),
    updatedAtMs:
      typeof src.updatedAtMs === 'number' && Number.isFinite(src.updatedAtMs)
        ? src.updatedAtMs
        : undefined,
  };
}
