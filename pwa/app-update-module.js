/**
 * =========================================================================
 * MODUL DISTRIBUSI APK GITHUB & PEMBARUAN OTOMATIS (PWA + ANDROID WEBVIEW)
 * Departemen Pendidikan - YPM Al-Rifa'ie 2
 * =========================================================================
 * 1. Saat dibuka di browser/PWA (bukan APK Android), menampilkan notifikasi
 *    elegan "Unduh APK Android" yang mengarah ke link GitHub Releases.
 * 2. Mendeteksi pembaruan otomatis lewat Service Worker (updatefound/waiting)
 *    maupun pengecekan version.json / GitHub Releases API secara berkala,
 *    lalu memunculkan notifikasi "Pembaruan Tersedia" agar pengguna cukup
 *    menekan "Perbarui Sekarang" tanpa perlu mengunduh ulang APK.
 * 3. Pengaturan link GitHub & versi disimpan terpusat di Admin Settings
 *    (tersinkron ke server melalui updateAppSettings) & localStorage.
 */
(function (global) {
  'use strict';

  const LOCAL_META = {
    appVersion: '1.0.0',
    webVersion: '2026.12.30.2',
    buildNumber: 33
  };

  const CFG_KEY = 'alrifaie_update_config_v1';
  const APK_DISMISS_KEY = 'alrifaie_apk_prompt_dismissed_at_v1';
  const UPDATE_DISMISS_KEY = 'alrifaie_update_prompt_dismissed_ver_v1';
  const LAST_CHECK_KEY = 'alrifaie_last_update_check_at_v1';
  const DISMISS_COOLDOWN_MS = 24 * 60 * 60 * 1000; // 24 jam
  const CHECK_INTERVAL_MS = 15 * 60 * 1000; // 15 menit

  const DEFAULT_CONFIG = {
    githubRepoUrl: '',
    apkDownloadUrl: '',
    remoteVersionUrl: '',
    latestWebVersion: LOCAL_META.webVersion,
    latestAppVersion: LOCAL_META.appVersion,
    changelog: '',
    promptApkOnPwa: true,
    autoCheckUpdates: true
  };

  let swRegistration = null;
  let waitingWorker = null;
  let isReloadingForUpdate = false;
  let activeCheckPromise = null;
  let latestRemoteInfo = null;
  let deferredInstallPrompt = null;

  function escHtml(v) {
    return String(v == null ? '' : v)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function sanitizeHttpsUrl(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    try {
      const u = new URL(s);
      if (u.protocol !== 'https:') return '';
      return u.toString();
    } catch (e) {
      return '';
    }
  }

  function isAndroidNativeApp() {
    try {
      if (global.AndroidBridge) return true;
      const ua = String((navigator && navigator.userAgent) || '');
      return /;\s*wv\)/i.test(ua);
    } catch (e) {
      return false;
    }
  }

  function isAndroidDevice() {
    try {
      return /android/i.test(String((navigator && navigator.userAgent) || ''));
    } catch (e) {
      return false;
    }
  }

  function getInstalledApkVersion() {
    try {
      if (global.AndroidBridge && typeof global.AndroidBridge.getAppVersionName === 'function') {
        const v = String(global.AndroidBridge.getAppVersionName() || '').trim();
        if (v) return v;
      }
    } catch (e) {}
    return LOCAL_META.appVersion;
  }

  function getInstalledApkCode() {
    try {
      if (global.AndroidBridge && typeof global.AndroidBridge.getAppVersionCode === 'function') {
        const c = parseInt(global.AndroidBridge.getAppVersionCode(), 10);
        if (!isNaN(c) && c > 0) return c;
      }
    } catch (e) {}
    return 1;
  }

  function loadConfig() {
    let parsed = {};
    try {
      const raw = localStorage.getItem(CFG_KEY);
      if (raw) parsed = JSON.parse(raw) || {};
    } catch (e) {}
    return {
      githubRepoUrl: sanitizeHttpsUrl(parsed.githubRepoUrl),
      apkDownloadUrl: sanitizeHttpsUrl(parsed.apkDownloadUrl),
      remoteVersionUrl: sanitizeHttpsUrl(parsed.remoteVersionUrl),
      latestWebVersion: String(parsed.latestWebVersion || LOCAL_META.webVersion).trim(),
      latestAppVersion: String(parsed.latestAppVersion || LOCAL_META.appVersion).trim(),
      changelog: String(parsed.changelog || '').trim(),
      promptApkOnPwa: typeof parsed.promptApkOnPwa === 'boolean' ? parsed.promptApkOnPwa : DEFAULT_CONFIG.promptApkOnPwa,
      autoCheckUpdates: typeof parsed.autoCheckUpdates === 'boolean' ? parsed.autoCheckUpdates : DEFAULT_CONFIG.autoCheckUpdates
    };
  }

  function saveConfigLocal(cfg) {
    const clean = {
      githubRepoUrl: sanitizeHttpsUrl(cfg.githubRepoUrl),
      apkDownloadUrl: sanitizeHttpsUrl(cfg.apkDownloadUrl),
      remoteVersionUrl: sanitizeHttpsUrl(cfg.remoteVersionUrl),
      latestWebVersion: String(cfg.latestWebVersion || LOCAL_META.webVersion).trim().slice(0, 40),
      latestAppVersion: String(cfg.latestAppVersion || LOCAL_META.appVersion).trim().slice(0, 40),
      changelog: String(cfg.changelog || '').trim().slice(0, 280),
      promptApkOnPwa: Boolean(cfg.promptApkOnPwa),
      autoCheckUpdates: Boolean(cfg.autoCheckUpdates)
    };
    try {
      localStorage.setItem(CFG_KEY, JSON.stringify(clean));
    } catch (e) {}
    return clean;
  }

  function parseRepoOwnerAndName(repoUrl) {
    const safe = sanitizeHttpsUrl(repoUrl);
    if (!safe) return null;
    try {
      const u = new URL(safe);
      if (u.hostname.toLowerCase() !== 'github.com') return null;
      const parts = u.pathname.replace(/^\/+|\/+$/g, '').split('/');
      if (parts.length < 2) return null;
      const owner = parts[0].trim();
      const repo = parts[1].replace(/\.git$/i, '').trim();
      if (!owner || !repo) return null;
      return { owner, repo };
    } catch (e) {
      return null;
    }
  }

  function deriveApkUrl(cfg, remote) {
    if (remote && sanitizeHttpsUrl(remote.apkDownloadUrl)) return sanitizeHttpsUrl(remote.apkDownloadUrl);
    if (remote && sanitizeHttpsUrl(remote.githubReleaseUrl)) return sanitizeHttpsUrl(remote.githubReleaseUrl);
    if (sanitizeHttpsUrl(cfg.apkDownloadUrl)) return sanitizeHttpsUrl(cfg.apkDownloadUrl);
    const parsed = parseRepoOwnerAndName(cfg.githubRepoUrl);
    if (parsed) return `https://github.com/${parsed.owner}/${parsed.repo}/releases/latest`;
    return sanitizeHttpsUrl(cfg.githubRepoUrl);
  }

  function deriveVersionCheckUrl(cfg) {
    if (sanitizeHttpsUrl(cfg.remoteVersionUrl)) return sanitizeHttpsUrl(cfg.remoteVersionUrl);
    const parsed = parseRepoOwnerAndName(cfg.githubRepoUrl);
    if (parsed) {
      return `https://raw.githubusercontent.com/${parsed.owner}/${parsed.repo}/main/pwa/version.json`;
    }
    return '';
  }

  function compareDotVersion(a, b) {
    const cleanA = String(a || '').replace(/^v/i, '').trim();
    const cleanB = String(b || '').replace(/^v/i, '').trim();
    if (!cleanA && !cleanB) return 0;
    if (cleanA === cleanB) return 0;
    const pa = cleanA.split(/[^0-9]+/).filter(Boolean).map(n => parseInt(n, 10) || 0);
    const pb = cleanB.split(/[^0-9]+/).filter(Boolean).map(n => parseInt(n, 10) || 0);
    const len = Math.max(pa.length, pb.length);
    for (let i = 0; i < len; i++) {
      const na = pa[i] || 0;
      const nb = pb[i] || 0;
      if (na > nb) return 1;
      if (na < nb) return -1;
    }
    return 0;
  }

  function openExternalSafe(url) {
    const safe = sanitizeHttpsUrl(url);
    if (!safe) return false;
    if (global.AndroidBridge && typeof global.AndroidBridge.openExternalUrl === 'function') {
      global.AndroidBridge.openExternalUrl(safe);
      return true;
    }
    global.open(safe, '_blank', 'noopener,noreferrer');
    return true;
  }

  function getToastHost() {
    let host = document.getElementById('appUpdateToastHost');
    if (!host) {
      host = document.createElement('div');
      host.id = 'appUpdateToastHost';
      host.className = 'no-print';
      host.setAttribute('aria-live', 'polite');
      document.body.appendChild(host);
    }
    return host;
  }

  function hideBannerById(id) {
    const el = document.getElementById(id);
    if (!el) return;
    el.classList.remove('upd-card-visible');
    setTimeout(() => {
      try { el.remove(); } catch (e) {}
    }, 260);
  }

  function showApkDownloadBanner(opts) {
    const forcePreview = Boolean(opts && opts.preview);
    const cfg = loadConfig();
    const targetUrl = sanitizeHttpsUrl((opts && opts.url) || deriveApkUrl(cfg, latestRemoteInfo));
    const versionLabel = String((opts && opts.version) || (latestRemoteInfo && latestRemoteInfo.appVersion) || cfg.latestAppVersion || LOCAL_META.appVersion).trim();
    const isNativeApkUpdate = Boolean(opts && opts.isNativeUpdate);

    if (!forcePreview && !targetUrl) {
      // Hanya tampilkan hint konfigurasi ke Admin bila URL GitHub belum diisi
      if (global.session && global.session.role === 'admin' && !isAndroidNativeApp()) {
        renderBannerCard({
          id: 'apkPromptBanner',
          tone: 'github',
          badge: 'Setup GitHub APK',
          title: 'Atur Link Unduh APK Android',
          desc: 'Tempel link GitHub Releases Anda di Setelan Sistem agar notifikasi unduh APK aktif otomatis untuk pengguna PWA.',
          primaryLabel: 'Buka Setelan',
          primaryIcon: 'fa-solid fa-gear',
          onPrimary: () => {
            hideBannerById('apkPromptBanner');
            if (typeof global.switchTab === 'function') global.switchTab('admin');
            setTimeout(() => {
              if (global.AlRifaieAdminSettings && typeof global.AlRifaieAdminSettings.switchAdminCategory === 'function') {
                global.AlRifaieAdminSettings.switchAdminCategory('sistem');
              }
              const inp = document.getElementById('updGithubRepoUrl');
              if (inp) inp.scrollIntoView({ behavior: 'smooth', block: 'center' });
            }, 180);
          },
          secondaryLabel: 'Nanti',
          onSecondary: () => {
            try { localStorage.setItem(APK_DISMISS_KEY, String(Date.now())); } catch (e) {}
            hideBannerById('apkPromptBanner');
          }
        });
      }
      return;
    }

    const finalUrl = targetUrl || 'https://github.com';
    renderBannerCard({
      id: 'apkPromptBanner',
      tone: 'github',
      badge: isNativeApkUpdate ? `APK v${versionLabel} Baru` : `Android APK v${versionLabel}`,
      title: isNativeApkUpdate
        ? 'Versi APK Android Terbaru Tersedia'
        : 'Gunakan Versi APK Android Lebih Nyaman',
      desc: isNativeApkUpdate
        ? 'Tersedia pembaruan shell aplikasi Android di GitHub Releases (fitur NFC & notifikasi latar).'
        : 'Akses absensi NFC/QR lebih cepat, simpan offline penuh, dan notifikasi langsung via aplikasi Android.',
      primaryLabel: targetUrl ? 'Unduh APK (GitHub)' : 'Atur Link Dulu',
      primaryIcon: targetUrl ? 'fa-brands fa-github' : 'fa-solid fa-link',
      onPrimary: () => {
        if (targetUrl) {
          openExternalSafe(finalUrl);
        } else if (typeof global.switchTab === 'function') {
          global.switchTab('admin');
        }
        hideBannerById('apkPromptBanner');
      },
      secondaryLabel: 'Nanti Saja',
      onSecondary: () => {
        if (!forcePreview) {
          try { localStorage.setItem(APK_DISMISS_KEY, String(Date.now())); } catch (e) {}
        }
        hideBannerById('apkPromptBanner');
      }
    });
  }

  function showWebUpdateBanner(opts) {
    const versionLabel = String((opts && opts.webVersion) || '').trim();
    const changelog = String((opts && opts.changelog) || '').trim();
    const forcePreview = Boolean(opts && opts.preview);

    renderBannerCard({
      id: 'webUpdateBanner',
      tone: 'update',
      badge: versionLabel ? `Update v${versionLabel}` : 'Pembaruan Baru',
      title: 'Pembaruan Aplikasi Tersedia',
      desc: changelog || 'Versi terbaru sudah siap diterapkan otomatis tanpa perlu mengunduh ulang APK.',
      primaryLabel: 'Perbarui Sekarang',
      primaryIcon: 'fa-solid fa-rotate',
      onPrimary: () => {
        if (forcePreview) {
          hideBannerById('webUpdateBanner');
          if (global.AppNotify) global.AppNotify.success('Pratinjau Selesai', 'Notifikasi pembaruan otomatis berjalan normal.');
          return;
        }
        applyWebUpdateNow(versionLabel);
      },
      secondaryLabel: 'Nanti',
      onSecondary: () => {
        if (!forcePreview && versionLabel) {
          try { localStorage.setItem(UPDATE_DISMISS_KEY, versionLabel); } catch (e) {}
        }
        hideBannerById('webUpdateBanner');
      }
    });
  }

  function renderBannerCard(cfg) {
    const host = getToastHost();
    const existing = document.getElementById(cfg.id);
    if (existing) existing.remove();

    const isGithub = cfg.tone === 'github';
    const card = document.createElement('div');
    card.id = cfg.id;
    card.className = 'upd-floating-card pointer-events-auto rounded-2xl border shadow-2xl backdrop-blur-xl p-3.5 transition-all ' +
      (isGithub
        ? 'bg-slate-900/95 dark:bg-slate-900/95 text-white border-indigo-400/35'
        : 'bg-white/95 dark:bg-slate-900/95 text-slate-900 dark:text-white border-emerald-400/60 dark:border-emerald-700/70');

    const iconHtml = isGithub
      ? `<div class="w-10 h-10 rounded-xl bg-gradient-to-br from-indigo-500 to-emerald-500 text-white flex items-center justify-center shrink-0 shadow-sm"><i class="fa-brands fa-android text-lg"></i></div>`
      : `<div class="w-10 h-10 rounded-xl bg-gradient-to-br from-emerald-500 to-teal-600 text-white flex items-center justify-center shrink-0 shadow-sm"><i class="fa-solid fa-sparkles text-base"></i></div>`;

    const badgeCls = isGithub
      ? 'bg-indigo-500/25 text-indigo-200 border border-indigo-400/30'
      : 'bg-emerald-100 dark:bg-emerald-950/70 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800/70';

    const descCls = isGithub ? 'text-slate-300' : 'text-slate-600 dark:text-slate-300';
    const secBtnCls = isGithub
      ? 'bg-white/10 hover:bg-white/15 text-slate-200'
      : 'bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200';
    const priBtnCls = isGithub
      ? 'bg-gradient-to-r from-indigo-500 to-emerald-500 hover:brightness-110 text-white shadow-md'
      : 'bg-emerald-600 hover:bg-emerald-700 text-white shadow-md';

    card.innerHTML = `
      <div class="flex items-start gap-3">
        ${iconHtml}
        <div class="min-w-0 flex-1 space-y-1">
          <div class="flex items-center justify-between gap-2">
            <span class="inline-flex items-center px-2 py-0.5 rounded-full text-[9.5px] font-extrabold uppercase tracking-wide ${badgeCls}">${escHtml(cfg.badge)}</span>
            <button type="button" data-upd-close aria-label="Tutup notifikasi" class="w-7 h-7 -mr-1 -mt-1 rounded-lg flex items-center justify-center opacity-70 hover:opacity-100 transition-opacity">
              <i class="fa-solid fa-xmark text-xs"></i>
            </button>
          </div>
          <h4 class="text-xs sm:text-[13px] font-extrabold leading-snug">${escHtml(cfg.title)}</h4>
          <p class="text-[11px] leading-relaxed ${descCls}">${escHtml(cfg.desc)}</p>
          <div class="flex items-center gap-2 pt-1.5">
            <button type="button" data-upd-primary class="min-h-[38px] px-3.5 py-2 rounded-xl text-[11px] font-extrabold inline-flex items-center justify-center gap-1.5 active:scale-95 transition-all flex-1 ${priBtnCls}">
              <i class="${escHtml(cfg.primaryIcon || 'fa-solid fa-check')}"></i>
              <span>${escHtml(cfg.primaryLabel)}</span>
            </button>
            <button type="button" data-upd-secondary class="min-h-[38px] px-3 py-2 rounded-xl text-[11px] font-bold active:scale-95 transition-all shrink-0 ${secBtnCls}">
              ${escHtml(cfg.secondaryLabel || 'Nanti')}
            </button>
          </div>
        </div>
      </div>
    `;

    card.querySelector('[data-upd-close]')?.addEventListener('click', () => {
      if (typeof cfg.onSecondary === 'function') cfg.onSecondary();
      else hideBannerById(cfg.id);
    });
    card.querySelector('[data-upd-secondary]')?.addEventListener('click', () => {
      if (typeof cfg.onSecondary === 'function') cfg.onSecondary();
      else hideBannerById(cfg.id);
    });
    card.querySelector('[data-upd-primary]')?.addEventListener('click', () => {
      if (typeof cfg.onPrimary === 'function') cfg.onPrimary();
    });

    host.appendChild(card);
    requestAnimationFrame(() => card.classList.add('upd-card-visible'));
  }

  async function applyWebUpdateNow(targetVersion) {
    hideBannerById('webUpdateBanner');
    if (global.AppNotify) {
      global.AppNotify.loading('Menerapkan pembaruan terbaru...');
    }
    try {
      if (targetVersion) {
        localStorage.removeItem(UPDATE_DISMISS_KEY);
      }
      // Bersihkan cache aset lama (tidak menyentuh localStorage / antrean offline!)
      if ('caches' in global) {
        const keys = await caches.keys();
        await Promise.all(keys.map(k => caches.delete(k)));
      }
    } catch (e) {}

    if (waitingWorker) {
      try {
        waitingWorker.postMessage({ type: 'SKIP_WAITING' });
      } catch (e) {}
      setTimeout(() => {
        if (!isReloadingForUpdate) {
          isReloadingForUpdate = true;
          global.location.reload();
        }
      }, 1200);
      return;
    }

    if (global.AndroidBridge && typeof global.AndroidBridge.clearWebCacheAndReload === 'function') {
      global.AndroidBridge.clearWebCacheAndReload();
      return;
    }

    if (swRegistration && typeof swRegistration.update === 'function') {
      try { await swRegistration.update(); } catch (e) {}
    }
    global.location.reload();
  }

  function attachServiceWorker(reg) {
    if (!reg) return;
    swRegistration = reg;

    if (reg.waiting && navigator.serviceWorker.controller) {
      waitingWorker = reg.waiting;
      showWebUpdateBanner({
        webVersion: latestRemoteInfo && latestRemoteInfo.webVersion ? latestRemoteInfo.webVersion : '',
        changelog: (latestRemoteInfo && latestRemoteInfo.changelog) || 'Pembaruan sistem sudah siap diaktifkan tanpa mengunduh ulang APK.'
      });
    }

    reg.addEventListener('updatefound', () => {
      const installing = reg.installing;
      if (!installing) return;
      installing.addEventListener('statechange', () => {
        if (installing.state === 'installed' && navigator.serviceWorker.controller) {
          waitingWorker = installing;
          showWebUpdateBanner({
            webVersion: latestRemoteInfo && latestRemoteInfo.webVersion ? latestRemoteInfo.webVersion : '',
            changelog: (latestRemoteInfo && latestRemoteInfo.changelog) || 'Versi terbaru sudah selesai diunduh otomatis. Ketuk perbarui untuk memuat perubahan.'
          });
        }
      });
    });

    if (!global.__alrifaieSwControllerBound) {
      global.__alrifaieSwControllerBound = true;
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (isReloadingForUpdate) return;
        isReloadingForUpdate = true;
        global.location.reload();
      });
    }
  }

  async function fetchJsonNoStore(url, timeoutMs) {
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs || 6000) : null;
    try {
      const sep = url.includes('?') ? '&' : '?';
      const resp = await fetch(`${url}${sep}_t=${Date.now()}`, {
        cache: 'no-store',
        signal: ctrl ? ctrl.signal : undefined
      });
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      return await resp.json();
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function fetchLatestFromGitHubApi(repoUrl) {
    const parsed = parseRepoOwnerAndName(repoUrl);
    if (!parsed) return null;
    try {
      const apiUrl = `https://api.github.com/repos/${parsed.owner}/${parsed.repo}/releases/latest`;
      const data = await fetchJsonNoStore(apiUrl, 6000);
      if (!data || !data.tag_name) return null;
      const assets = Array.isArray(data.assets) ? data.assets : [];
      const apkAsset = assets.find(a => a && typeof a.name === 'string' && /\.apk$/i.test(a.name));
      return {
        appVersion: String(data.tag_name).replace(/^v/i, '').trim(),
        webVersion: '',
        buildNumber: 0,
        changelog: String(data.name || data.body || '').trim().slice(0, 220),
        githubReleaseUrl: sanitizeHttpsUrl(data.html_url),
        apkDownloadUrl: sanitizeHttpsUrl(apkAsset ? apkAsset.browser_download_url : data.html_url)
      };
    } catch (e) {
      return null;
    }
  }

  async function checkForUpdates(opts) {
    const manual = Boolean(opts && opts.manual);
    if (!manual && !navigator.onLine) return { checked: false, reason: 'offline' };

    const cfg = loadConfig();
    if (!manual && !cfg.autoCheckUpdates) return { checked: false, reason: 'disabled' };

    if (!manual) {
      try {
        const last = parseInt(localStorage.getItem(LAST_CHECK_KEY) || '0', 10) || 0;
        if (Date.now() - last < CHECK_INTERVAL_MS) return { checked: false, reason: 'throttled' };
      } catch (e) {}
    }

    if (activeCheckPromise) return activeCheckPromise;

    activeCheckPromise = (async () => {
      try {
        localStorage.setItem(LAST_CHECK_KEY, String(Date.now()));
      } catch (e) {}

      let remote = null;

      // 1. Cek remote version.json (GitHub Pages / raw GitHub) bila diisi
      const remoteUrl = deriveVersionCheckUrl(cfg);
      if (remoteUrl) {
        try {
          remote = await fetchJsonNoStore(remoteUrl, 6500);
        } catch (e) {}
      }

      // 2. Fallback: cek ./version.json lokal (untuk PWA yang di-hosting)
      if (!remote && !isAndroidNativeApp()) {
        try {
          remote = await fetchJsonNoStore('./version.json', 4500);
        } catch (e) {}
      }

      // 3. Cek rilis APK terbaru dari GitHub Releases API bila repo GitHub diisi
      const ghRelease = cfg.githubRepoUrl ? await fetchLatestFromGitHubApi(cfg.githubRepoUrl) : null;
      if (ghRelease) {
        if (!remote) {
          remote = ghRelease;
        } else {
          if (!remote.apkDownloadUrl && ghRelease.apkDownloadUrl) remote.apkDownloadUrl = ghRelease.apkDownloadUrl;
          if (!remote.githubReleaseUrl && ghRelease.githubReleaseUrl) remote.githubReleaseUrl = ghRelease.githubReleaseUrl;
          if (ghRelease.appVersion && compareDotVersion(ghRelease.appVersion, remote.appVersion || LOCAL_META.appVersion) > 0) {
            remote.appVersion = ghRelease.appVersion;
          }
          if (!remote.changelog && ghRelease.changelog) remote.changelog = ghRelease.changelog;
        }
      }

      // Trigger SW background check pada browser PWA
      if (swRegistration && typeof swRegistration.update === 'function') {
        swRegistration.update().catch(() => {});
      }

      latestRemoteInfo = remote;

      const remoteWebVer = String((remote && remote.webVersion) || cfg.latestWebVersion || '').trim();
      const remoteBuild = Number((remote && remote.buildNumber) || 0) || 0;
      const remoteAppVer = String((remote && remote.appVersion) || cfg.latestAppVersion || '').trim();
      const installedAppVer = getInstalledApkVersion();

      const hasWebUpdate =
        (remoteBuild > LOCAL_META.buildNumber) ||
        (Boolean(remoteWebVer) && compareDotVersion(remoteWebVer, LOCAL_META.webVersion) > 0);
      const hasApkUpdate =
        Boolean(remoteAppVer) && compareDotVersion(remoteAppVer, installedAppVer) > 0;

      const dismissedWebVer = (() => {
        try { return localStorage.getItem(UPDATE_DISMISS_KEY) || ''; } catch (e) { return ''; }
      })();

      if (hasWebUpdate && (manual || dismissedWebVer !== remoteWebVer)) {
        showWebUpdateBanner({
          webVersion: remoteWebVer || String(remoteBuild),
          changelog: (remote && remote.changelog) || cfg.changelog
        });
      } else if (hasApkUpdate && isAndroidNativeApp() && deriveApkUrl(cfg, remote)) {
        showApkDownloadBanner({
          isNativeUpdate: true,
          version: remoteAppVer,
          url: deriveApkUrl(cfg, remote)
        });
      } else if (manual && global.AppNotify) {
        global.AppNotify.success(
          'Sudah Versi Terbaru',
          `Aplikasi berjalan di versi web ${LOCAL_META.webVersion} (APK v${installedAppVer}).`
        );
      }

      renderStatusSummary();
      return {
        checked: true,
        hasWebUpdate,
        hasApkUpdate,
        remote
      };
    })().finally(() => {
      activeCheckPromise = null;
    });

    return activeCheckPromise;
  }

  function maybeShowInitialPwaApkPrompt() {
    if (isAndroidNativeApp()) return;
    const cfg = loadConfig();
    if (!cfg.promptApkOnPwa) return;
    try {
      const dismissedAt = parseInt(localStorage.getItem(APK_DISMISS_KEY) || '0', 10) || 0;
      if (dismissedAt && (Date.now() - dismissedAt < DISMISS_COOLDOWN_MS)) return;
    } catch (e) {}

    // Prioritaskan di perangkat Android / mobile browser, tapi tetap hormati jika URL sudah diset di desktop PWA
    const hasLink = Boolean(deriveApkUrl(cfg, latestRemoteInfo));
    if (!hasLink && !(global.session && global.session.role === 'admin')) return;
    if (isAndroidDevice() || hasLink) {
      showApkDownloadBanner({
        url: deriveApkUrl(cfg, latestRemoteInfo),
        version: (latestRemoteInfo && latestRemoteInfo.appVersion) || cfg.latestAppVersion
      });
    }
  }

  function renderStatusSummary() {
    const el = document.getElementById('updStatusBadge');
    if (!el) return;
    const modeLabel = isAndroidNativeApp() ? `APK Android v${getInstalledApkVersion()}` : 'Versi PWA Browser';
    el.innerText = `${modeLabel} • Web ${LOCAL_META.webVersion} (Build ${LOCAL_META.buildNumber})`;
  }

  function populateAdminForm() {
    const cfg = loadConfig();
    const setVal = (id, val) => { const el = document.getElementById(id); if (el) el.value = val || ''; };
    const setChk = (id, val) => { const el = document.getElementById(id); if (el) el.checked = Boolean(val); };
    setVal('updGithubRepoUrl', cfg.githubRepoUrl);
    setVal('updApkDownloadUrl', cfg.apkDownloadUrl);
    setVal('updRemoteVersionUrl', cfg.remoteVersionUrl);
    setVal('updLatestWebVersion', cfg.latestWebVersion);
    setVal('updLatestAppVersion', cfg.latestAppVersion);
    setVal('updChangelogText', cfg.changelog);
    setChk('updPromptApkOnPwa', cfg.promptApkOnPwa);
    setChk('updAutoCheckUpdates', cfg.autoCheckUpdates);
    renderStatusSummary();
  }

  function saveAdminUpdateConfig(e) {
    if (e && typeof e.preventDefault === 'function') e.preventDefault();
    const getVal = id => (document.getElementById(id)?.value || '').trim();
    const getChk = id => Boolean(document.getElementById(id)?.checked);

    const rawRepo = getVal('updGithubRepoUrl');
    const rawApk = getVal('updApkDownloadUrl');
    const rawVer = getVal('updRemoteVersionUrl');

    if ((rawRepo && !sanitizeHttpsUrl(rawRepo)) || (rawApk && !sanitizeHttpsUrl(rawApk)) || (rawVer && !sanitizeHttpsUrl(rawVer))) {
      if (global.AppNotify) {
        global.AppNotify.warning('URL Tidak Valid', 'Gunakan link lengkap yang diawali https:// (mis. https://github.com/...).');
      }
      return;
    }

    const saved = saveConfigLocal({
      githubRepoUrl: rawRepo,
      apkDownloadUrl: rawApk,
      remoteVersionUrl: rawVer,
      latestWebVersion: getVal('updLatestWebVersion') || LOCAL_META.webVersion,
      latestAppVersion: getVal('updLatestAppVersion') || LOCAL_META.appVersion,
      changelog: getVal('updChangelogText'),
      promptApkOnPwa: getChk('updPromptApkOnPwa'),
      autoCheckUpdates: getChk('updAutoCheckUpdates')
    });

    if (global.appSettings && typeof global.appSettings === 'object') {
      global.appSettings.updateConfig = saved;
    }

    // Reset cooldown agar perubahan link langsung dapat diuji
    try { localStorage.removeItem(APK_DISMISS_KEY); } catch (e2) {}

    if (global.google && global.google.script && global.google.script.run && typeof global.google.script.run.updateAppSettings === 'function') {
      if (global.AppNotify) global.AppNotify.loading('Menyimpan pengaturan pembaruan...');
      const payload = Object.assign({}, global.appSettings || {}, {
        appName: (global.appSettings && global.appSettings.appName) || document.getElementById('setAppName')?.value || 'Departemen Pendidikan',
        updateConfig: saved
      });
      global.google.script.run
        .withSuccessHandler(() => {
          if (global.AppNotify) global.AppNotify.success('Tersimpan', 'Link APK GitHub & setelan pembaruan otomatis berhasil disinkronkan.');
        })
        .withFailureHandler(() => {
          if (global.AppNotify) global.AppNotify.info('Tersimpan Lokal', 'Setelan tersimpan di perangkat ini (sinkron server menyusul).');
        })
        .updateAppSettings(payload);
    } else if (global.AppNotify) {
      global.AppNotify.success('Tersimpan', 'Link APK GitHub & setelan pembaruan otomatis berhasil disimpan.');
    }
  }

  function onSettingsFromServer(settingsObj) {
    if (!settingsObj || typeof settingsObj !== 'object') return;
    if (settingsObj.updateConfig && typeof settingsObj.updateConfig === 'object') {
      saveConfigLocal(settingsObj.updateConfig);
      populateAdminForm();
    }
  }

  function previewApkNotification() {
    showApkDownloadBanner({ preview: true });
  }

  function previewUpdateNotification() {
    const cfg = loadConfig();
    showWebUpdateBanner({
      preview: true,
      webVersion: cfg.latestWebVersion || '2026.12.31.1',
      changelog: cfg.changelog || 'Contoh notifikasi pembaruan otomatis tanpa perlu mengunduh ulang APK.'
    });
  }

  function triggerManualInstallOrApk() {
    const cfg = loadConfig();
    const apkUrl = deriveApkUrl(cfg, latestRemoteInfo);
    if (apkUrl) {
      openExternalSafe(apkUrl);
      return;
    }
    if (deferredInstallPrompt) {
      deferredInstallPrompt.prompt();
      deferredInstallPrompt.userChoice.finally(() => { deferredInstallPrompt = null; });
    }
  }

  // Simpan event PWA install jika browser mendukung
  global.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredInstallPrompt = e;
  });

  // Cek otomatis saat aplikasi kembali aktif / online
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      checkForUpdates({ manual: false });
    }
  });
  global.addEventListener('online', () => {
    checkForUpdates({ manual: false });
  });

  global.AlRifaieUpdate = {
    LOCAL_META,
    loadConfig,
    attachServiceWorker,
    checkForUpdates,
    applyWebUpdateNow,
    populateAdminForm,
    saveAdminUpdateConfig,
    onSettingsFromServer,
    previewApkNotification,
    previewUpdateNotification,
    triggerManualInstallOrApk,
    maybeShowInitialPwaApkPrompt
  };

  setTimeout(() => {
    populateAdminForm();
    checkForUpdates({ manual: false }).finally(() => {
      maybeShowInitialPwaApkPrompt();
    });
  }, 1800);
})(window);
