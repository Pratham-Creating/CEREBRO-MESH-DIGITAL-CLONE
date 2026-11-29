const EXACT_APP_MAP = new Map([
  ['com.microsoft.vscode', 'vscode'],
  ['code-oss', 'vscode'],
  ['code-url-handler', 'vscode'],
  ['visual studio code', 'vscode'],
  ['code.exe', 'vscode'],
  ['code', 'vscode'],
  ['org.mozilla.firefox', 'firefox'],
  ['firefox-esr', 'firefox'],
  ['firefox.exe', 'firefox'],
  ['firefox', 'firefox'],
  ['google-chrome', 'chrome'],
  ['com.google.chrome', 'chrome'],
  ['chrome.exe', 'chrome'],
  ['chromium', 'chromium'],
  ['brave-browser', 'brave'],
  ['msedge.exe', 'edge'],
  ['microsoft-edge', 'edge'],
  ['org.keepassxc.keepassxc', 'keepassxc'],
  ['keepassxc', 'keepassxc'],
  ['keepass.exe', 'keepass'],
  ['com.mitchellh.ghostty', 'ghostty'],
  ['org.wezfurlong.wezterm', 'wezterm'],
  ['wezterm-gui', 'wezterm'],
  ['org.gnome.nautilus', 'nautilus'],
  ['org.kde.dolphin', 'dolphin'],
  ['com.discordapp.discord', 'discord'],
  ['com.slack.slack', 'slack'],
  ['com.spotify.client', 'spotify'],
  ['windows terminal', 'terminal'],
  ['windowsterminal.exe', 'terminal'],
  ['wt.exe', 'terminal'],
  ['powershell.exe', 'powershell'],
]);

/**
 * Normalize OS window class / app_id / executable names (e.g. "com.microsoft.VSCode", "Code.exe")
 * into clean, concise human-readable application names (e.g. "vscode").
 */
export function normalizeAppName(rawAppName, processName = null) {
  const candidate = String(rawAppName || processName || '').trim();
  if (!candidate) return null;

  const lower = candidate.toLowerCase();
  if (EXACT_APP_MAP.has(lower)) {
    return EXACT_APP_MAP.get(lower);
  }

  // Strip reverse-DNS bundle/desktop prefixes like "org.gnome.TextEditor" or "io.github.foo.Bar"
  if (/^(com|org|net|io|dev|app|me|uk|de|fr)\.[a-z0-9_-]+(\.[a-z0-9_-]+)+$/i.test(candidate)) {
    const tail = candidate.split('.').pop();
    const tailLower = tail.toLowerCase();
    return EXACT_APP_MAP.get(tailLower) || tailLower;
  }

  // Strip Windows .exe suffix and normalize casing
  const withoutExe = lower.replace(/\.exe$/i, '');
  if (EXACT_APP_MAP.has(withoutExe)) {
    return EXACT_APP_MAP.get(withoutExe);
  }

  return withoutExe;
}
