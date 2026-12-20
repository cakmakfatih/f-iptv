export function isLegacyTvUserAgent(userAgent: string): boolean {
  const match = /\b(?:Chrome|Chromium)\/(\d+)\./.exec(userAgent);
  return match !== null && Number(match[1]) > 0 && Number(match[1]) <= 70;
}

const TV_BROWSER_RE = /\b(?:VIDAA|Odin|Cobalt|Tizen|Web0S|webOS|SmartTV|SmartTvA|HbbTV|NetCast|Viera|BRAVIA)\b/i;

export function isTvBrowserUserAgent(userAgent: string): boolean {
  return isLegacyTvUserAgent(userAgent) || TV_BROWSER_RE.test(userAgent);
}

export const isLegacyTv = typeof navigator !== 'undefined' && isLegacyTvUserAgent(navigator.userAgent);
export const isTvBrowser = typeof navigator !== 'undefined' && isTvBrowserUserAgent(navigator.userAgent);
