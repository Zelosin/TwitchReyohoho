const EXTENSION_ORIGIN = 'https://suseqa.moe';
const EXTENSION_UPDATE_ALARM = 'reyohoho-extension-update';
const EXTENSION_HANDLE_DB = 'reyohoho-extension-update';

function extensionCurrentVersion() {
  return chrome.runtime.getManifest().version;
}

function compareExtensionVersions(left, right) {
  const a = String(left || '').split('.').map((part) => parseInt(part, 10) || 0);
  const b = String(right || '').split('.').map((part) => parseInt(part, 10) || 0);
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i += 1) {
    const diff = (a[i] || 0) - (b[i] || 0);
    if (diff) {
      return diff;
    }
  }
  return 0;
}

function openExtensionHandleDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(EXTENSION_HANDLE_DB, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('kv');
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function saveExtensionDirectory(handle) {
  const db = await openExtensionHandleDb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction('kv', 'readwrite');
    tx.objectStore('kv').put(handle, 'directory');
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

async function loadExtensionDirectory() {
  const db = await openExtensionHandleDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('kv', 'readonly');
      const request = tx.objectStore('kv').get('directory');
      request.onsuccess = () => resolve(request.result || null);
      request.onerror = () => reject(request.error);
    });
  } finally {
    db.close();
  }
}

function decodeExtensionFile(data) {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function extensionPathParts(path) {
  const parts = String(path || '').replace(/\\/g, '/').split('/').filter(Boolean);
  if (!parts.length || parts.some((part) => part === '.' || part === '..')) {
    throw new Error('Недопустимый путь в обновлении');
  }
  return parts;
}

async function writeExtensionPackage(root, files) {
  const ordered = [...files].sort((left, right) => {
    return Number(left.path === 'manifest.json') - Number(right.path === 'manifest.json');
  });
  for (const file of ordered) {
    const parts = extensionPathParts(file.path);
    let directory = root;
    for (let i = 0; i < parts.length - 1; i += 1) {
      directory = await directory.getDirectoryHandle(parts[i], { create: true });
    }
    const handle = await directory.getFileHandle(parts[parts.length - 1], { create: true });
    const writable = await handle.createWritable();
    await writable.write(decodeExtensionFile(file.data));
    await writable.close();
  }
}

async function extensionCanWrite(handle) {
  if (!handle || !handle.queryPermission) {
    return false;
  }
  const perm = await handle.queryPermission({ mode: 'readwrite' });
  return perm === 'granted';
}

let extensionUpdateInFlight = false;

async function fetchExtensionVersion() {
  const response = await fetch(`${EXTENSION_ORIGIN}/api/extension/version?t=${Date.now()}`, {
    cache: 'no-store',
    headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' }
  });
  if (!response.ok) {
    throw new Error('Сервер не ответил');
  }
  const body = await response.json();
  return body && body.version ? String(body.version) : '';
}

function notifyExtensionUpdate(message) {
  chrome.notifications.create(`reyohoho-update-${Date.now()}`, {
    type: 'basic',
    iconUrl: 'icons/icon128.png',
    title: 'Twitch ReYohoho',
    message
  });
}

async function installExtensionUpdate(handle) {
  const response = await fetch(`${EXTENSION_ORIGIN}/api/extension/code?t=${Date.now()}`, {
    cache: 'no-store',
    headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' }
  });
  if (!response.ok) {
    throw new Error('Не удалось скачать обновление');
  }
  const pkg = await response.json();
  const current = extensionCurrentVersion();
  const latest = pkg && pkg.version ? String(pkg.version) : '';
  if (!pkg || !pkg.files || !pkg.files.length || compareExtensionVersions(latest, current) <= 0) {
    return { updated: false, current, latest };
  }
  await writeExtensionPackage(handle, pkg.files);
  await chrome.storage.local.set({ extensionUpdateAttempt: latest });
  await chrome.storage.local.remove('extensionUpdateLatest');
  notifyExtensionUpdate(`Версия ${latest} записана. Если номер не сменился, выбрана не папка расширения.`);
  chrome.runtime.reload();
  return { updated: true, current, latest };
}

async function reportWrongExtensionFolder() {
  const stored = await chrome.storage.local.get('extensionUpdateAttempt');
  const attempted = stored.extensionUpdateAttempt;
  if (!attempted) {
    return;
  }
  await chrome.storage.local.remove('extensionUpdateAttempt');
  if (compareExtensionVersions(attempted, extensionCurrentVersion()) > 0) {
    notifyExtensionUpdate(
      `Версия осталась ${extensionCurrentVersion()}. Нужна папка из chrome://extensions, строка «Загружено без упаковки», а не новая пустая.`
    );
  }
}

async function checkExtensionUpdate() {
  if (extensionUpdateInFlight) {
    return { ok: true, updated: false, message: 'Проверка уже идёт' };
  }
  extensionUpdateInFlight = true;
  const current = extensionCurrentVersion();
  try {
    const latest = await fetchExtensionVersion();
    if (!latest || compareExtensionVersions(latest, current) <= 0) {
      await chrome.storage.local.remove('extensionUpdateLatest');
      return {
        ok: true,
        updated: false,
        current,
        latest: latest || current,
        message: latest ? `На сервере ${latest}` : 'На сервере нет версии'
      };
    }
    const handle = await loadExtensionDirectory();
    if (!(await extensionCanWrite(handle))) {
      await chrome.storage.local.set({ extensionUpdateLatest: latest });
      return {
        ok: true,
        updated: false,
        needsFolder: true,
        current,
        latest,
        message: `На сервере ${latest}. Выберите папку расширения`
      };
    }
    const installed = await installExtensionUpdate(handle);
    return { ok: true, ...installed, message: installed.updated ? '' : `На сервере ${installed.latest || latest}` };
  } catch (error) {
    return { ok: false, current, message: error.message || 'Не удалось обновить' };
  } finally {
    extensionUpdateInFlight = false;
  }
}

function ensureExtensionUpdateAlarm() {
  chrome.alarms.create(EXTENSION_UPDATE_ALARM, { periodInMinutes: 60 });
}

const extensionIsWorker = typeof ServiceWorkerGlobalScope !== 'undefined'
  && globalThis instanceof ServiceWorkerGlobalScope;

if (extensionIsWorker) {
  ensureExtensionUpdateAlarm();
  reportWrongExtensionFolder();

  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === EXTENSION_UPDATE_ALARM) {
      return checkExtensionUpdate();
    }
  });

  chrome.runtime.onInstalled.addListener(() => {
    ensureExtensionUpdateAlarm();
    return checkExtensionUpdate();
  });

  chrome.runtime.onStartup.addListener(() => {
    ensureExtensionUpdateAlarm();
    return checkExtensionUpdate();
  });

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || message.type !== 'extensionUpdate') {
      return false;
    }
    checkExtensionUpdate()
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, message: error.message || 'Не удалось обновить' }));
    return true;
  });
}
