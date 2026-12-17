importScripts('socket.io.min.js', 'watchparty.js');

const REYOHOHO_ORIGIN = 'https://reyohoho.com';
const REYOHOHO_ORIGINS = ['https://reyohoho.com', 'https://www.reyohoho.com'];
const APREL_ORIGIN = 'https://aprelteam.gokino.by';
const MATRIX_ORIGIN = 'https://gokino.by';
const MATRIX_FALLBACK_ORIGIN = 'https://matrix.gokino.by';
const VIBIX_SYNC_WS_ORIGIN = 'wss://suseqa.moe/sync';

const FETCH_HEADERS = {
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7',
  'Cache-Control': 'no-cache'
};

let vibixIsolateInFlight = false;
let vibixIsolateQueued = false;

async function notifyYoutubeQueueTabs() {
  try {
    const tabs = await chrome.tabs.query({
      url: ['https://www.youtube.com/*', 'https://youtube.com/*']
    });

    await Promise.all(
      tabs.map((tab) =>
        chrome.tabs
          .sendMessage(tab.id, { type: 'refreshYoutubeQueueButton' })
          .catch(() => {})
      )
    );
  } catch {
    /* ignore */
  }
}

async function notifyRutubeQueueTabs() {
  try {
    const tabs = await chrome.tabs.query({
      url: ['https://rutube.ru/*', 'https://www.rutube.ru/*']
    });

    await Promise.all(
      tabs.map((tab) =>
        chrome.tabs
          .sendMessage(tab.id, { type: 'refreshRutubeQueueButton' })
          .catch(() => {})
      )
    );
  } catch {
    /* ignore */
  }
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') {
    return;
  }
  if (changes.youtubeRoomState) {
    notifyYoutubeQueueTabs();
  }
  if (changes.playerState) {
    const prev = changes.playerState.oldValue;
    const next = changes.playerState.newValue;
    const wasRutube = prev?.mode === 'rutube' && prev?.active;
    const isRutube = next?.mode === 'rutube' && next?.active;
    if (wasRutube || isRutube) {
      notifyRutubeQueueTabs();
    }
  }
});

const TWITCH_TAB_URLS = ['https://www.twitch.tv/*', 'https://twitch.tv/*'];

async function findLiveYoutubeSession() {
  const tabs = await chrome.tabs.query({ url: TWITCH_TAB_URLS });

  for (const tab of tabs) {
    if (!tab.id) {
      continue;
    }

    try {
      const state = await chrome.tabs.sendMessage(tab.id, { type: 'getState' });
      if (state?.active && state.mode === 'youtube' && state.roomId) {
        return {
          tabId: tab.id,
          roomId: state.roomId,
          roomUrl: state.roomUrl || ''
        };
      }
    } catch {
      /* content script unavailable */
    }
  }

  return null;
}

async function findLiveRutubeSession() {
  const tabs = await chrome.tabs.query({ url: TWITCH_TAB_URLS });

  for (const tab of tabs) {
    if (!tab.id) {
      continue;
    }

    try {
      const state = await chrome.tabs.sendMessage(tab.id, { type: 'getState' });
      if (state?.active && state.mode === 'rutube') {
        return {
          tabId: tab.id,
          filmId: state.filmId || null,
          title: state.title || '',
          queueLength: Number(state.queueLength) || 0,
          syncEnabled: Boolean(state.syncEnabled)
        };
      }
    } catch {
      /* content script unavailable */
    }
  }

  return null;
}

async function clearYoutubeSessionIfNoLiveTab() {
  const session = await findLiveYoutubeSession();
  if (session) {
    return;
  }

  const stored = await chrome.storage.local.get(['playerState', 'youtubeRoomState']);
  const hadYoutubeSession =
    Boolean(stored.playerState?.active && stored.playerState?.mode === 'youtube') ||
    Boolean(stored.youtubeRoomState?.roomId);

  if (!hadYoutubeSession) {
    return;
  }

  try {
    await RYH_WatchParty.disconnectWatchPartySockets();
  } catch {
    /* ignore */
  }

  await chrome.storage.local.remove('youtubeRoomState');

  if (stored.playerState?.mode === 'youtube') {
    await chrome.storage.local.set({
      playerState: {
        active: false,
        mode: '',
        filmId: null,
        title: '',
        embedUrl: '',
        pageUrl: '',
        roomId: '',
        roomUrl: '',
        players: [],
        activePlayerId: ''
      }
    });
  }

  notifyYoutubeQueueTabs();
}

chrome.tabs.onRemoved.addListener((tabId) => {
  chrome.storage.session.get('playerOwnerTabId').then((stored) => {
    if (stored.playerOwnerTabId === tabId) {
      chrome.storage.session.remove('playerOwnerTabId').catch(() => {});
    }
  });
  clearYoutubeSessionIfNoLiveTab().catch(() => {});
});

chrome.tabs.onUpdated.addListener((_tabId, changeInfo) => {
  if (changeInfo.url && !/twitch\.tv/i.test(changeInfo.url)) {
    clearYoutubeSessionIfNoLiveTab().catch(() => {});
  }
});

async function fetchReyohohoHtml(path) {
  let lastError = null;

  for (const origin of REYOHOHO_ORIGINS) {
    try {
      const response = await fetch(`${origin}${path}`, {
        method: 'GET',
        headers: FETCH_HEADERS,
        redirect: 'follow',
        credentials: 'omit',
        cache: 'no-store'
      });

      if (!response.ok) {
        lastError = new Error(`Ошибка запроса: ${response.status}`);
        continue;
      }

      return response.text();
    } catch (error) {
      lastError = error;
    }
  }

  if (lastError?.message === 'Failed to fetch') {
    throw new Error('Не удалось подключиться к reyohoho.com. Проверьте интернет и обновите расширение.');
  }

  throw lastError || new Error('Не удалось загрузить reyohoho.com');
}

async function getVideoService() {
  const stored = await chrome.storage.local.get(['videoService']);
  if (stored.videoService === 'reyohoho') {
    return 'reyohoho';
  }
  if (stored.videoService === 'matrix') {
    return 'matrix';
  }
  return 'aprel';
}

function resolveVideoService(filmId, service) {
  if (service === 'aprel' || service === 'reyohoho' || service === 'matrix') {
    return service;
  }

  const id = String(filmId ?? '');
  if (id.includes('/')) {
    return 'aprel';
  }

  return null;
}

function normalizeKinopoiskId(filmId) {
  const raw = String(filmId || '')
    .trim()
    .replace(/^https?:\/\/(?:www\.)?gokino\.by\/matrix\/search\.php\?(?:[^#]*&)?q=/i, '')
    .replace(/^https?:\/\/(?:www\.)?matrix\.gokino\.by\/\?(?:[^#]*&)?q=/i, '')
    .replace(/^mtr-/i, '')
    .replace(/[^\d].*$/, '');

  if (!/^\d{3,}$/.test(raw)) {
    throw new Error('Некорректный ID Кинопоиска');
  }

  return raw;
}

function normalizeImdbId(filmId) {
  const raw = String(filmId || '').trim();
  const fromUrl = raw.match(/imdb\.com\/title\/(tt\d{7,8})/i);
  if (fromUrl) {
    return fromUrl[1].toLowerCase();
  }

  const fromShort = raw.match(/^mtr-(tt\d{7,8})$/i);
  if (fromShort) {
    return fromShort[1].toLowerCase();
  }

  const direct = raw.match(/^(tt\d{7,8})$/i);
  if (direct) {
    return direct[1].toLowerCase();
  }

  throw new Error('Некорректный ID IMDb');
}

function parseMatrixFilmRef(filmId) {
  const raw = String(filmId || '').trim();
  if (!raw) {
    throw new Error('Некорректный ID фильма');
  }

  try {
    return { type: 'imdb', id: normalizeImdbId(raw) };
  } catch {
    /* not imdb */
  }

  return { type: 'kp', id: normalizeKinopoiskId(raw) };
}

const imdbToKpCache = new Map();

async function fetchWikidataJson(url) {
  const response = await fetch(url, {
    method: 'GET',
    headers: {
      Accept: 'application/json'
    },
    cache: 'force-cache'
  });

  if (!response.ok) {
    throw new Error(`Wikidata: ${response.status}`);
  }

  return response.json();
}

async function resolveImdbToKinopoiskViaSparql(imdbId) {
  const query = `
SELECT ?kp WHERE {
  ?item wdt:P345 "${imdbId}".
  ?item wdt:P2603 ?kp.
}
LIMIT 1`.trim();

  const url =
    'https://query.wikidata.org/sparql?format=json&query=' +
    encodeURIComponent(query);
  const data = await fetchWikidataJson(url);
  const value = data?.results?.bindings?.[0]?.kp?.value;
  if (value && /^\d{3,}$/.test(String(value))) {
    return String(value);
  }
  return null;
}

async function resolveImdbToKinopoiskViaApi(imdbId) {
  const searchUrl =
    'https://www.wikidata.org/w/api.php?action=query&list=search&format=json&srlimit=1&srsearch=' +
    encodeURIComponent(`haswbstatement:P345=${imdbId}`);
  const search = await fetchWikidataJson(searchUrl);
  const qid = search?.query?.search?.[0]?.title;
  if (!qid) {
    return null;
  }

  const entityUrl =
    'https://www.wikidata.org/w/api.php?action=wbgetentities&format=json&props=claims|labels&languages=ru|en&ids=' +
    encodeURIComponent(qid);
  const entities = await fetchWikidataJson(entityUrl);
  const entity = entities?.entities?.[qid];
  const kp = entity?.claims?.P2603?.[0]?.mainsnak?.datavalue?.value;
  if (kp && /^\d{3,}$/.test(String(kp))) {
    return String(kp);
  }
  return null;
}

async function resolveImdbToKinopoisk(imdbId) {
  const normalized = normalizeImdbId(imdbId);
  if (imdbToKpCache.has(normalized)) {
    return imdbToKpCache.get(normalized);
  }

  const stored = await chrome.storage.local.get('imdbToKpCache');
  const diskCache =
    stored?.imdbToKpCache && typeof stored.imdbToKpCache === 'object'
      ? stored.imdbToKpCache
      : {};
  if (diskCache[normalized] && /^\d{3,}$/.test(String(diskCache[normalized]))) {
    const cached = String(diskCache[normalized]);
    imdbToKpCache.set(normalized, cached);
    return cached;
  }

  let kpId = null;
  let lastError = null;

  try {
    kpId = await resolveImdbToKinopoiskViaSparql(normalized);
  } catch (error) {
    lastError = error;
  }

  if (!kpId) {
    try {
      kpId = await resolveImdbToKinopoiskViaApi(normalized);
    } catch (error) {
      lastError = error;
    }
  }

  if (!kpId) {
    throw new Error(
      lastError?.message ||
        `Не удалось найти фильм на Кинопоиске по IMDb ${normalized}`
    );
  }

  imdbToKpCache.set(normalized, kpId);
  diskCache[normalized] = kpId;
  await chrome.storage.local.set({ imdbToKpCache: diskCache }).catch(() => {});
  return kpId;
}

async function resolveMatrixKinopoiskId(filmId) {
  const ref = parseMatrixFilmRef(filmId);
  if (ref.type === 'kp') {
    return ref.id;
  }
  return resolveImdbToKinopoisk(ref.id);
}

function matrixPageUrlFromKpId(kpId) {
  return `${MATRIX_ORIGIN}/matrix/search.php?q=${kpId}`;
}

function getMatrixFetchUrls(kpId) {
  return [
    matrixPageUrlFromKpId(kpId),
    `${MATRIX_FALLBACK_ORIGIN}/?q=${kpId}`
  ];
}

function isCloudflareChallengeResponse(response, html = '') {
  const mitigated = String(response.headers.get('cf-mitigated') || '').toLowerCase();
  if (mitigated.includes('challenge')) {
    return true;
  }

  const server = String(response.headers.get('server') || '').toLowerCase();
  if (response.status === 403 && server.includes('cloudflare')) {
    return true;
  }

  return isCloudflareChallengeHtml(html);
}

function isCloudflareChallengeHtml(html) {
  const body = String(html || '');
  return (
    /just a moment/i.test(body) ||
    /cdn-cgi\/challenge-platform/i.test(body) ||
    /cf-browser-verification/i.test(body) ||
    /<title>\s*Attention Required!\s*\|\s*Cloudflare\s*<\/title>/i.test(body)
  );
}

async function fetchMatrixHtml(kpId) {
  let lastError = null;

  for (const pageUrl of getMatrixFetchUrls(kpId)) {
    try {
      const response = await fetch(pageUrl, {
        method: 'GET',
        headers: FETCH_HEADERS,
        redirect: 'follow',
        credentials: 'omit',
        cache: 'no-store'
      });

      const html = await response.text();

      if (isCloudflareChallengeResponse(response, html) || isCloudflareChallengeHtml(html)) {
        lastError = new Error('Cloudflare заблокировал запрос к Matrix');
        continue;
      }

      if (!response.ok) {
        lastError = new Error(`Ошибка запроса: ${response.status}`);
        continue;
      }

      return {
        html,
        pageUrl
      };
    } catch (error) {
      lastError = error;
    }
  }

  if (lastError?.message === 'Failed to fetch') {
    throw new Error(
      'Не удалось подключиться к gokino.by / matrix.gokino.by. Проверьте интернет и обновите расширение.'
    );
  }

  throw lastError || new Error('Не удалось загрузить Matrix');
}

function resolveMatrixPlayerUrl(url, pageUrl) {
  let resolved = decodeHtmlEntities(String(url || '').trim());
  if (!resolved) {
    return '';
  }

  if (resolved.startsWith('//')) {
    resolved = `https:${resolved}`;
  } else if (resolved.startsWith('/')) {
    let pageOrigin = MATRIX_ORIGIN;
    try {
      pageOrigin = new URL(pageUrl).origin;
    } catch {
      /* keep default */
    }
    resolved = `${pageOrigin}${resolved}`;
  }

  return resolved;
}

function buildMatrixFallbackPlayers(kpId, pageUrl) {
  return [
    {
      id: 'player-1',
      name: 'Плеер 1',
      type: 'iframe',
      url: `https://api.variyt.ws/embed/kp/${kpId}`
    },
    {
      id: 'player-2',
      name: 'Плеер 2',
      type: 'iframe',
      url: `https://a7c5ea7c.obrut.show/embed/1EjM/kinopoisk/${kpId}`
    },
    {
      id: 'player-3',
      name: 'Плеер 3',
      type: 'iframe',
      url: `https://p.lumex.space/aoeIJGBZSi3y?kp_id=${kpId}`
    },
    {
      id: 'player-9',
      name: 'Плеер 9',
      type: 'iframe',
      url: `https://kinovibe.co/embed/kinopoisk/${kpId}/`
    },
    {
      id: 'player-12',
      name: 'Плеер 12',
      type: 'iframe',
      url: `https://player0.flixcdn.space/show/kinopoisk/${kpId}`
    },
    {
      id: 'page',
      name: 'Matrix',
      type: 'iframe',
      url: pageUrl
    }
  ];
}

function parseMatrixPlayers(html, kpId, pageUrl) {
  const players = [];
  const seen = new Set();

  const addPlayer = (url, name, idHint = '') => {
    const resolved = resolveMatrixPlayerUrl(url, pageUrl);
    if (!resolved || seen.has(resolved)) {
      return;
    }

    seen.add(resolved);
    players.push({
      id: idHint || `player-${players.length + 1}`,
      name: name || `Плеер ${players.length + 1}`,
      type: 'iframe',
      url: resolved
    });
  };

  const selectBlocks = html.match(/<select[^>]*>[\s\S]*?<\/select>/gi) || [];
  for (const block of selectBlocks) {
    const optionPattern = /<option[^>]*value="([^"]+)"[^>]*>([\s\S]*?)<\/option>/gi;
    let optionMatch;
    while ((optionMatch = optionPattern.exec(block)) !== null) {
      const label = decodeHtmlEntities(optionMatch[2].replace(/<[^>]+>/g, '').trim());
      if (!label || /выбор/i.test(label)) {
        continue;
      }
      addPlayer(optionMatch[1], label);
    }
  }

  const buttonPattern =
    /<(button|a)[^>]*(?:data-(?:src|url|link|player)=("|')([^"']+)\2|onclick="([^"]+)")[^>]*>([\s\S]*?)<\/\1>/gi;
  let buttonMatch;
  while ((buttonMatch = buttonPattern.exec(html)) !== null) {
    const label = decodeHtmlEntities(buttonMatch[5].replace(/<[^>]+>/g, '').trim());
    if (!/плеер/i.test(label)) {
      continue;
    }

    const dataUrl = buttonMatch[3];
    const onclick = buttonMatch[4] || '';
    const onclickUrl =
      onclick.match(/(?:src|url)\s*=\s*['"]([^'"]+)['"]/i)?.[1] ||
      onclick.match(/(['"])(https?:\/\/[^'"]+)\1/i)?.[2] ||
      onclick.match(/(['"])(\/[^'"]+)\1/i)?.[2];

    addPlayer(dataUrl || onclickUrl, label);
  }

  const iframePattern = /<iframe[^>]+(?:data-src|src)="([^"]+)"/gi;
  let iframeMatch;
  while ((iframeMatch = iframePattern.exec(html)) !== null) {
    const url = iframeMatch[1];
    if (/about:blank|^$/i.test(url)) {
      continue;
    }
    addPlayer(url, `Плеер ${players.length + 1}`);
  }

  const kpUrlPattern = new RegExp(
    `(https?:\\/\\/[^"'\\s<>]+(?:kinopoisk|(?:\\/|\\?|&)kp(?:_id)?=?)${kpId}[^"'\\s<>]*)`,
    'gi'
  );
  let kpUrlMatch;
  while ((kpUrlMatch = kpUrlPattern.exec(html)) !== null) {
    addPlayer(kpUrlMatch[1], `Плеер ${players.length + 1}`);
  }

  if (!players.length) {
    return buildMatrixFallbackPlayers(kpId, pageUrl);
  }

  if (!players.some((player) => player.url === pageUrl)) {
    players.push({
      id: 'page',
      name: 'Matrix',
      type: 'iframe',
      url: pageUrl
    });
  }

  return players;
}

async function getMatrixPlayerEmbed(filmId) {
  const kpId = await resolveMatrixKinopoiskId(filmId);
  const pageUrl = matrixPageUrlFromKpId(kpId);
  const title = `Кинопоиск #${kpId}`;

  try {
    const fetched = await fetchMatrixHtml(kpId);
    const titleMatch =
      fetched.html.match(/Фильм по ID\s*(\d+)/i) ||
      fetched.html.match(/<h1[^>]*>([^<]*ID[^<]*\d+[^<]*)<\/h1>/i) ||
      fetched.html.match(/<title>([^<]+)<\/title>/);
    const resolvedTitle = titleMatch
      ? decodeHtmlEntities(titleMatch[1].trim())
      : title;
    const players = parseMatrixPlayers(fetched.html, kpId, fetched.pageUrl);
    const defaultPlayer = players[0];

    return {
      filmId: kpId,
      title: resolvedTitle,
      pageUrl: fetched.pageUrl,
      players,
      activePlayerId: defaultPlayer.id,
      embedUrl: defaultPlayer.url,
      service: 'matrix'
    };
  } catch {
    // gokino.by / matrix.gokino.by часто отдают Cloudflare 403 из service worker.
    // Для замены плеера достаточно embed-URL по ID Кинопоиска.
    const players = buildMatrixFallbackPlayers(kpId, pageUrl);
    const defaultPlayer = players[0];

    return {
      filmId: kpId,
      title,
      pageUrl,
      players,
      activePlayerId: defaultPlayer.id,
      embedUrl: defaultPlayer.url,
      service: 'matrix'
    };
  }
}

async function fetchAprelHtml(path) {
  try {
    const response = await fetch(`${APREL_ORIGIN}${path}`, {
      method: 'GET',
      headers: FETCH_HEADERS,
      redirect: 'follow',
      credentials: 'omit',
      cache: 'no-store'
    });

    if (!response.ok) {
      throw new Error(`Ошибка запроса: ${response.status}`);
    }

    return response.text();
  } catch (error) {
    if (error?.message === 'Failed to fetch') {
      throw new Error(
        'Не удалось подключиться к aprelteam.gokino.by. Проверьте интернет и обновите расширение.'
      );
    }
    throw error;
  }
}

function normalizeAprelPath(filmId) {
  const raw = String(filmId || '')
    .trim()
    .replace(/^https?:\/\/(?:www\.)?aprelteam\.gokino\.by\//i, '')
    .replace(/^\//, '')
    .replace(/\.html$/i, '');

  if (!raw) {
    throw new Error('Некорректная ссылка Aprel Kino');
  }

  return raw;
}

function aprelPageUrlFromPath(filmPath) {
  return `${APREL_ORIGIN}/${filmPath}.html`;
}

function aprelPathFromUrl(url) {
  const match = String(url || '').match(/aprelteam\.gokino\.by\/(.+?)\.html/i);
  return match ? match[1] : null;
}

function resolveAprelPlayerUrl(url, pageUrl) {
  let resolved = decodeHtmlEntities(String(url || '').trim());
  if (!resolved) {
    return '';
  }

  if (resolved.startsWith('//')) {
    resolved = `https:${resolved}`;
  } else if (resolved.startsWith('/')) {
    resolved = `${APREL_ORIGIN}${resolved}`;
  }

  return resolved;
}

async function getWatchPartyFrameId(tabId) {
  const frames = await chrome.webNavigation.getAllFrames({ tabId });
  const watchpartyFrames = frames.filter(
    (frame) => frame.url && /https:\/\/(www\.)?watchparty\.me\/watch\//i.test(frame.url)
  );

  if (!watchpartyFrames.length) {
    return null;
  }

  return watchpartyFrames[watchpartyFrames.length - 1].frameId;
}

async function setWatchPartyControlsVisibleInTab(tabId, visible) {
  const frameId = await getWatchPartyFrameId(tabId);
  if (frameId === null) {
    return { ok: false, error: 'Плеер WatchParty не найден' };
  }

  const [result] = await chrome.scripting.executeScript({
    target: { tabId, frameIds: [frameId] },
    func: (show) => {
      const STYLE_ID = 'ryh-wp-controls-style';
      const CONTROLS_SELECTOR = '[class*="_controls_"]';

      if (!document.getElementById(STYLE_ID)) {
        const style = document.createElement('style');
        style.id = STYLE_ID;
        style.textContent = `
          [class*="_expandButton"] {
            display: none !important;
          }
          ${CONTROLS_SELECTOR}.ryh-wp-controls-anim {
            overflow: hidden;
            max-height: 48px;
            opacity: 1;
            transition:
              max-height 0.22s ease,
              opacity 0.22s ease,
              margin 0.22s ease,
              padding 0.22s ease;
          }
          ${CONTROLS_SELECTOR}.ryh-wp-controls-anim.ryh-wp-controls-hidden {
            max-height: 0 !important;
            opacity: 0;
            margin-top: 0 !important;
            margin-bottom: 0 !important;
            padding-top: 0 !important;
            padding-bottom: 0 !important;
            pointer-events: none;
          }
        `;
        document.head.appendChild(style);
      }

      const controls = document.querySelector(CONTROLS_SELECTOR);
      if (!controls) {
        return { ok: false, error: 'Панель управления не найдена' };
      }

      controls.style.display = '';
      controls.classList.add('ryh-wp-controls-anim');
      controls.classList.toggle('ryh-wp-controls-hidden', !show);
      return { ok: true };
    },
    args: [Boolean(visible)]
  });

  return result?.result || { ok: false, error: 'Не удалось изменить панель' };
}

async function getWatchPartyVideoTitleInTab(tabId) {
  const frameId = await getWatchPartyFrameId(tabId);
  if (frameId === null) {
    return { ok: false, error: 'Плеер WatchParty не найден' };
  }

  const [result] = await chrome.scripting.executeScript({
    target: { tabId, frameIds: [frameId] },
    func: () => {
      const ytFrame = document.querySelector('#leftYt');
      const ytTitle = ytFrame?.getAttribute('title')?.trim();
      if (ytTitle) {
        return { ok: true, title: ytTitle };
      }

      const video = document.querySelector('#leftVideo');
      const videoTitle = video?.getAttribute('title')?.trim() || video?.title?.trim();
      if (videoTitle) {
        return { ok: true, title: videoTitle };
      }

      return { ok: false };
    }
  });

  return result?.result || { ok: false, error: 'Название видео не найдено' };
}

async function skipWatchPartyVideoInTab(tabId) {
  const frameId = await getWatchPartyFrameId(tabId);
  if (frameId === null) {
    throw new Error('Плеер WatchParty не найден');
  }

  const [result] = await chrome.scripting.executeScript({
    target: { tabId, frameIds: [frameId] },
    world: 'MAIN',
    func: async () => {
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

      function walkAllFibers(fiber) {
        let found = null;

        (function walk(node) {
          if (!node || found) {
            return;
          }

          const instance = node.stateNode;
          if (
            instance &&
            typeof instance.roomPlaylistPlay === 'function' &&
            instance.socket
          ) {
            found = instance;
            return;
          }

          walk(node.child);
          walk(node.sibling);
        })(fiber);

        return found;
      }

      function findAppInstance() {
        const root = document.getElementById('root');
        if (!root) {
          return null;
        }

        for (const key of Object.keys(root)) {
          let fiber = root[key];
          if (!fiber) {
            continue;
          }
          if (fiber.current) {
            fiber = fiber.current;
          }
          if (fiber?.child) {
            const found = walkAllFibers(fiber.child);
            if (found) {
              return found;
            }
          }
          if (fiber?.tag !== undefined) {
            const found = walkAllFibers(fiber);
            if (found) {
              return found;
            }
          }
        }

        return null;
      }

      const app = findAppInstance();
      const currentMediaBefore =
        app?.state?.roomMedia ||
        app?.state?.media ||
        app?.props?.roomMedia ||
        null;
      const queueLengthBefore = Array.isArray(app?.state?.playlist) ? app.state.playlist.length : 0;

      async function waitForMediaChange(timeoutMs = 5000) {
        const started = Date.now();
        while (Date.now() - started < timeoutMs) {
          const currentMediaAfter =
            app?.state?.roomMedia ||
            app?.state?.media ||
            app?.props?.roomMedia ||
            null;
          const queueLengthAfter = Array.isArray(app?.state?.playlist) ? app.state.playlist.length : 0;
          if (
            currentMediaAfter !== currentMediaBefore ||
            queueLengthAfter !== queueLengthBefore
          ) {
            return {
              ok: true,
              changed: true,
              roomMedia: currentMediaAfter,
              queueLength: queueLengthAfter
            };
          }
          await sleep(150);
        }
        return {
          ok: true,
          changed: false,
          roomMedia:
            app?.state?.roomMedia ||
            app?.state?.media ||
            app?.props?.roomMedia ||
            null,
          queueLength: Array.isArray(app?.state?.playlist) ? app.state.playlist.length : 0
        };
      }

      if (app?.socket) {
        app.socket.emit('CMD:playlistNext', currentMediaBefore);
        const waited = await waitForMediaChange();
        if (waited.changed) {
          return { ok: true, method: 'socket', ...waited };
        }
      }

      const controls = document.querySelector('[class*="_controls_"]');
      const skipIcon = controls?.querySelector('.tabler-icon-player-skip-forward-filled');
      if (skipIcon) {
        const target = skipIcon.closest('button') || skipIcon.closest('svg') || skipIcon;
        target.dispatchEvent(
          new MouseEvent('click', { bubbles: true, cancelable: true, view: window })
        );
        const waited = await waitForMediaChange(3500);
        if (waited.changed) {
          return { ok: true, method: 'click', ...waited };
        }
      }

      if (app?.state?.playlist?.length > 0 && typeof app.roomPlaylistPlay === 'function') {
        app.roomPlaylistPlay(0);
        const waited = await waitForMediaChange(3500);
        if (waited.changed) {
          return { ok: true, method: 'roomPlaylistPlay', ...waited };
        }
      }

      return {
        ok: false,
        error:
          queueLengthBefore > 0
            ? 'Следующее видео не запустилось после skip'
            : 'В очереди нет следующего видео'
      };
    }
  });

  const payload = result?.result;
  if (!payload?.ok) {
    throw new Error(payload?.error || 'Не удалось пропустить видео');
  }

  return payload;
}

async function resetWatchPartyLayoutInTab(tabId) {
  const frameId = await getWatchPartyFrameId(tabId);
  if (frameId === null) {
    throw new Error('Плеер WatchParty не найден');
  }

  const [result] = await chrome.scripting.executeScript({
    target: { tabId, frameIds: [frameId] },
    func: async () => {
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

      for (let attempt = 0; attempt < 30; attempt += 1) {
        const rightCol = document.querySelector('[class*="rightColumn"]');
        const expandWrap = document.querySelector('[class*="expandButton"]');
        const expandBtn = expandWrap?.querySelector('button') || expandWrap;

        if (rightCol && expandBtn) {
          const width = rightCol.getBoundingClientRect().width;
          if (width < 80) {
            expandBtn.click();
            await sleep(400);
            return { ok: true, action: 'expanded' };
          }
          return { ok: true, action: 'already_ok' };
        }

        await sleep(200);
      }

      location.reload();
      return { ok: true, action: 'reload' };
    }
  });

  return result?.result || { ok: false, error: 'Не удалось сбросить вид' };
}

async function getReyohohoFilmFrameId(tabId) {
  const frames = await chrome.webNavigation.getAllFrames({ tabId });
  const filmFrames = frames.filter(
    (frame) => frame.url && /https:\/\/(www\.)?reyohoho\.com\/films\//i.test(frame.url)
  );

  if (!filmFrames.length) {
    return null;
  }

  return filmFrames[filmFrames.length - 1].frameId;
}

async function ensureVibixSyncApi(tabId, frameId) {
  await chrome.scripting.executeScript({
    target: { tabId, frameIds: [frameId] },
    world: 'MAIN',
    files: ['vibix-sync.js']
  });
}

async function callVibixSync(tabId, method, filmId) {
  const frameId = await getReyohohoFilmFrameId(tabId);
  if (frameId === null) {
    throw new Error('Плеер Vibix не найден. Замените плеер и выберите источник Vibix.');
  }

  await ensureVibixSyncApi(tabId, frameId);

  const [result] = await chrome.scripting.executeScript({
    target: { tabId, frameIds: [frameId] },
    world: 'MAIN',
    func: async (syncMethod, syncFilmId) => {
      const api = window.RYH_VibixSync;
      if (!api) {
        return { ok: false, error: 'Модуль синхронизации недоступен' };
      }

      if (syncMethod === 'join') {
        return api.join(syncFilmId);
      }

      if (syncMethod === 'leave') {
        return api.leave();
      }

      return { ok: false, error: 'Неизвестное действие' };
    },
    args: [method, filmId ?? null]
  });

  return result?.result || { ok: false, error: 'Нет ответа от плеера' };
}

async function joinWatchPartyInTab(tabId, filmId) {
  const numericFilmId = Number(filmId);
  if (!numericFilmId) {
    throw new Error('Некорректный ID фильма');
  }

  const result = await callVibixSync(tabId, 'join', numericFilmId);
  if (!result.ok) {
    throw new Error(result.error || 'Не удалось подключиться к совместному просмотру');
  }
  return result;
}

async function leaveWatchPartyInTab(tabId) {
  try {
    const frameId = await getReyohohoFilmFrameId(tabId);
    if (frameId !== null) {
      await ensureVibixSyncApi(tabId, frameId);
      await chrome.scripting.executeScript({
        target: { tabId, frameIds: [frameId] },
        world: 'MAIN',
        func: () => window.RYH_VibixSync?.leave?.()
      });
    }
  } catch {
    /* ignore */
  }

  return { ok: true };
}

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildSyncRoomId(service, filmId) {
  if (service === 'matrix') {
    const token = String(filmId || '')
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '');
    return token.length >= 8 ? `matrix_${token}` : '';
  }

  if (service === 'aprel') {
    const path = String(filmId || '')
      .replace(/^https?:\/\/(?:www\.)?aprelteam\.gokino\.by\//i, '')
      .replace(/^\//, '')
      .replace(/\.html$/i, '')
      .replace(/\//g, '_');
    return path ? `aprel_${path}` : '';
  }

  if (service === 'rutube') {
    const id = String(filmId || '')
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '');
    return id.length >= 8 ? `rutube_${id}` : '';
  }

  return '';
}

async function getSyncServerOrigin() {
  const stored = await chrome.storage.local.get(['syncServerUrl']);
  const raw = String(stored.syncServerUrl || VIBIX_SYNC_WS_ORIGIN).trim();
  return raw.split('?')[0].replace(/\/$/, '') || VIBIX_SYNC_WS_ORIGIN;
}

async function getPlayerSyncClientId() {
  const stored = await chrome.storage.local.get(['watchpartyClientId', 'playerSyncClientId']);
  let clientId = stored.watchpartyClientId || stored.playerSyncClientId;

  if (!clientId) {
    clientId = crypto.randomUUID
      ? crypto.randomUUID()
      : '10000000-1000-4000-8000-100000000000'.replace(/[018]/g, (c) =>
          (
            +c ^
            (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (+c / 4)))
          ).toString(16)
        );
    await chrome.storage.local.set({
      playerSyncClientId: clientId,
      watchpartyClientId: clientId
    });
  }

  return clientId;
}

async function ensurePlayerSyncApi(tabId) {
  await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    files: ['player-sync.js']
  });
}

async function getOverlayEmbedSrc(tabId) {
  const [result] = await chrome.scripting.executeScript({
    target: { tabId },
    func: () => {
      const iframe = document
        .getElementById('ryh-player-overlay')
        ?.querySelector('.ryh-player-frame');
      const src = iframe?.src || '';
      return src && !src.startsWith('about:') ? src : '';
    }
  });

  return result?.result || '';
}

function collectDescendantFrameIds(frames, rootId) {
  const ids = new Set([rootId]);
  let growing = true;

  while (growing) {
    growing = false;
    for (const frame of frames) {
      if (ids.has(frame.parentFrameId) && !ids.has(frame.frameId)) {
        ids.add(frame.frameId);
        growing = true;
      }
    }
  }

  return [...ids];
}

async function getOverlayPlayerFrameIds(tabId) {
  const embedSrc = await getOverlayEmbedSrc(tabId);
  const frames = await chrome.webNavigation.getAllFrames({ tabId });
  const roots = [];

  if (embedSrc) {
    let embedOrigin = '';
    try {
      embedOrigin = new URL(embedSrc).origin;
    } catch {
      embedOrigin = '';
    }

    for (const frame of frames) {
      if (!frame.url || frame.url === 'about:blank') {
        continue;
      }

      if (frame.url === embedSrc || (embedOrigin && frame.url.startsWith(embedOrigin))) {
        roots.push(frame.frameId);
      }
    }
  }

  if (!roots.length) {
    for (const frame of frames) {
      if (
        frame.url &&
        (/https:\/\/aprelteam\.gokino\.by\//i.test(frame.url) ||
          /https:\/\/(?:www\.)?gokino\.by\/matrix\//i.test(frame.url) ||
          /https:\/\/(?:www\.)?matrix\.gokino\.by\//i.test(frame.url) ||
          /https:\/\/(?:[\w.-]+\.)?rutube\.ru\//i.test(frame.url) ||
          /https:\/\/(?:[\w.-]+\.)?rtbcdn\.ru\//i.test(frame.url))
      ) {
        roots.push(frame.frameId);
      }
    }
  }

  if (!roots.length) {
    return [];
  }

  const allIds = new Set();
  for (const rootId of roots) {
    collectDescendantFrameIds(frames, rootId).forEach((id) => allIds.add(id));
  }

  return [...allIds];
}

async function getFilmPlayerFrameId(tabId) {
  const frameIds = await getOverlayPlayerFrameIds(tabId);
  return frameIds.length ? frameIds[frameIds.length - 1] : null;
}

async function ensurePlayerBridgesInTab(tabId) {
  const frameIds = await getOverlayPlayerFrameIds(tabId);
  let injected = 0;

  for (const frameId of frameIds) {
    try {
      await ensurePlayerBridge(tabId, frameId);
      injected += 1;
    } catch {
      /* нет прав на домен или фрейм исчез */
    }
  }

  return { ok: true, injected, total: frameIds.length };
}

async function ensurePlayerBridge(tabId, frameId) {
  await chrome.scripting.executeScript({
    target: { tabId, frameIds: [frameId] },
    world: 'MAIN',
    files: ['player-bridge.js']
  });
}

async function callPlayerSync(tabId, method, args = {}) {
  await ensurePlayerSyncApi(tabId);
  const wsOrigin = await getSyncServerOrigin();

  const [result] = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func: (syncMethod, syncArgs, syncWsOrigin) => {
      const api = window.RYH_PlayerSync;
      if (!api) {
        return { ok: false, error: 'Модуль синхронизации недоступен' };
      }

      const overlayFrame = document
        .getElementById('ryh-player-overlay')
        ?.querySelector('.ryh-player-frame');

      if (syncMethod === 'connect') {
        return api.connect({
          roomId: syncArgs.roomId,
          username: syncArgs.username || syncArgs.clientId,
          wsOrigin: syncWsOrigin,
          force: Boolean(syncArgs.force)
        });
      }

      if (syncMethod === 'disconnect') {
        return api.disconnect();
      }

      if (syncMethod === 'broadcastSeek') {
        return api.broadcastSeek(syncArgs.time);
      }

      if (syncMethod === 'broadcastPlayback') {
        if (typeof api.broadcastPlayback !== 'function') {
          return { ok: false, error: 'broadcastPlayback недоступен' };
        }
        return api.broadcastPlayback(syncArgs.event, syncArgs.time);
      }

      if (syncMethod === 'broadcastSeekDelta') {
        overlayFrame?.contentWindow?.postMessage(
          {
            source: 'ryh-player-sync-bridge',
            command: 'seek_delta',
            delta: syncArgs.delta
          },
          '*'
        );
        return api.broadcastSeekDelta(syncArgs.delta);
      }

      if (syncMethod === 'broadcastRutubeEvent') {
        if (typeof api.broadcastRutubeEvent !== 'function') {
          return { ok: false, error: 'Rutube sync event недоступен' };
        }
        return api.broadcastRutubeEvent(syncArgs.event);
      }

      if (syncMethod === 'getState') {
        return { ok: true, state: api.getState() };
      }

      return { ok: false, error: 'Неизвестное действие синхронизации' };
    },
    args: [method, args, wsOrigin]
  });

  return result?.result || { ok: false, error: 'Нет ответа от модуля синхронизации' };
}

async function joinPlayerSyncInTab(tabId, { service, filmId, force = false } = {}) {
  const roomId = buildSyncRoomId(service, filmId);
  if (!roomId) {
    throw new Error('Не удалось сформировать комнату синхронизации');
  }

  for (let attempt = 0; attempt < 24; attempt += 1) {
    const bridgeResult = await ensurePlayerBridgesInTab(tabId);
    if (bridgeResult.injected > 0) {
      break;
    }
    if (attempt < 23) {
      await sleepMs(500);
    }
  }

  const clientId = await getPlayerSyncClientId();
  const result = await callPlayerSync(tabId, 'connect', {
    roomId,
    username: `ryh_${clientId.slice(0, 8)}`,
    clientId,
    force: Boolean(force)
  });
  if (!result.ok) {
    throw new Error(result.error || 'Не удалось подключиться к синхронизации');
  }

  return { ok: true, roomId, clientId, connected: true };
}

async function rejoinPlayerSyncInTab(tabId, { service, filmId }) {
  await leavePlayerSyncInTab(tabId);
  await sleepMs(350);
  return joinPlayerSyncInTab(tabId, { service, filmId, force: true });
}

async function leavePlayerSyncInTab(tabId) {
  try {
    await callPlayerSync(tabId, 'disconnect');
  } catch {
    /* ignore */
  }

  return { ok: true };
}

async function playerSyncSeekDeltaInTab(tabId, delta) {
  await callPlayerSync(tabId, 'broadcastSeekDelta', { delta: Number(delta) });
  await sleepMs(180);

  const frameIds = await getOverlayPlayerFrameIds(tabId);
  for (const frameId of frameIds) {
    const [timeResult] = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [frameId] },
      world: 'MAIN',
      func: () => {
        const time = window.RYH_PlayerBridge?.getCurrentTime?.();
        return typeof time === 'number' ? time : null;
      }
    });

    if (typeof timeResult?.result === 'number') {
      return callPlayerSync(tabId, 'broadcastSeek', { time: timeResult.result });
    }
  }

  return { ok: true };
}

async function playerSyncBroadcastPlaybackInTab(tabId) {
  await ensurePlayerBridgesInTab(tabId);

  const frameIds = await getOverlayPlayerFrameIds(tabId);
  let snapshot = null;

  for (const frameId of frameIds) {
    const [result] = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [frameId] },
      world: 'MAIN',
      func: () => {
        if (typeof window.RYH_PlayerBridge?.getPlaybackSnapshot === 'function') {
          return window.RYH_PlayerBridge.getPlaybackSnapshot();
        }
        const time = window.RYH_PlayerBridge?.getCurrentTime?.();
        if (typeof time !== 'number') {
          return null;
        }
        return { time, paused: false };
      }
    });

    if (result?.result && typeof result.result.time === 'number') {
      snapshot = result.result;
      break;
    }
  }

  if (!snapshot || !Number.isFinite(snapshot.time) || snapshot.time >= 100000) {
    return { ok: false, error: 'Нет текущего времени плеера' };
  }

  await callPlayerSync(tabId, 'broadcastSeek', { time: snapshot.time });
  await sleepMs(50);
  await callPlayerSync(tabId, 'broadcastPlayback', {
    event: snapshot.paused ? 'pause' : 'play',
    time: snapshot.time
  });

  return { ok: true, time: snapshot.time, paused: Boolean(snapshot.paused) };
}

async function playerSyncRutubeEventInTab(tabId, eventName) {
  return callPlayerSync(tabId, 'broadcastRutubeEvent', {
    event: String(eventName || '')
  });
}

async function getPlayerSyncStateInTab(tabId) {
  const result = await callPlayerSync(tabId, 'getState');
  return {
    ok: true,
    ...(result.state || { connected: false, roomId: '', clientId: '' })
  };
}

async function isolateVibixInTab(tabId) {
  if (vibixIsolateInFlight) {
    vibixIsolateQueued = true;
    return;
  }

  vibixIsolateInFlight = true;

  try {
    const frames = await chrome.webNavigation.getAllFrames({ tabId });
    const targetFrames = frames.filter(
      (frame) =>
        frame.url &&
        /https:\/\/(www\.)?reyohoho\.com\/films\//i.test(frame.url)
    );

    if (!targetFrames.length) {
      return;
    }

    await chrome.scripting.executeScript({
      target: {
        tabId,
        frameIds: targetFrames.map((frame) => frame.frameId)
      },
      world: 'MAIN',
      files: ['vibix-isolate.js']
    });
  } finally {
    vibixIsolateInFlight = false;
    if (vibixIsolateQueued) {
      vibixIsolateQueued = false;
      await isolateVibixInTab(tabId);
    }
  }
}

function decodeHtmlEntities(text) {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) =>
      String.fromCharCode(parseInt(hex, 16))
    );
}

function mapMovie(movie) {
  return {
    id: movie.Id,
    name: movie.Name,
    year: movie.Year,
    posterUrl: movie.PosterUrl || '',
    kp: movie.Kp,
    imdb: movie.Imdb
  };
}

function parseInitialMoviesData(html) {
  const match = html.match(
    /<script id="initialMoviesData" type="application\/json">([\s\S]*?)<\/script>/
  );
  if (!match) {
    return [];
  }

  try {
    return JSON.parse(match[1]);
  } catch {
    return [];
  }
}

function parseMoviesFromGrid(html) {
  const movies = [];
  const cardPattern =
    /<a class="movie-card-link" href="\/films\/(\d+)">[\s\S]*?<h3 class="movie-title">([\s\S]*?)<\/h3>[\s\S]*?(?:<div class="movie-year">(\d*)<\/div>)?/g;

  let match;
  while ((match = cardPattern.exec(html)) !== null) {
    movies.push({
      Id: Number(match[1]),
      Name: decodeHtmlEntities(match[2].trim()),
      Year: match[3] ? Number(match[3]) : 0,
      PosterUrl: '',
      Kp: '-',
      Imdb: '-'
    });
  }

  const seen = new Set();
  return movies.filter((movie) => {
    if (seen.has(movie.Id)) {
      return false;
    }
    seen.add(movie.Id);
    return true;
  });
}

function readInsAttributes(insTag) {
  const attrs = {};
  const pattern = /data-([a-zA-Z0-9-]+)="([^"]*)"/g;
  let match;
  while ((match = pattern.exec(insTag)) !== null) {
    attrs[match[1]] = match[2];
  }
  return attrs;
}

function parseAllPlayers(html, filmId) {
  const players = [];
  const definitions = [
    { id: 'vibix', name: 'Vibix' },
    { id: 'videoseed', name: 'VideoSeed' },
    { id: 'veoveo', name: 'VeoVeo' },
    { id: 'alloha', name: 'Alloha' }
  ];

  for (const def of definitions) {
    const blockMatch = html.match(
      new RegExp(`data-player-pane="${def.id}"[\\s\\S]*?(?=data-player-pane="|film-related-section)`, 'i')
    );
    if (!blockMatch) {
      continue;
    }

    const block = blockMatch[0];
    const iframeMatch = block.match(/data-src="([^"]+)"/);
    if (iframeMatch) {
      players.push({
        id: def.id,
        name: def.name,
        type: 'iframe',
        url: decodeHtmlEntities(iframeMatch[1])
      });
      continue;
    }

    const insMatch = block.match(/<ins[^>]+>/);
    if (insMatch) {
      const attrs = readInsAttributes(insMatch[0]);
      if (attrs.id && attrs.type && attrs['publisher-id']) {
        players.push({
          id: def.id,
          name: def.name,
          type: 'vibix'
        });
      }
    }
  }

  if (!players.length) {
    players.push({
      id: 'page',
      name: 'ReYohoho',
      type: 'iframe',
      url: `${REYOHOHO_ORIGIN}/films/${filmId}`
    });
  }

  return players;
}

function resolvePlayerUrl(player, filmId, pageUrl) {
  if (player.type === 'iframe' && player.url) {
    return player.url;
  }

  if (player.type === 'vibix' || player.id === 'vibix') {
    return pageUrl || `${REYOHOHO_ORIGIN}/films/${filmId}`;
  }

  return pageUrl || `${REYOHOHO_ORIGIN}/films/${filmId}`;
}

function normalizeAprelPosterUrl(url) {
  let resolved = decodeHtmlEntities(String(url || '').trim());
  if (!resolved || /\/uploads\/posts\/watermark\.jpg/i.test(resolved)) {
    return '';
  }

  if (resolved.startsWith('//')) {
    resolved = `https:${resolved}`;
  } else if (resolved.startsWith('/')) {
    resolved = `${APREL_ORIGIN}${resolved}`;
  }

  return resolved;
}

function parseAprelSearchResults(html) {
  const movies = [];
  const seen = new Set();
  const cardPattern = /<article class="scard">([\s\S]*?)<\/article>/gi;

  let cardMatch;
  while ((cardMatch = cardPattern.exec(html)) !== null) {
    const block = cardMatch[1];
    const titleMatch = block.match(/data-copy="title"\s+data-title="([^"]+)"/);
    const linkMatch = block.match(
      /data-copy="link"\s+data-link="(https:\/\/aprelteam\.gokino\.by\/[^"]+)"/
    );

    if (!titleMatch || !linkMatch) {
      continue;
    }

    const titleRaw = decodeHtmlEntities(titleMatch[1].trim());
    const pageUrl = linkMatch[1];
    const path = aprelPathFromUrl(pageUrl);
    if (!path || seen.has(path)) {
      continue;
    }

    seen.add(path);

    const posterMatch =
      block.match(/class="scard__img[^"]*"[\s\S]*?<img[^>]+src="([^"]+)"/i) ||
      block.match(/class="scard__poster"[\s\S]*?<img[^>]+src="([^"]+)"/i);
    const posterUrl = posterMatch ? normalizeAprelPosterUrl(posterMatch[1]) : '';

    const yearMatch = titleRaw.match(/\((\d{4})\)\s*$/);
    movies.push({
      id: path,
      name: yearMatch ? titleRaw.replace(/\s*\(\d{4}\)\s*$/, '').trim() : titleRaw,
      year: yearMatch ? Number(yearMatch[1]) : 0,
      posterUrl,
      kp: '-',
      imdb: '-'
    });
  }

  return movies;
}

function isAprelFilmPageUrl(url, pageUrl) {
  const resolved = String(url || '').trim();
  if (!resolved) {
    return false;
  }
  if (pageUrl && resolved === String(pageUrl).trim()) {
    return true;
  }
  return /aprelteam\.gokino\.by\/(?:films|serials|mults|anime|nocategory)\/[^?#]+\.html/i.test(
    resolved
  );
}

function pickAprelEmbedPlayer(players, pageUrl) {
  const embedPlayer = players.find(
    (player) => player?.url && !isAprelFilmPageUrl(player.url, pageUrl)
  );
  return embedPlayer || players[0] || null;
}

function parseAprelPlayers(html, pageUrl) {
  const players = [];
  const selectMatch = html.match(/<select id="player-select"[\s\S]*?<\/select>/i);

  if (selectMatch) {
    const optionPattern = /<option value="([^"]*)">([\s\S]*?)<\/option>/gi;
    let optionMatch;
    let index = 0;

    while ((optionMatch = optionPattern.exec(selectMatch[0])) !== null) {
      const url = resolveAprelPlayerUrl(optionMatch[1], pageUrl);
      const name = decodeHtmlEntities(optionMatch[2].replace(/<[^>]+>/g, '').trim());
      if (!url || !name || /выбор/i.test(name)) {
        continue;
      }
      if (isAprelFilmPageUrl(url, pageUrl)) {
        continue;
      }

      index += 1;
      players.push({
        id: `player-${index}`,
        name: name || `Плеер ${index}`,
        type: 'iframe',
        url
      });
    }
  }

  if (!players.length) {
    const iframeMatch = html.match(/<iframe id="film_main"[^>]*data-src="([^"]+)"/i);
    if (iframeMatch) {
      const url = resolveAprelPlayerUrl(iframeMatch[1], pageUrl);
      if (url) {
        players.push({
          id: 'default',
          name: 'Aprel',
          type: 'iframe',
          url
        });
      }
    }
  }

  if (!players.length) {
    players.push({
      id: 'page',
      name: 'Aprel Kino',
      type: 'iframe',
      url: pageUrl
    });
  }

  return players;
}

async function searchAprelMovies(query) {
  const path = `/?do=search&mode=advanced&subaction=search&story=${encodeURIComponent(query.trim())}`;
  const html = await fetchAprelHtml(path);
  return parseAprelSearchResults(html);
}

async function getAprelPlayerEmbed(filmId) {
  const filmPath = normalizeAprelPath(filmId);
  const pagePath = `/${filmPath}.html`;
  const html = await fetchAprelHtml(pagePath);
  const pageUrl = aprelPageUrlFromPath(filmPath);
  const titleMatch = html.match(/<title>([^<]+)<\/title>/);
  const title = titleMatch ? decodeHtmlEntities(titleMatch[1].trim()) : `Фильм ${filmPath}`;
  const players = parseAprelPlayers(html, pageUrl);
  const defaultPlayer = pickAprelEmbedPlayer(players, pageUrl);
  if (!defaultPlayer?.url || isAprelFilmPageUrl(defaultPlayer.url, pageUrl)) {
    throw new Error('Не удалось найти embed-плеер Aprel для этого фильма');
  }

  return {
    filmId: filmPath,
    title,
    pageUrl,
    players,
    activePlayerId: defaultPlayer.id,
    embedUrl: defaultPlayer.url,
    service: 'aprel'
  };
}

async function searchReyohohoMovies(query) {
  const path = `/?q=${encodeURIComponent(query.trim())}`;
  const html = await fetchReyohohoHtml(path);
  let raw = parseInitialMoviesData(html);

  if (!raw.length) {
    raw = parseMoviesFromGrid(html);
  }

  return raw.map(mapMovie);
}

async function getReyohohoPlayerEmbed(filmId) {
  const path = `/films/${filmId}`;
  const html = await fetchReyohohoHtml(path);
  const url = `${REYOHOHO_ORIGIN}/films/${filmId}`;
  const titleMatch = html.match(/<title>([^<]+)<\/title>/);
  const title = titleMatch
    ? decodeHtmlEntities(
        titleMatch[1].replace(/\s*-\s*ReYohoho\s*$/, '').trim()
      )
    : `Фильм ${filmId}`;

  const players = parseAllPlayers(html, filmId);
  const defaultPlayer =
    players.find((player) => player.id === 'videoseed') ||
    players.find((player) => player.type === 'iframe') ||
    players[0];

  return {
    filmId,
    title,
    pageUrl: url,
    players,
    activePlayerId: defaultPlayer.id,
    embedUrl: resolvePlayerUrl(defaultPlayer, filmId, url)
  };
}

async function searchMovies(query, service) {
  const resolvedService = service || (await getVideoService());
  if (resolvedService === 'matrix') {
    return [];
  }
  if (resolvedService === 'aprel') {
    return searchAprelMovies(query);
  }
  return searchReyohohoMovies(query);
}

async function getPlayerEmbed(filmId, service) {
  const resolvedService =
    resolveVideoService(filmId, service) || (await getVideoService());

  if (resolvedService === 'aprel') {
    return getAprelPlayerEmbed(filmId);
  }

  if (resolvedService === 'matrix') {
    return getMatrixPlayerEmbed(filmId);
  }

  return getReyohohoPlayerEmbed(filmId);
}

const embedWarmups = new Map();

function cookieApplyUrl(cookie) {
  const host = String(cookie.domain || '').replace(/^\./, '');
  const protocol = cookie.secure ? 'https:' : 'http:';
  return `${protocol}//${host}${cookie.path || '/'}`;
}

async function copyEmbedCookies(rawUrl) {
  const cookies = await chrome.cookies.getAll({ url: rawUrl });
  await Promise.all(
    cookies.map((cookie) => {
      const details = {
        url: cookieApplyUrl(cookie),
        name: cookie.name,
        value: cookie.value,
        path: cookie.path || '/',
        secure: true,
        httpOnly: cookie.httpOnly,
        sameSite: 'no_restriction',
        partitionKey: {
          topLevelSite: 'https://twitch.tv',
          hasCrossSiteAncestor: true
        }
      };
      if (!cookie.hostOnly && cookie.domain) {
        details.domain = cookie.domain;
      }
      if (cookie.expirationDate) {
        details.expirationDate = cookie.expirationDate;
      }
      return chrome.cookies.set(details).catch(() => {
        const fallback = { ...details };
        fallback.partitionKey = { topLevelSite: 'https://twitch.tv' };
        return chrome.cookies.set(fallback);
      });
    })
  );
  return cookies.length;
}

async function readEmbedCheck(tabId) {
  const [result] = await chrome.scripting.executeScript({
    target: { tabId },
    func: () => {
      const html = document.documentElement ? document.documentElement.innerHTML : '';
      const blocked = html.includes('/include/wsdk.js') || html.includes('"confirmation"');
      const rich = Boolean(
        document.body &&
          (document.body.querySelector('iframe, video, canvas') ||
            (document.body.innerText || '').trim().length > 40)
      );
      return {
        blocked,
        rich,
        complete: document.readyState === 'complete'
      };
    }
  });
  return result?.result || null;
}

async function waitForHumanCheck(tabId) {
  const started = Date.now();
  let sawChallenge = false;
  while (Date.now() - started < 120000) {
    try {
      await chrome.tabs.get(tabId);
    } catch {
      return 'closed';
    }
    try {
      const state = await readEmbedCheck(tabId);
      if (state?.blocked) {
        sawChallenge = true;
      } else if (state?.complete && sawChallenge && state.rich) {
        return 'ready';
      }
    } catch {
      /* страница ещё открывается */
    }
    await sleepMs(500);
  }
  return 'timeout';
}

async function warmEmbed() {
  return { ok: true, skipped: true };
}

function preparePlayerFrame(rawUrl) {
  const pending = embedWarmups.get(rawUrl);
  if (pending) {
    return pending;
  }
  const job = warmEmbed(rawUrl).finally(() => {
    embedWarmups.delete(rawUrl);
  });
  embedWarmups.set(rawUrl, job);
  return job;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === 'preparePlayerFrame') {
    preparePlayerFrame(message.url)
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'searchMovies') {
    searchMovies(message.query, message.service)
      .then((results) => sendResponse({ ok: true, results }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'getPlayerEmbed') {
    getPlayerEmbed(message.filmId, message.service)
      .then((data) => sendResponse({ ok: true, data }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'resolveMatrixFilmId') {
    resolveMatrixKinopoiskId(message.filmId)
      .then((kpId) => sendResponse({ ok: true, kpId }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'isolateVibixFrame') {
    const tabId = sender.tab?.id;
    if (!tabId) {
      sendResponse({ ok: false, error: 'Вкладка не найдена' });
      return false;
    }

    isolateVibixInTab(tabId)
      .then(() => sendResponse({ ok: true }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'joinWatchParty') {
    const tabId = message.tabId || sender.tab?.id;
    if (!tabId) {
      sendResponse({ ok: false, error: 'Вкладка не найдена' });
      return false;
    }

    joinWatchPartyInTab(tabId, message.filmId)
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'leaveWatchParty') {
    const tabId = message.tabId || sender.tab?.id;
    if (!tabId) {
      sendResponse({ ok: false, error: 'Вкладка не найдена' });
      return false;
    }

    leaveWatchPartyInTab(tabId)
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'createYoutubeRoom') {
    RYH_WatchParty.createWatchPartyRoom()
      .then(async (room) => {
        const youtubeRoomState = {
          roomId: room.roomId,
          roomUrl: room.roomUrl,
          slug: room.slug
        };
        await chrome.storage.local.set({ youtubeRoomState });
        sendResponse({ ok: true, data: youtubeRoomState });
      })
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'addToWatchPartyQueue') {
    const roomId = message.roomId;
    const videoUrl = message.videoUrl;

    RYH_WatchParty.addVideoToWatchPartyQueue(roomId, videoUrl)
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'clearYoutubeRoom') {
    RYH_WatchParty.disconnectWatchPartySockets()
      .then(async () => {
        await chrome.storage.local.remove('youtubeRoomState');
        sendResponse({ ok: true });
      })
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'setWatchpartyControlsVisible') {
    const tabId = sender.tab?.id;
    if (!tabId) {
      sendResponse({ ok: false, error: 'Вкладка не найдена' });
      return false;
    }

    setWatchPartyControlsVisibleInTab(tabId, Boolean(message.visible))
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'resetWatchpartyLayout') {
    const tabId = sender.tab?.id;
    if (!tabId) {
      sendResponse({ ok: false, error: 'Вкладка не найдена' });
      return false;
    }

    resetWatchPartyLayoutInTab(tabId)
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'getWatchpartyVideoTitle') {
    const tabId = sender.tab?.id;
    if (!tabId) {
      sendResponse({ ok: false, error: 'Вкладка не найдена' });
      return false;
    }

    getWatchPartyVideoTitleInTab(tabId)
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'skipWatchPartyVideo') {
    const tabId = sender.tab?.id;
    if (!tabId) {
      sendResponse({ ok: false, error: 'Вкладка не найдена' });
      return false;
    }

    skipWatchPartyVideoInTab(tabId)
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'getYoutubeJoinState') {
    findLiveYoutubeSession()
      .then(async (session) => {
        if (session) {
          sendResponse({
            ok: true,
            joined: true,
            roomId: session.roomId,
            roomUrl: session.roomUrl
          });
          return;
        }

        await clearYoutubeSessionIfNoLiveTab();
        sendResponse({ ok: true, joined: false, roomId: null, roomUrl: '' });
      })
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'getRutubeJoinState') {
    findLiveRutubeSession()
      .then((session) => {
        if (session) {
          sendResponse({
            ok: true,
            joined: true,
            filmId: session.filmId,
            title: session.title,
            queueLength: session.queueLength,
            syncEnabled: session.syncEnabled,
            tabId: session.tabId
          });
          return;
        }

        sendResponse({ ok: true, joined: false, filmId: null, queueLength: 0 });
      })
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'addToRutubeQueue') {
    findLiveRutubeSession()
      .then(async (session) => {
        let tabs;
        if (session) {
          tabs = [{ id: session.tabId }];
        } else {
          const all = await chrome.tabs.query({ url: TWITCH_TAB_URLS });
          const [active] = await chrome.tabs.query({
            active: true,
            currentWindow: true
          });
          tabs = [];
          if (active?.id && all.some((tab) => tab.id === active.id)) {
            tabs.push({ id: active.id });
          }
          for (const tab of all) {
            if (tab.id && tab.id !== active?.id) {
              tabs.push({ id: tab.id });
            }
          }
        }

        let lastError =
          'Откройте Twitch и нажмите «Заменить на Rutube» в расширении';
        for (const tab of tabs) {
          if (!tab.id) {
            continue;
          }

          try {
            const response = await chrome.tabs.sendMessage(tab.id, {
              type: 'addToRutubeQueue',
              videoId: message.videoId,
              title: message.title || '',
              videoUrl: message.videoUrl || ''
            });
            if (response?.ok) {
              notifyRutubeQueueTabs();
              sendResponse(response);
              return;
            }
            lastError = response?.error || lastError;
          } catch (error) {
            lastError = error?.message || lastError;
          }
        }

        sendResponse({ ok: false, error: lastError });
      })
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'ensurePlayerBridgeInTab') {
    const tabId = message.tabId || sender.tab?.id;
    if (!tabId) {
      sendResponse({ ok: false, error: 'Вкладка не найдена' });
      return false;
    }

    ensurePlayerBridgesInTab(tabId)
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'joinPlayerSync') {
    const tabId = message.tabId || sender.tab?.id;
    if (!tabId) {
      sendResponse({ ok: false, error: 'Вкладка не найдена' });
      return false;
    }

    joinPlayerSyncInTab(tabId, {
      service: message.service,
      filmId: message.filmId
    })
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'rejoinPlayerSync') {
    const tabId = message.tabId || sender.tab?.id;
    if (!tabId) {
      sendResponse({ ok: false, error: 'Вкладка не найдена' });
      return false;
    }

    rejoinPlayerSyncInTab(tabId, {
      service: message.service,
      filmId: message.filmId
    })
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'leavePlayerSync') {
    const tabId = message.tabId || sender.tab?.id;
    if (!tabId) {
      sendResponse({ ok: false, error: 'Вкладка не найдена' });
      return false;
    }

    leavePlayerSyncInTab(tabId)
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'playerSyncSeekDelta') {
    const tabId = message.tabId || sender.tab?.id;
    if (!tabId) {
      sendResponse({ ok: false, error: 'Вкладка не найдена' });
      return false;
    }

    playerSyncSeekDeltaInTab(tabId, message.delta)
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'playerSyncBroadcastPlayback') {
    const tabId = message.tabId || sender.tab?.id;
    if (!tabId) {
      sendResponse({ ok: false, error: 'Вкладка не найдена' });
      return false;
    }

    playerSyncBroadcastPlaybackInTab(tabId)
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'playerSyncRutubeEvent') {
    const tabId = message.tabId || sender.tab?.id;
    if (!tabId) {
      sendResponse({ ok: false, error: 'Вкладка не найдена' });
      return false;
    }

    playerSyncRutubeEventInTab(tabId, message.event)
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'getPlayerSyncState') {
    const tabId = message.tabId || sender.tab?.id;
    if (!tabId) {
      sendResponse({ ok: false, error: 'Вкладка не найдена' });
      return false;
    }

    getPlayerSyncStateInTab(tabId)
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'claimPlayerTab') {
    const tabId = sender.tab?.id;
    if (!tabId) {
      sendResponse({ ok: false });
      return false;
    }
    chrome.storage.session.get('playerOwnerTabId').then((stored) => {
      const prev = stored.playerOwnerTabId;
      chrome.storage.session.set({ playerOwnerTabId: tabId }).then(() => {
        if (prev && prev !== tabId) {
          chrome.tabs.sendMessage(prev, { type: 'releasePlayerOverlay' }).catch(() => {});
        }
        sendResponse({ ok: true });
      });
    });
    return true;
  }

  if (message.type === 'canRestorePlayerTab') {
    const tabId = sender.tab?.id;
    chrome.storage.session.get('playerOwnerTabId').then((stored) => {
      sendResponse({ ok: Boolean(tabId) && stored.playerOwnerTabId === tabId });
    });
    return true;
  }

  if (message.type === 'releasePlayerTab') {
    const tabId = sender.tab?.id;
    chrome.storage.session.get('playerOwnerTabId').then((stored) => {
      if (!tabId || stored.playerOwnerTabId === tabId) {
        chrome.storage.session.remove('playerOwnerTabId').catch(() => {});
      }
      sendResponse({ ok: true });
    });
    return true;
  }

  return false;
});

const PIH_ORIGIN = 'https://suseqa.moe';
const PIH_ALARM = 'pih-live-poll';

let pihPollInFlight = false;

function ensurePihAlarm() {
  chrome.alarms.create(PIH_ALARM, { periodInMinutes: 0.5 });
}

async function pollPihLive() {
  if (pihPollInFlight) {
    return;
  }
  pihPollInFlight = true;
  try {
    await chrome.storage.local.set({ pihLastPollAt: Date.now() });
    const response = await fetch(`${PIH_ORIGIN}/api/live/status`, {
      method: 'GET',
      cache: 'no-store',
      headers: { Accept: 'application/json' }
    });
    if (!response.ok) {
      return;
    }

    const data = await response.json();
    if (!data?.live || !data.sessionId) {
      chrome.action.setBadgeText({ text: '' }).catch(() => {});
      return;
    }

    const sessionId = String(data.sessionId);
    const stored = await chrome.storage.local.get('pihDesktopSessionId');
    if (stored.pihDesktopSessionId === sessionId) {
      return;
    }

    await presentPihLive(sessionId);
    await chrome.storage.local.set({ pihDesktopSessionId: sessionId });
  } catch {
    /* сайт недоступен или уведомления запрещены — следующая проверка повторит */
  } finally {
    pihPollInFlight = false;
  }
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === PIH_ALARM) {
    return pollPihLive();
  }
});

async function presentPihLive(sessionId) {
  chrome.action.setBadgeBackgroundColor({ color: '#9147ff' }).catch(() => {});
  chrome.action.setBadgeText({ text: 'LIVE' }).catch(() => {});

  chrome.notifications
    .create(`pih-live-${sessionId}`, {
      type: 'basic',
      iconUrl: 'icons/icon128.png',
      title: 'PIH',
      message: 'Трансляция началась',
      requireInteraction: true
    })
    .catch(() => {});

  const tabs = await chrome.tabs.query({
    url: ['https://www.twitch.tv/*', 'https://twitch.tv/*']
  });
  let shownOnTwitch = 0;
  await Promise.all(
    tabs.map(async (tab) => {
      if (!tab.id) {
        return;
      }
      try {
        const response = await chrome.tabs.sendMessage(tab.id, {
          type: 'pihLiveStarted',
          sessionId
        });
        if (response?.ok) {
          shownOnTwitch += 1;
        }
      } catch {
        /* на этой вкладке ещё нет скрипта */
      }
    })
  );

  if (shownOnTwitch > 0) {
    return;
  }

  const noticeUrl = chrome.runtime.getURL('pih-notice.html');
  try {
    const open = await chrome.windows.getAll({ populate: true, windowTypes: ['popup'] });
    const already = open.some((win) =>
      (win.tabs || []).some((tab) => tab.url === noticeUrl)
    );
    if (already) {
      return;
    }
  } catch {
    /* список окон недоступен — окно всё равно откроем */
  }

  await chrome.windows.create({
    url: noticeUrl,
    type: 'popup',
    width: 380,
    height: 168,
    focused: true
  });
}

chrome.notifications.onClicked.addListener((notificationId) => {
  if (!String(notificationId).startsWith('pih-live')) {
    return;
  }
  chrome.tabs.create({ url: `${PIH_ORIGIN}/live` });
});

chrome.runtime.onInstalled.addListener(() => {
  ensurePihAlarm();
  return pollPihLive();
});

chrome.runtime.onStartup.addListener(() => {
  ensurePihAlarm();
  return pollPihLive();
});

ensurePihAlarm();
importScripts('extension-update.js');
