(function () {
  'use strict';

  const I18N = {
    en: {
      langToggle: 'فارسی',
      navDownloader: 'Downloader',
      navHistory: 'History',
      navPlatforms: 'Platforms',
      navEngines: 'Engines',
      heroTitle: 'Universal Social Media Downloader',
      heroSubtitle:
        'Inspect any public video, audio track, or image gallery link, pick your exact format and quality, and save files cleanly through the same backend powering your Telegram bot.',
      themeLight: 'Light',
      themeDark: 'Dark',
      urlLabel: 'Media or Gallery URL',
      urlPlaceholder: 'https://www.youtube.com/watch?v=... or Instagram, TikTok, X, Pinterest, Vimeo...',
      pasteBtn: 'Paste',
      analyzeBtn: 'Analyze',
      analyzingBtn: 'Analyzing...',
      formatLabel: 'Format',
      formatVideo: 'Video (MP4)',
      formatAudio: 'Audio (MP3)',
      formatGallery: 'Gallery / Album',
      qualityLabel: 'Quality',
      downloadBtn: 'Download',
      downloadingBtn: 'Starting...',
      galleryNote:
        'Gallery mode uses gallery-dl on the server to package supported photo collections into an image or ZIP archive.',
      saveFileBtn: 'Save File',
      retryBtn: 'Retry',
      historyTitle: 'Download History',
      historySubtitle: 'Recent web and oversized Telegram downloads stored temporarily on this server.',
      refreshBtn: 'Refresh',
      clearHistoryBtn: 'Clear History',
      historyEmptyTitle: 'No downloads yet',
      historyEmptyDesc: 'Paste any supported public link above to inspect qualities and start your first download.',
      colItem: 'Media',
      colFormat: 'Format',
      colSize: 'Size',
      colStatus: 'Status',
      colAction: 'Action',
      platformsTitle: 'Supported Platforms',
      platformsSubtitle:
        'Availability depends on public accessibility and the active open-source extractors on your server. DRM-protected or private content is not bypassed.',
      enginesTitle: 'Open-Source Engines & Runtime Status',
      enginesSubtitle: 'Shared backend pipeline powering both this web interface and the connected Telegram bot.',
      colEngine: 'Engine',
      colRole: 'Role',
      colLicense: 'License',
      colEngineStatus: 'Server Status',
      footerNotice:
        'Only download content you have permission to access and save. Powered by open-source tools (yt-dlp, gallery-dl, FFmpeg).',
      footerHealth: 'API Health',
      detectedPrefix: 'Detected:',
      errEmptyUrl: 'Please paste a public http:// or https:// media URL first.',
      errInvalidUrl: 'Enter a valid public http:// or https:// link.',
      errClipboard: 'Clipboard access was blocked by the browser. Press Ctrl+V / Cmd+V in the URL field.',
      statusQueued: 'Queued on server...',
      statusDownloading: 'Downloading media stream...',
      statusProcessing: 'Processing & packaging file...',
      statusCompleted: 'Ready to save',
      statusCompletedAuto: 'Download started — click Save File if needed',
      statusFailed: 'Download failed',
      actionSave: 'Save',
      actionLoad: 'Load',
      expiredLabel: 'Expired',
      galleryOptionLabel: 'Original Gallery / Album (gallery-dl)',
      engineAvailable: 'Active',
      engineUnavailable: 'Not installed in this runtime',
      roleYtDlp: 'Primary video & audio extractor (1000+ sites)',
      roleGalleryDl: 'Image galleries, photo albums, collections',
      roleFfmpeg: 'Audio extraction (MP3), muxing & format conversion',
      roleFallback: 'Built-in HTTP extractor (active when Python service is offline)',
    },
    fa: {
      langToggle: 'English',
      navDownloader: 'دانلودر',
      navHistory: 'تاریخچه',
      navPlatforms: 'پلتفرم‌ها',
      navEngines: 'موتورها',
      heroTitle: 'دانلودر جامع شبکه‌های اجتماعی',
      heroSubtitle:
        'لینک هر ویدیو، موزیک یا گالری عمومی را بررسی کنید، فرمت و کیفیت دلخواه را انتخاب نمایید و فایل را از طریق همان سرور مشترک ربات تلگرام ذخیره کنید.',
      themeLight: 'روشن',
      themeDark: 'تیره',
      urlLabel: 'آدرس لینک مدیا یا گالری',
      urlPlaceholder: 'https://www.youtube.com/watch?v=... یا لینک اینستاگرام، تیک‌تاک، ایکس، پینترست...',
      pasteBtn: 'جای‌گذاری',
      analyzeBtn: 'تحلیل لینک',
      analyzingBtn: 'در حال تحلیل...',
      formatLabel: 'نوع فایل',
      formatVideo: 'ویدیو (MP4)',
      formatAudio: 'صوت (MP3)',
      formatGallery: 'گالری / آلبوم',
      qualityLabel: 'کیفیت خروجی',
      downloadBtn: 'شروع دانلود',
      downloadingBtn: 'در حال ثبت...',
      galleryNote:
        'حالت گالری از gallery-dl روی سرور برای دریافت و فشرده‌سازی آلبوم‌های تصویری پشتیبانی‌شده استفاده می‌کند.',
      saveFileBtn: 'ذخیره فایل',
      retryBtn: 'تلاش مجدد',
      historyTitle: 'تاریخچه دانلودها',
      historySubtitle: 'آخرین دانلودهای وب و فایل‌های حجیم ربات تلگرام که به‌صورت موقت روی سرور ذخیره شده‌اند.',
      refreshBtn: 'بروزرسانی',
      clearHistoryBtn: 'پاک کردن تاریخچه',
      historyEmptyTitle: 'هنوز دانلودی ثبت نشده است',
      historyEmptyDesc: 'یک لینک عمومی معتبر در کادر بالا وارد کنید تا کیفیت‌ها بررسی و دانلود آغاز شود.',
      colItem: 'مدیا',
      colFormat: 'فرمت',
      colSize: 'حجم',
      colStatus: 'وضعیت',
      colAction: 'عملیات',
      platformsTitle: 'پلتفرم‌های پشتیبانی‌شده',
      platformsSubtitle:
        'دسترسی به هر لینک وابسته به عمومی بودن محتوا و موتورهای متن‌باز فعال روی سرور است. محتوای خصوصی یا دارای قفل DRM دور زده نمی‌شود.',
      enginesTitle: 'موتورهای متن‌باز و وضعیت سرور',
      enginesSubtitle: 'زیرساخت دانلود مشترک برای هر دو بخش وب‌سایت و ربات تلگرام.',
      colEngine: 'موتور',
      colRole: 'نقش',
      colLicense: 'لایسنس',
      colEngineStatus: 'وضعیت روی سرور',
      footerNotice:
        'فقط محتوایی را دانلود کنید که مجاز به دسترسی و ذخیره آن هستید. مبتنی بر ابزارهای متن‌باز (yt-dlp، gallery-dl، FFmpeg).',
      footerHealth: 'وضعیت API',
      detectedPrefix: 'پلتفرم تشخیص‌داده‌شده:',
      errEmptyUrl: 'لطفاً ابتدا یک لینک عمومی http یا https وارد کنید.',
      errInvalidUrl: 'آدرس واردشده باید یک لینک معتبر http:// یا https:// باشد.',
      errClipboard: 'مرورگر اجازه خواندن کلیپ‌بورد را نداد. لطفاً با Ctrl+V در کادر بالا جای‌گذاری کنید.',
      statusQueued: 'در صف دانلود سرور...',
      statusDownloading: 'در حال دریافت فایل از مبدا...',
      statusProcessing: 'در حال پردازش و آماده‌سازی فایل...',
      statusCompleted: 'آماده ذخیره',
      statusCompletedAuto: 'دانلود خودکار شروع شد — در صورت نیاز روی ذخیره فایل بزنید',
      statusFailed: 'دانلود ناموفق بود',
      actionSave: 'ذخیره',
      actionLoad: 'بارگذاری',
      expiredLabel: 'منقضی شده',
      galleryOptionLabel: 'گالری / آلبوم کامل با کیفیت اصلی (gallery-dl)',
      engineAvailable: 'فعال',
      engineUnavailable: 'در این محیط نصب نشده (نیازمند VPS / Docker)',
      roleYtDlp: 'موتور اصلی دانلود ویدیو و صوت (بیش از ۱۰۰۰ سایت)',
      roleGalleryDl: 'دانلود گالری‌های تصویر، آلبوم‌ها و مجموعه‌عکس‌ها',
      roleFfmpeg: 'استخراج صوت MP3، ترکیب ویدیو/صوت و تبدیل فرمت',
      roleFallback: 'موتور داخلی HTTP (جایگزین خودکار در صورت خاموش بودن سرویس پایتون)',
    },
  };

  const PLATFORMS = [
    { id: 'youtube', en: 'YouTube', fa: 'یوتیوب', capEn: 'Video · MP3 · Shorts', capFa: 'ویدیو · MP3 · شورتس', test: /(?:youtube\.com|youtu\.be)/i },
    { id: 'instagram', en: 'Instagram', fa: 'اینستاگرام', capEn: 'Reels · Posts · Galleries', capFa: 'ریلز · پست · گالری', test: /instagram\.com/i },
    { id: 'tiktok', en: 'TikTok', fa: 'تیک‌تاک', capEn: 'Video · Audio', capFa: 'ویدیو · صوت', test: /(?:tiktok\.com|douyin\.com)/i },
    { id: 'facebook', en: 'Facebook', fa: 'فیس‌بوک', capEn: 'Watch · Reels · Public Video', capFa: 'ویدیوهای عمومی · ریلز', test: /(?:facebook\.com|fb\.watch)/i },
    { id: 'twitter', en: 'X / Twitter', fa: 'ایکس / توییتر', capEn: 'Video · GIF · Images', capFa: 'ویدیو · گیف · تصویر', test: /(?:x\.com|twitter\.com)/i },
    { id: 'reddit', en: 'Reddit', fa: 'ردیت', capEn: 'Video · Audio · Galleries', capFa: 'ویدیو · صوت · گالری', test: /(?:reddit\.com|redd\.it)/i },
    { id: 'pinterest', en: 'Pinterest', fa: 'پینترست', capEn: 'Images · Video Pins', capFa: 'تصاویر · پین‌های ویدیویی', test: /(?:pinterest\.|pin\.it)/i },
    { id: 'vimeo', en: 'Vimeo', fa: 'ویمئو', capEn: 'Public HD Video', capFa: 'ویدیوهای عمومی HD', test: /vimeo\.com/i },
    { id: 'twitch', en: 'Twitch', fa: 'توییچ', capEn: 'Clips · VODs', capFa: 'کلیپ‌ها · ویدیوها', test: /twitch\.tv/i },
    { id: 'dailymotion', en: 'Dailymotion', fa: 'دیلی‌موشن', capEn: 'Video · Audio', capFa: 'ویدیو · صوت', test: /(?:dailymotion\.com|dai\.ly)/i },
    { id: 'soundcloud', en: 'SoundCloud', fa: 'ساندکلود', capEn: 'MP3 Audio Tracks', capFa: 'فایل‌های صوتی MP3', test: /soundcloud\.com/i },
    { id: 'tumblr', en: 'Tumblr', fa: 'تامبلر', capEn: 'Photos · Galleries · Video', capFa: 'عکس · گالری · ویدیو', test: /(?:tumblr\.com|tmblr\.co)/i },
  ];

  const state = {
    lang: localStorage.getItem('allmedia_lang') === 'fa' ? 'fa' : 'en',
    theme: localStorage.getItem('allmedia_theme') === 'dark' ? 'dark' : 'light',
    analyzed: null,
    selectedFormat: 'video',
    activeJobId: null,
    pollTimer: null,
    autoSavedJobs: new Set(),
    lastEngines: null,
    lastHistory: [],
  };

  const el = {
    langToggle: document.getElementById('lang-toggle'),
    themeLight: document.getElementById('theme-light'),
    themeDark: document.getElementById('theme-dark'),
    form: document.getElementById('analyze-form'),
    urlInput: document.getElementById('media-url-input'),
    detectedPlatform: document.getElementById('detected-platform'),
    pasteBtn: document.getElementById('paste-btn'),
    analyzeBtn: document.getElementById('analyze-btn'),
    feedback: document.getElementById('form-feedback'),
    skeleton: document.getElementById('analyze-skeleton'),
    resultPanel: document.getElementById('result-panel'),
    resultThumb: document.getElementById('result-thumb'),
    thumbFallback: document.getElementById('thumb-fallback'),
    thumbFallbackLabel: document.getElementById('thumb-fallback-label'),
    resultMetaLine: document.getElementById('result-meta-line'),
    resultTitle: document.getElementById('result-title'),
    tabVideo: document.getElementById('tab-video'),
    tabAudio: document.getElementById('tab-audio'),
    tabGallery: document.getElementById('tab-gallery'),
    qualitySelect: document.getElementById('quality-select'),
    galleryNote: document.getElementById('gallery-note'),
    startDownloadBtn: document.getElementById('start-download-btn'),
    activeJobPanel: document.getElementById('active-job-panel'),
    jobTitle: document.getElementById('job-title'),
    jobMeta: document.getElementById('job-meta'),
    jobPercent: document.getElementById('job-percent'),
    jobProgressbar: document.getElementById('job-progressbar'),
    jobProgressFill: document.getElementById('job-progress-fill'),
    jobStatusText: document.getElementById('job-status-text'),
    jobSaveLink: document.getElementById('job-save-link'),
    jobRetryBtn: document.getElementById('job-retry-btn'),
    historyEmpty: document.getElementById('history-empty'),
    historyTableScroll: document.getElementById('history-table-scroll'),
    historyTbody: document.getElementById('history-tbody'),
    refreshHistoryBtn: document.getElementById('refresh-history-btn'),
    clearHistoryBtn: document.getElementById('clear-history-btn'),
    platformsGrid: document.getElementById('platforms-grid'),
    enginesTbody: document.getElementById('engines-tbody'),
  };

  function t(key) {
    return (I18N[state.lang] && I18N[state.lang][key]) || I18N.en[key] || key;
  }

  function applyTheme(theme) {
    state.theme = theme === 'dark' ? 'dark' : 'light';
    document.documentElement.classList.toggle('dark', state.theme === 'dark');
    el.themeLight.classList.toggle('active', state.theme === 'light');
    el.themeDark.classList.toggle('active', state.theme === 'dark');
    try {
      localStorage.setItem('allmedia_theme', state.theme);
    } catch {}
  }

  function applyLanguage(lang) {
    state.lang = lang === 'fa' ? 'fa' : 'en';
    document.documentElement.lang = state.lang;
    document.documentElement.dir = state.lang === 'fa' ? 'rtl' : 'ltr';
    el.langToggle.textContent = t('langToggle');

    document.querySelectorAll('[data-i18n]').forEach((node) => {
      const k = node.getAttribute('data-i18n');
      if (k) node.textContent = t(k);
    });
    document.querySelectorAll('[data-i18n-placeholder]').forEach((node) => {
      const k = node.getAttribute('data-i18n-placeholder');
      if (k) node.setAttribute('placeholder', t(k));
    });

    try {
      localStorage.setItem('allmedia_lang', state.lang);
    } catch {}

    updateDetectedPlatformLabel(el.urlInput.value);
    renderPlatforms();
    if (state.analyzed) renderAnalyzedResult();
    if (state.lastEngines) renderEngines(state.lastEngines);
    renderHistory(state.lastHistory);
  }

  function detectPlatformClient(urlStr) {
    const trimmed = (urlStr || '').trim();
    if (!trimmed) return null;
    for (const p of PLATFORMS) {
      if (p.test.test(trimmed)) return p;
    }
    if (/open\.spotify\.com|spotify\.link|spoti\.fi/i.test(trimmed)) {
      return { id: 'spotify', en: 'Spotify', fa: 'اسپاتیفای' };
    }
    if (/^https?:\/\/[^/\s]+\.[^/\s]+/i.test(trimmed)) {
      return { id: 'other', en: 'Supported Web URL', fa: 'سایر وب‌سایت‌های پشتیبانی‌شده' };
    }
    return null;
  }

  function updateDetectedPlatformLabel(urlStr) {
    const p = detectPlatformClient(urlStr);
    if (!p) {
      el.detectedPlatform.textContent = '';
      return;
    }
    const label = state.lang === 'fa' ? p.fa : p.en;
    el.detectedPlatform.textContent = `${t('detectedPrefix')} ${label}`;
  }

  function showFeedback(message, isInfo) {
    if (!message) {
      el.feedback.classList.add('hidden');
      el.feedback.textContent = '';
      return;
    }
    el.feedback.textContent = message;
    el.feedback.classList.toggle('info', Boolean(isInfo));
    el.feedback.classList.remove('hidden');
  }

  function renderPlatforms() {
    el.platformsGrid.textContent = '';
    for (const p of PLATFORMS) {
      const item = document.createElement('div');
      item.className = 'platform-item';

      const name = document.createElement('span');
      name.className = 'platform-name';
      name.textContent = state.lang === 'fa' ? p.fa : p.en;

      const cap = document.createElement('span');
      cap.className = 'platform-cap';
      cap.textContent = state.lang === 'fa' ? p.capFa : p.capEn;

      item.appendChild(name);
      item.appendChild(cap);
      el.platformsGrid.appendChild(item);
    }
  }

  function renderEngines(caps) {
    el.enginesTbody.textContent = '';
    if (!caps || !caps.engines) return;

    const rows = [
      {
        name: 'yt-dlp',
        role: t('roleYtDlp'),
        license: 'Unlicense',
        info: caps.engines.ytDlp,
      },
      {
        name: 'gallery-dl',
        role: t('roleGalleryDl'),
        license: 'GPL-2.0',
        info: caps.engines.galleryDl,
      },
      {
        name: 'FFmpeg',
        role: t('roleFfmpeg'),
        license: 'LGPL-2.1 / GPL-2.0+',
        info: caps.engines.ffmpeg,
      },
      {
        name: 'TypeScript HTTP Engine',
        role: t('roleFallback'),
        license: 'Project Built-in',
        info: caps.engines.httpFallback,
      },
    ];

    for (const r of rows) {
      const tr = document.createElement('tr');

      const tdName = document.createElement('td');
      const strong = document.createElement('strong');
      strong.textContent = r.name;
      tdName.appendChild(strong);

      const tdRole = document.createElement('td');
      tdRole.textContent = r.role;

      const tdLic = document.createElement('td');
      tdLic.className = 'mono-num';
      tdLic.textContent = r.license;

      const tdStatus = document.createElement('td');
      const available = Boolean(r.info && r.info.available);
      tdStatus.className = available ? 'status-completed' : 'status-active';
      const ver = r.info && r.info.version ? ` (${r.info.version})` : '';
      tdStatus.textContent = available ? `${t('engineAvailable')}${ver}` : t('engineUnavailable');

      tr.appendChild(tdName);
      tr.appendChild(tdRole);
      tr.appendChild(tdLic);
      tr.appendChild(tdStatus);
      el.enginesTbody.appendChild(tr);
    }
  }

  function populateQualitySelect() {
    el.qualitySelect.textContent = '';
    const info = state.analyzed;
    if (!info) return;

    if (state.selectedFormat === 'gallery') {
      const opt = document.createElement('option');
      opt.value = 'gallery';
      opt.textContent = t('galleryOptionLabel');
      el.qualitySelect.appendChild(opt);
      el.galleryNote.classList.remove('hidden');
      return;
    }

    el.galleryNote.classList.add('hidden');
    const list = state.selectedFormat === 'audio' ? info.audioFormats : info.formats;
    const items = Array.isArray(list) && list.length > 0 ? list : [];

    if (items.length === 0) {
      const opt = document.createElement('option');
      opt.value = state.selectedFormat === 'audio' ? 'best_audio' : 'best_1080';
      opt.textContent = state.selectedFormat === 'audio' ? 'MP3 320kbps' : 'Best Available MP4';
      el.qualitySelect.appendChild(opt);
      return;
    }

    for (const f of items) {
      const opt = document.createElement('option');
      opt.value = f.id;
      const baseLabel = state.lang === 'fa' ? (f.labelFa || f.label) : (f.label || f.labelFa);
      opt.textContent = baseLabel.replace(/[\u{1F300}-\u{1FAFF}\u26A1\u2705]/gu, '').trim();
      el.qualitySelect.appendChild(opt);
    }
  }

  function setFormatTab(format) {
    state.selectedFormat = format;
    const tabs = [
      { node: el.tabVideo, fmt: 'video' },
      { node: el.tabAudio, fmt: 'audio' },
      { node: el.tabGallery, fmt: 'gallery' },
    ];
    for (const item of tabs) {
      const active = item.fmt === format;
      item.node.classList.toggle('active', active);
      item.node.setAttribute('aria-selected', active ? 'true' : 'false');
    }
    populateQualitySelect();
  }

  function renderAnalyzedResult() {
    const info = state.analyzed;
    if (!info) {
      el.resultPanel.classList.add('hidden');
      return;
    }

    el.resultTitle.textContent = info.title || info.cleanUrl;

    const platformLabel = state.lang === 'fa' ? info.platformNameFa : info.platformNameEn;
    const metaParts = [platformLabel];
    if (info.uploader) metaParts.push(info.uploader);
    if (info.duration > 0 && info.durationFormatted) metaParts.push(info.durationFormatted);
    if (info.engine) metaParts.push(info.engine);
    el.resultMetaLine.textContent = metaParts.join(' · ');

    el.thumbFallbackLabel.textContent = platformLabel;
    if (info.thumbnail && /^https?:\/\//i.test(info.thumbnail)) {
      el.resultThumb.alt = info.title || platformLabel;
      el.resultThumb.onload = function () {
        el.resultThumb.classList.remove('hidden');
        el.thumbFallback.classList.add('hidden');
      };
      el.resultThumb.onerror = function () {
        el.resultThumb.classList.add('hidden');
        el.thumbFallback.classList.remove('hidden');
      };
      el.resultThumb.src = info.thumbnail;
    } else {
      el.resultThumb.removeAttribute('src');
      el.resultThumb.classList.add('hidden');
      el.thumbFallback.classList.remove('hidden');
    }

    if (info.isGallery && state.selectedFormat === 'video') {
      setFormatTab('gallery');
    } else {
      populateQualitySelect();
    }

    el.resultPanel.classList.remove('hidden');
  }

  function formatStatusLabel(status) {
    if (status === 'queued') return t('statusQueued');
    if (status === 'downloading') return t('statusDownloading');
    if (status === 'processing') return t('statusProcessing');
    if (status === 'completed') return t('statusCompleted');
    if (status === 'failed') return t('statusFailed');
    return status;
  }

  function renderActiveJob(job) {
    if (!job) {
      el.activeJobPanel.classList.add('hidden');
      return;
    }
    el.activeJobPanel.classList.remove('hidden');
    el.jobTitle.textContent = job.title || job.url;

    const metaParts = [job.platform.toUpperCase(), job.qualityId];
    if (job.fileSizeFormatted) metaParts.push(job.fileSizeFormatted);
    if (job.engine) metaParts.push(job.engine);
    el.jobMeta.textContent = metaParts.join(' · ');

    const pct = Math.max(0, Math.min(100, Number(job.progress || 0)));
    el.jobPercent.textContent = `${pct}%`;
    el.jobProgressbar.setAttribute('aria-valuenow', String(pct));
    el.jobProgressFill.style.transform = `scaleX(${pct / 100})`;

    el.jobStatusText.className = 'job-status-text';
    if (job.status === 'completed') {
      el.jobStatusText.classList.add('status-completed');
      const doneLabel = state.autoSavedJobs.has(job.id) ? t('statusCompletedAuto') : t('statusCompleted');
      el.jobStatusText.textContent = `${doneLabel}${job.fileName ? ` — ${job.fileName}` : ''}`;
      if (job.downloadUrl) {
        el.jobSaveLink.href = job.downloadUrl;
        if (job.fileName) {
          el.jobSaveLink.setAttribute('download', job.fileName);
        }
        el.jobSaveLink.classList.remove('hidden');
      } else {
        el.jobSaveLink.classList.add('hidden');
      }
      el.jobRetryBtn.classList.add('hidden');
    } else if (job.status === 'failed') {
      el.jobStatusText.classList.add('status-failed');
      el.jobStatusText.textContent = job.errorMessage || t('statusFailed');
      el.jobSaveLink.classList.add('hidden');
      el.jobRetryBtn.classList.remove('hidden');
    } else {
      el.jobStatusText.classList.add('status-active');
      el.jobStatusText.textContent = formatStatusLabel(job.status);
      el.jobSaveLink.classList.add('hidden');
      el.jobRetryBtn.classList.add('hidden');
    }
  }

  function stopPolling() {
    if (state.pollTimer) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
  }

  function triggerAutoDownload(downloadUrl, fileName) {
    if (!downloadUrl || typeof downloadUrl !== 'string') return;
    if (!downloadUrl.startsWith('/api/downloader/file/')) return;
    try {
      const link = document.createElement('a');
      link.href = downloadUrl;
      link.setAttribute('download', fileName || '');
      link.style.display = 'none';
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
    } catch {}
  }

  function startPollingJob(jobId) {
    stopPolling();
    state.activeJobId = jobId;

    const pollOnce = async () => {
      try {
        const res = await fetch(`/api/downloader/status/${encodeURIComponent(jobId)}`);
        if (!res.ok) return;
        const data = await res.json();
        if (data && data.job) {
          if (
            data.job.status === 'completed' &&
            data.job.downloadUrl &&
            !state.autoSavedJobs.has(jobId)
          ) {
            state.autoSavedJobs.add(jobId);
            triggerAutoDownload(data.job.downloadUrl, data.job.fileName);
          }
          renderActiveJob(data.job);
          if (data.job.status === 'completed' || data.job.status === 'failed') {
            stopPolling();
            void loadHistory();
          }
        }
      } catch {}
    };

    void pollOnce();
    state.pollTimer = setInterval(pollOnce, 1200);
  }

  function renderHistory(items) {
    state.lastHistory = Array.isArray(items) ? items : [];
    el.historyTbody.textContent = '';

    if (state.lastHistory.length === 0) {
      el.historyEmpty.classList.remove('hidden');
      el.historyTableScroll.classList.add('hidden');
      return;
    }

    el.historyEmpty.classList.add('hidden');
    el.historyTableScroll.classList.remove('hidden');

    for (const item of state.lastHistory) {
      const tr = document.createElement('tr');

      const tdItem = document.createElement('td');
      const wrap = document.createElement('div');
      wrap.className = 'item-cell';
      const titleEl = document.createElement('span');
      titleEl.className = 'item-title';
      titleEl.textContent = item.title || item.url;
      const subEl = document.createElement('span');
      subEl.className = 'item-sub';
      subEl.textContent = `${item.platform} · ${item.source === 'telegram' ? 'Telegram' : 'Web'} · ${item.engine}`;
      wrap.appendChild(titleEl);
      wrap.appendChild(subEl);
      tdItem.appendChild(wrap);

      const tdFmt = document.createElement('td');
      tdFmt.className = 'mono-num';
      tdFmt.textContent = `${item.formatType} / ${item.qualityId}`;

      const tdSize = document.createElement('td');
      tdSize.className = 'num-col mono-num';
      tdSize.textContent = item.fileSizeFormatted || '—';

      const tdStatus = document.createElement('td');
      if (item.status === 'completed') {
        tdStatus.className = 'status-completed';
        tdStatus.textContent = item.downloadUrl ? t('statusCompleted') : t('expiredLabel');
      } else if (item.status === 'failed') {
        tdStatus.className = 'status-failed';
        tdStatus.textContent = t('statusFailed');
      } else {
        tdStatus.className = 'status-active';
        tdStatus.textContent = `${item.progress || 0}%`;
      }

      const tdAction = document.createElement('td');
      tdAction.className = 'action-col';
      if (item.downloadUrl) {
        const a = document.createElement('a');
        a.href = item.downloadUrl;
        a.className = 'row-action-link';
        a.setAttribute('download', item.fileName || '');
        a.textContent = t('actionSave');
        tdAction.appendChild(a);
      } else {
        const loadBtn = document.createElement('button');
        loadBtn.type = 'button';
        loadBtn.className = 'row-action-btn';
        loadBtn.textContent = t('actionLoad');
        loadBtn.addEventListener('click', () => {
          el.urlInput.value = item.url;
          updateDetectedPlatformLabel(item.url);
          el.urlInput.focus();
        });
        tdAction.appendChild(loadBtn);
      }

      tr.appendChild(tdItem);
      tr.appendChild(tdFmt);
      tr.appendChild(tdSize);
      tr.appendChild(tdStatus);
      tr.appendChild(tdAction);
      el.historyTbody.appendChild(tr);
    }
  }

  async function loadHistory() {
    try {
      const res = await fetch('/api/downloader/history?limit=20');
      if (!res.ok) return;
      const data = await res.json();
      if (data && data.success) {
        renderHistory(data.items || []);
      }
    } catch {}
  }

  async function loadEngines() {
    try {
      const res = await fetch('/api/downloader/engines');
      if (!res.ok) return;
      const data = await res.json();
      if (data && data.success) {
        state.lastEngines = data;
        renderEngines(data);
      }
    } catch {}
  }

  async function handleAnalyze(evt) {
    evt.preventDefault();
    showFeedback('', false);

    const rawUrl = (el.urlInput.value || '').trim();
    if (!rawUrl) {
      showFeedback(t('errEmptyUrl'), false);
      el.urlInput.focus();
      return;
    }

    if (!/^https?:\/\/.+/i.test(rawUrl)) {
      showFeedback(t('errInvalidUrl'), false);
      el.urlInput.focus();
      return;
    }

    el.analyzeBtn.disabled = true;
    el.analyzeBtn.textContent = t('analyzingBtn');
    el.resultPanel.classList.add('hidden');
    el.skeleton.classList.remove('hidden');

    try {
      const res = await fetch('/api/downloader/info', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: rawUrl }),
      });
      const data = await res.json();
      if (!res.ok || !data.success || !data.info) {
        const msg = state.lang === 'fa' ? (data.error || data.errorEn) : (data.errorEn || data.error);
        showFeedback(msg || t('errInvalidUrl'), false);
        state.analyzed = null;
        return;
      }

      state.analyzed = data.info;
      const defaultFmt = data.info.isGallery
        ? 'gallery'
        : data.info.platform === 'spotify' || data.info.platform === 'soundcloud'
          ? 'audio'
          : 'video';
      setFormatTab(defaultFmt);
      renderAnalyzedResult();
    } catch (err) {
      showFeedback((err && err.message) || t('errInvalidUrl'), false);
      state.analyzed = null;
    } finally {
      el.skeleton.classList.add('hidden');
      el.analyzeBtn.disabled = false;
      el.analyzeBtn.textContent = t('analyzeBtn');
    }
  }

  async function handleStartDownload() {
    if (!state.analyzed) return;
    showFeedback('', false);

    el.startDownloadBtn.disabled = true;
    el.startDownloadBtn.textContent = t('downloadingBtn');

    try {
      const res = await fetch('/api/downloader/download', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: state.analyzed.cleanUrl || state.analyzed.url,
          formatType: state.selectedFormat,
          qualityId: el.qualitySelect.value,
          title: state.analyzed.title,
          uploader: state.analyzed.uploader,
          thumbnail: state.analyzed.thumbnail,
          duration: state.analyzed.duration,
        }),
      });

      const data = await res.json();
      if (!res.ok || !data.success || !data.job) {
        const msg = state.lang === 'fa' ? (data.error || data.errorEn) : (data.errorEn || data.error);
        showFeedback(msg || t('statusFailed'), false);
        return;
      }

      renderActiveJob(data.job);
      startPollingJob(data.job.id);
      void loadHistory();
    } catch (err) {
      showFeedback((err && err.message) || t('statusFailed'), false);
    } finally {
      el.startDownloadBtn.disabled = false;
      el.startDownloadBtn.textContent = t('downloadBtn');
    }
  }

  // Event bindings
  el.langToggle.addEventListener('click', () => {
    applyLanguage(state.lang === 'en' ? 'fa' : 'en');
  });

  el.themeLight.addEventListener('click', () => applyTheme('light'));
  el.themeDark.addEventListener('click', () => applyTheme('dark'));

  el.urlInput.addEventListener('input', () => {
    showFeedback('', false);
    updateDetectedPlatformLabel(el.urlInput.value);
  });

  el.pasteBtn.addEventListener('click', async () => {
    showFeedback('', false);
    try {
      if (navigator.clipboard && navigator.clipboard.readText) {
        const text = await navigator.clipboard.readText();
        if (text && text.trim()) {
          el.urlInput.value = text.trim();
          updateDetectedPlatformLabel(el.urlInput.value);
          el.urlInput.focus();
          return;
        }
      }
      showFeedback(t('errClipboard'), true);
      el.urlInput.focus();
    } catch {
      showFeedback(t('errClipboard'), true);
      el.urlInput.focus();
    }
  });

  el.form.addEventListener('submit', handleAnalyze);
  el.tabVideo.addEventListener('click', () => setFormatTab('video'));
  el.tabAudio.addEventListener('click', () => setFormatTab('audio'));
  el.tabGallery.addEventListener('click', () => setFormatTab('gallery'));
  el.startDownloadBtn.addEventListener('click', handleStartDownload);
  el.jobRetryBtn.addEventListener('click', handleStartDownload);

  el.refreshHistoryBtn.addEventListener('click', () => {
    void loadHistory();
    void loadEngines();
  });

  el.clearHistoryBtn.addEventListener('click', async () => {
    try {
      const res = await fetch('/api/downloader/history', { method: 'DELETE' });
      if (res.ok) {
        renderHistory([]);
        el.activeJobPanel.classList.add('hidden');
      }
    } catch {}
  });

  // Initial bootstrap
  applyTheme(state.theme);
  applyLanguage(state.lang);
  void loadEngines();
  void loadHistory();
})();
