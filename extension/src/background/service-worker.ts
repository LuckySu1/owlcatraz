import { chromeStorageAdapter } from '../lib/enrich';
import { loadSettings } from '../lib/settings';
import { decodeUserIdFromJwt, fetchUserProfile, readJwtCookie } from '../lib/duolingo';
import { extractCurrentCourse, runFullSync, type SyncProgress } from '../lib/sync';
import { resolveDeckName } from '../lib/lang/registry';
import type {
  PopupMessage,
  StartSyncAck,
  StartSyncMessage,
  StatusMessage,
  SyncJobSnapshot,
} from '../lib/messages';

// Duolingo's API rejects POSTs whose Origin header is `chrome-extension://…`
// with a bare 403. Stripping the Origin header on duolingo.com requests
// initiated by this service worker (and only this service worker) makes the
// extension's authenticated calls succeed without modifying the user's
// normal browsing traffic.
//
// Registered as a *session* rule rather than a static rule in the manifest
// because Chrome MV3 rejects `tabIds` / `excludedTabIds` on static DNR
// rules — those scoping keys are session-rule-only. `tabIds: [-1]` is
// `chrome.tabs.TAB_ID_NONE`, which matches requests not tied to any tab
// (i.e. service-worker fetches).
//
// Session rules are cleared when the browser quits, so this needs to run on
// every service-worker startup — `onInstalled` for first install / reload,
// `onStartup` for browser launch. Re-registration is made idempotent by
// removing the rule id before re-adding it; a second registration without
// removal would fail with a duplicate-id error.
const DNR_RULE_ID_ORIGIN_STRIP = 1;

async function registerOriginStripRule(): Promise<void> {
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [DNR_RULE_ID_ORIGIN_STRIP],
    addRules: [
      {
        id: DNR_RULE_ID_ORIGIN_STRIP,
        priority: 1,
        action: {
          type: chrome.declarativeNetRequest.RuleActionType.MODIFY_HEADERS,
          requestHeaders: [
            {
              header: 'origin',
              operation: chrome.declarativeNetRequest.HeaderOperation.REMOVE,
            },
          ],
        },
        condition: {
          urlFilter: '||duolingo.com/',
          resourceTypes: [chrome.declarativeNetRequest.ResourceType.XMLHTTPREQUEST],
          tabIds: [-1],
        },
      },
    ],
  });
  // One log line per registration so future Chrome-version regressions in
  // DNR validation leave a breadcrumb in the service-worker console for
  // diagnosis.
  const chromeVersion = navigator.userAgent.match(/Chrome\/(\S+)/)?.[1] ?? 'unknown';
  console.info(
    `owlcatraz: registered DNR session rule (Chrome ${chromeVersion}, rule id ${String(DNR_RULE_ID_ORIGIN_STRIP)})`,
  );
}

chrome.runtime.onInstalled.addListener(() => {
  void registerOriginStripRule();
});

chrome.runtime.onStartup.addListener(() => {
  void registerOriginStripRule();
});

function postToPopup(message: object): void {
  // Popup may already be closed by the time progress events fire; swallow the
  // "Could not establish connection. Receiving end does not exist" error rather
  // than tearing down the in-flight sync.
  chrome.runtime.sendMessage(message).catch(() => {});
}

const JOB_STORAGE_KEY = 'owlcatraz:sync-job:v1';
const RESUME_ALARM_NAME = 'owlcatraz-resume-sync';
let syncInFlight = false;
let resumeCheckInFlight = false;

async function readPersistedJob(): Promise<SyncJobSnapshot | null> {
  const stored = await chrome.storage.local.get(JOB_STORAGE_KEY);
  const job = stored[JOB_STORAGE_KEY] as SyncJobSnapshot | undefined;
  if (
    !job ||
    typeof job !== 'object' ||
    typeof job.id !== 'string' ||
    !['running', 'complete', 'failed'].includes(job.status)
  )
    return null;
  return job;
}

async function writePersistedJob(job: SyncJobSnapshot): Promise<void> {
  await chrome.storage.local.set({ [JOB_STORAGE_KEY]: job });
}

function userFacingError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/HTTP 401/.test(message)) return 'DeepSeek API Key 无效（HTTP 401）。请检查 API Key 后重试。';
  if (/HTTP 402/.test(message)) return 'DeepSeek API 余额不足（HTTP 402）。请检查账户余额。';
  if (/HTTP 429/.test(message))
    return '请求频率受限（HTTP 429）。请稍后重试；已缓存内容和已写入卡片会保留。';
  if (/AnkiConnect request|AnkiConnect HTTP/.test(message))
    return `AnkiConnect 连接失败：${message}。请检查 Anki 和 AnkiConnect。`;
  if (/Not logged in/.test(message)) return 'Duolingo 登录状态已失效，请重新登录。';
  return message;
}

async function runPersistedJob(
  job: SyncJobSnapshot,
  settings: import('../lib/settings').Settings,
  resumed: boolean,
): Promise<void> {
  if (syncInFlight) return;
  syncInFlight = true;
  let latest = job;
  let persistence = Promise.resolve();
  try {
    await chrome.alarms.create(RESUME_ALARM_NAME, { periodInMinutes: 0.5 });
    await writePersistedJob(latest);
    const onProgress = (progress: SyncProgress): void => {
      latest = { ...latest, status: 'running', progress, updatedAt: Date.now() };
      persistence = persistence.then(() => writePersistedJob(latest));
      console.info(`owlcatraz: [${progress.step}] ${progress.message}`);
      postToPopup({ type: 'progress', progress });
    };
    const deckName = resolveDeckName(settings.deckNames, job.language);
    const result = await runFullSync({
      apiKey: settings.apiKey,
      deckName,
      skipAudio: settings.skipAudio,
      language: job.language,
      refreshLexemes: resumed ? false : job.refreshLexemes === true,
      ankiBatchSize: settings.ankiBatchSize,
      cookies: chrome.cookies,
      storage: chromeStorageAdapter(),
      fetchImpl: fetch.bind(globalThis),
      onProgress,
    });
    await persistence;
    latest = {
      ...latest,
      status: 'complete',
      progress: { step: 'audio', current: 1, total: 1, message: '同步完成。' },
      result,
      error: null,
      updatedAt: Date.now(),
    };
    await writePersistedJob(latest);
    await chrome.alarms.clear(RESUME_ALARM_NAME);
    console.info('owlcatraz: sync completed', result.anki);
    postToPopup({ type: 'syncResult', result });
  } catch (error) {
    await persistence.catch(() => {});
    const message = userFacingError(error);
    latest = { ...latest, status: 'failed', error: message, updatedAt: Date.now() };
    await writePersistedJob(latest).catch(() => {});
    await chrome.alarms.clear(RESUME_ALARM_NAME);
    console.error('owlcatraz: sync failed', error);
    postToPopup({ type: 'syncError', error: message });
  } finally {
    syncInFlight = false;
  }
}

async function dispatchStartSync(message: StartSyncMessage): Promise<StartSyncAck> {
  if (syncInFlight) return { accepted: false };
  const previous = await readPersistedJob();
  if (previous?.status === 'running') return { accepted: false };
  await chrome.storage.local.set({
    'settings:apiKey': message.settings.apiKey,
    'settings:decks': message.settings.deckNames,
    'settings:skipAudio': message.settings.skipAudio,
    'settings:ankiBatchSize': message.settings.ankiBatchSize,
  });
  const now = Date.now();
  const job: SyncJobSnapshot = {
    id: `${String(now)}-${message.language}`,
    status: 'running',
    language: message.language,
    refreshLexemes: message.refreshLexemes === true,
    progress: null,
    error: null,
    updatedAt: now,
  };
  await writePersistedJob(job);
  await chrome.alarms.create(RESUME_ALARM_NAME, { periodInMinutes: 0.5 });
  void runPersistedJob(job, message.settings, false);
  return { accepted: true };
}

async function resumePersistedJob(): Promise<void> {
  if (syncInFlight || resumeCheckInFlight) return;
  resumeCheckInFlight = true;
  try {
    const job = await readPersistedJob();
    if (!job || job.status !== 'running') return;
    const settings = await loadSettings(chromeStorageAdapter());
    if (!settings.apiKey) {
      await writePersistedJob({
        ...job,
        status: 'failed',
        error: '后台恢复时没有找到 DeepSeek API Key。重新保存设置后再继续。',
        updatedAt: Date.now(),
      });
      await chrome.alarms.clear(RESUME_ALARM_NAME);
      return;
    }
    await runPersistedJob(job, settings, true);
  } finally {
    resumeCheckInFlight = false;
  }
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === RESUME_ALARM_NAME) void resumePersistedJob();
});
void resumePersistedJob().catch((error: unknown) =>
  console.error('owlcatraz: recovery check failed', error),
);

async function handleGetStatus(): Promise<StatusMessage> {
  const syncJob = await readPersistedJob();
  let jwt: string | null;
  try {
    jwt = await readJwtCookie(chrome.cookies);
  } catch {
    return notLoggedIn(syncJob);
  }
  if (jwt === null) return notLoggedIn(syncJob);

  let userId: string;
  try {
    userId = decodeUserIdFromJwt(jwt);
  } catch {
    // Cookie present but unparseable — effectively "not logged in", because a
    // fresh duolingo.com sign-in is the recovery path.
    return notLoggedIn(syncJob);
  }

  try {
    const profile = await fetchUserProfile({
      jwt,
      userId,
      fetchImpl: fetch.bind(globalThis),
    });
    const course = extractCurrentCourse(profile);
    return {
      type: 'status',
      loggedIn: true,
      userId,
      courseLanguage: course?.learningLanguage ?? null,
      fromLanguage: course?.fromLanguage ?? null,
      error: null,
      syncJob,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      type: 'status',
      loggedIn: true,
      userId,
      courseLanguage: null,
      fromLanguage: null,
      error: `Could not read your Duolingo profile: ${message}`,
      syncJob,
    };
  }
}

function notLoggedIn(syncJob: SyncJobSnapshot | null): StatusMessage {
  return {
    type: 'status',
    loggedIn: false,
    userId: null,
    courseLanguage: null,
    fromLanguage: null,
    error: null,
    syncJob,
  };
}

chrome.runtime.onMessage.addListener(
  (
    msg: PopupMessage,
    _sender,
    sendResponse: (response: StatusMessage | StartSyncAck) => void,
  ): boolean => {
    if (msg.type === 'getStatus') {
      void handleGetStatus().then(sendResponse);
      return true;
    }
    if (msg.type === 'startSync') {
      void dispatchStartSync(msg)
        .then(sendResponse)
        .catch((error: unknown) => {
          console.error('owlcatraz: could not persist sync job', error);
          sendResponse({ accepted: false });
        });
      return true;
    }
    return false;
  },
);
