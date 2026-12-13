// Media multi-session local ledger tests
// Run with: node tests/unit/media-timing-framework.test.js

'use strict';

const fs = require('fs');
const path = require('path');

class MockStorage {
  constructor() { this.data = {}; }
  reset() { this.data = {}; }
  async get(keys) {
    if (keys == null) return { ...this.data };
    if (Array.isArray(keys)) {
      const out = {};
      keys.forEach((key) => { out[key] = this.data[key]; });
      return out;
    }
    if (typeof keys === 'string') return { [keys]: this.data[keys] };
    const out = {};
    Object.keys(keys || {}).forEach((key) => { out[key] = this.data[key] ?? keys[key]; });
    return out;
  }
  async set(obj) { Object.assign(this.data, obj); }
  async remove(keys) {
    for (const key of Array.isArray(keys) ? keys : [keys]) delete this.data[key];
  }
}

const localStorage = new MockStorage();
global.chrome = { storage: { local: localStorage } };

function loadProdModule(relPath, exportNames, injected = {}) {
  const abs = path.join(__dirname, '..', '..', 'extension', relPath);
  let code = fs.readFileSync(abs, 'utf8');
  code = code.replace(/^\s*import[\s\S]*?;\s*$/gm, '');
  code = code.replace(/export\s+async\s+function\s+/g, 'async function ');
  code = code.replace(/export\s+function\s+/g, 'function ');
  code = code.replace(/export\s+const\s+/g, 'const ');
  code = code.replace(/export\s*\{[^}]*\};?\s*$/gm, '');
  const injectedKeys = Object.keys(injected);
  const prelude = injectedKeys.length ? `const { ${injectedKeys.join(', ')} } = __injected;\n` : '';
  const factory = new Function('__injected', `${prelude}${code}\nreturn { ${exportNames.join(', ')} };`);
  return factory(injected);
}

const mediaApi = loadProdModule('runtime/media-session.js', [
  'applyMediaFacts',
  'classifyMediaFact',
  'closeMediaForTab',
  'closeMediaSession',
  'getDailyMediaStats',
  'getHourlyMediaStats',
  'getPendingMediaSegments',
  'getPendingDailyMediaStats',
  'getPendingHourlyMediaStats',
  'buildMediaSegmentsUploadPayload',
  'buildDailyMediaStatsUploadPayload',
  'buildHourlyMediaStatsUploadPayload',
  'markMediaSegmentsUploaded',
  'markDailyMediaStatsUploaded',
  'markHourlyMediaStatsUploaded',
  'markDailyMediaStatsUploadFailed',
  'markHourlyMediaStatsUploadFailed',
  'reconcileDailyMediaStatsOutbox',
  'reconcileHourlyMediaStatsOutbox',
  'rebuildHourlyMediaStats',
  'getMediaSession',
  'closeForbiddenPiPSessionsForTab',
  'getMediaFrameFacts',
  'getMediaFact',
  'getMediaFacts',
  'getFreshContentMediaFact',
  'getMediaSessions',
  'getMediaSegments',
  'runMediaPeriodicCheckpoint',
  'splitOpenMediaSessionsAtModeBoundary',
  'pruneMediaStorage',
  'recoverMediaSessionsOnLifecycle',
  '__resetMediaSessionForTest',
], {
  getCachedEffectiveMode: () => 'study',
  resolveSettlementIdentity: async () => ({ profileId: 'media-profile-1', deviceId: 'media-device-1' }),
  normalizeUploadErrorCode: (error) => /503|service unavailable/i.test(String(error || '')) ? 'http_503' : String(error || 'unknown_error'),
});

function check(name, condition, details = '') {
  if (!condition) throw new Error(`${name}${details ? `: ${details}` : ''}`);
}

function resetAll() {
  localStorage.reset();
  mediaApi.__resetMediaSessionForTest();
}

async function segments() {
  return Object.values(await mediaApi.getMediaSegments());
}

function videoFact(tabId, domain, overrides = {}) {
  return {
    tabId,
    frameId: overrides.frameId ?? 0,
    windowId: overrides.windowId ?? 10,
    domain,
    playing: true,
    audible: overrides.audible ?? true,
    mediaKind: 'video',
    visibleMediaCount: overrides.visibleMediaCount ?? 1,
    muted: overrides.muted === true,
    isPiP: false,
    isActiveTab: overrides.isActiveTab ?? true,
    isWindowFocused: overrides.isWindowFocused ?? true,
    windowState: overrides.windowState || 'normal',
    documentVisible: overrides.documentVisible ?? true,
    evidenceTier: 'content',
    source: overrides.source || 'dom_media_event',
  };
}

function audioFact(tabId, domain, overrides = {}) {
  return {
    tabId,
    frameId: overrides.frameId ?? 'tab',
    windowId: overrides.windowId ?? 10,
    domain,
    playing: true,
    audible: overrides.audible ?? true,
    mediaKind: 'audio',
    isPiP: false,
    isActiveTab: overrides.isActiveTab ?? false,
    isWindowFocused: overrides.isWindowFocused ?? true,
    windowState: overrides.windowState || 'normal',
    documentVisible: overrides.documentVisible ?? (overrides.evidenceTier === 'content'),
    evidenceTier: overrides.evidenceTier || 'audible_fallback',
    source: overrides.source || 'tabs_api_audible',
  };
}

function stoppedFact(tabId, domain, overrides = {}) {
  return {
    tabId,
    frameId: overrides.frameId,
    windowId: overrides.windowId ?? 10,
    domain,
    playing: false,
    audible: false,
    mediaKind: null,
    isPiP: false,
    isActiveTab: overrides.isActiveTab ?? true,
    isWindowFocused: overrides.isWindowFocused ?? true,
    windowState: overrides.windowState || 'normal',
    evidenceTier: overrides.evidenceTier || (Number.isInteger(overrides.frameId) ? 'content' : 'audible_fallback'),
    source: overrides.source || 'dom_media_event',
  };
}

async function testClassifierRules() {
  resetAll();
  check('active normal video is foregroundVideo',
    mediaApi.classifyMediaFact(videoFact(1, 'video.example.com')).mediaClass === 'foregroundVideo');
  check('minimized active video is backgroundVideo',
    mediaApi.classifyMediaFact(videoFact(1, 'video.example.com', { windowState: 'minimized' })).mediaClass === 'backgroundVideo');
  check('inactive audio is backgroundAudio',
    mediaApi.classifyMediaFact(audioFact(2, 'audio.example.com')).mediaClass === 'backgroundAudio');
  check('active audio is foregroundAudio',
    mediaApi.classifyMediaFact(audioFact(2, 'audio.example.com', { isActiveTab: true })).mediaClass === 'foregroundAudio');
  check('unfocused active audio is backgroundAudio',
    mediaApi.classifyMediaFact(audioFact(2, 'audio.example.com', { isActiveTab: true, isWindowFocused: false })).mediaClass === 'backgroundAudio');
  check('unfocused strong content video remains foregroundVideo',
    mediaApi.classifyMediaFact(videoFact(4, 'video.example.com', { isWindowFocused: false })).mediaClass === 'foregroundVideo');
  check('unfocused strong content audio remains foregroundAudio',
    mediaApi.classifyMediaFact(audioFact(5, 'audio.example.com', {
      frameId: 0,
      evidenceTier: 'content',
      isActiveTab: true,
      isWindowFocused: false,
    })).mediaClass === 'foregroundAudio');
  check('hidden strong content video is backgroundVideo',
    mediaApi.classifyMediaFact(videoFact(6, 'video.example.com', { isWindowFocused: false, documentVisible: false })).mediaClass === 'backgroundVideo');
  check('silent strong content audio is not foreground media',
    mediaApi.classifyMediaFact(audioFact(7, 'audio.example.com', {
      frameId: 0,
      evidenceTier: 'content',
      isActiveTab: true,
      isWindowFocused: false,
      audible: false,
    })).mediaClass === 'backgroundAudio');
  check('pip wins over video/audio',
    mediaApi.classifyMediaFact({ ...videoFact(3, 'pip.example.com'), isPiP: true }).mediaClass === 'pip');
}

async function testTwoTabsCountConcurrently() {
  resetAll();
  const base = 1778800000000;
  const facts = [
    audioFact(1, 'audio.example.com'),
    videoFact(2, 'video.example.com'),
  ];
  await mediaApi.applyMediaFacts(facts, 'mediaState', base);

  const sessions = await mediaApi.getMediaSessions();
  check('two media sessions are open', Object.keys(sessions).length === 2, JSON.stringify(sessions));

  await mediaApi.applyMediaFacts(facts, 'mediaState', base + 180_000);
  const checkpoint = await mediaApi.runMediaPeriodicCheckpoint(base + 180_000);
  check('checkpoint reports media windows', checkpoint.checkpointWindows === 2, JSON.stringify(checkpoint));

  const rows = await segments();
  check('two media segments are written', rows.length === 2, JSON.stringify(rows));
  check('concurrent duration totals 360s', rows.reduce((sum, row) => sum + row.durationSeconds, 0) === 360);
  check('foreground video class recorded', rows.some((row) => row.mediaClass === 'foregroundVideo'));
  check('background audio class recorded', rows.some((row) => row.mediaClass === 'backgroundAudio'));

  const daily = await mediaApi.getDailyMediaStats(rows[0].date);
  check('daily media stats exists', !!daily);
  check('daily media stats tracks domains', Object.keys(daily.domains).length === 2);
}

async function testVideoTakesPrecedenceWithinTab() {
  resetAll();
  const base = 1778801000000;
  await mediaApi.applyMediaFacts({
    ...videoFact(3, 'mixed.example.com'),
    audible: true,
    playing: true,
  }, 'mediaState', base);
  const sessions = await mediaApi.getMediaSessions();
  const open = Object.values(sessions);
  check('one same-tab media session is open', open.length === 1, JSON.stringify(sessions));
  check('same-tab video+audio is video', open[0].mediaClass === 'foregroundVideo', JSON.stringify(open[0]));
}

async function testRepeatedSameMediaFactDoesNotWriteSegment() {
  resetAll();
  const base = 1778801500000;
  await mediaApi.applyMediaFacts({ ...videoFact(13, 'repeat.example.com'), frameId: 1 }, 'mediaState', base);
  await mediaApi.applyMediaFacts({
    ...videoFact(13, 'repeat.example.com', { source: 'dom_media_poll' }),
    frameId: 1,
  }, 'mediaState', base + 30_000);

  const rows = await segments();
  const sessions = Object.values(await mediaApi.getMediaSessions());
  check('repeated unchanged MEDIA_STATE writes no segment', rows.length === 0, JSON.stringify(rows));
  check('repeated unchanged MEDIA_STATE keeps one open session', sessions.length === 1 && sessions[0].startTime === base, JSON.stringify(sessions));
}

async function testSubsecondMediaSessionDoesNotWriteZeroSecondSegment() {
  resetAll();
  const base = 1778800200000;
  await mediaApi.applyMediaFacts(videoFact(31, 'www.bilibili.com'), 'mediaState', base);
  await mediaApi.closeMediaForTab(31, 'tab_hidden', { now: base + 500 });
  const rows = await segments();
  check('subsecond media session does not write zero-second segment', rows.length === 0, JSON.stringify(rows));
}

async function testInvisibleVideoDoesNotOpenForegroundVideoSession() {
  resetAll();
  const base = 1778801750000;
  await mediaApi.applyMediaFacts(videoFact(14, 'hidden-video.example.com', {
    audible: false,
    muted: true,
    visibleMediaCount: 0,
  }), 'mediaState', base);

  check('invisible muted video has no classification', mediaApi.classifyMediaFact(videoFact(14, 'hidden-video.example.com', {
    audible: false,
    muted: true,
    visibleMediaCount: 0,
  })) === null);
  check('invisible muted video does not open media session', Object.keys(await mediaApi.getMediaSessions()).length === 0);
}

async function testOverlappingCheckpointAndEstimatedCloseIsTrimmed() {
  resetAll();
  const base = 1778801760000;
  await mediaApi.applyMediaFacts(videoFact(15, 'overlap.example.com'), 'mediaState', base);
  await mediaApi.applyMediaFacts(videoFact(15, 'overlap.example.com'), 'mediaState', base + 180_000);
  await mediaApi.runMediaPeriodicCheckpoint(base + 180_000);

  const sessions = await mediaApi.getMediaSessions();
  const [session] = Object.values(sessions);
  session.startTime = base;
  session.lastObservedAt = base + 600_000;
  await localStorage.set({ media_sessions_v2: { '15::foregroundVideo': session } });
  await mediaApi.runMediaPeriodicCheckpoint(base + 720_000);

  const rows = (await segments()).filter((row) => row.domain === 'overlap.example.com');
  const total = rows.reduce((sum, row) => sum + row.durationSeconds, 0);
  check('overlap scenario writes trimmed media segments only', rows.length === 2, JSON.stringify(rows));
  check('overlap scenario does not double count checkpoint window', total === 540, JSON.stringify(rows));
  check('estimated close segment starts after existing checkpoint', rows.some((row) => row.settlementReason === 'media_checkpoint_estimated_close' && row.startMs === base + 180_000), JSON.stringify(rows));
}

async function testPiPTakesPrecedence() {
  resetAll();
  const base = 1778802000000;
  const fact = { ...videoFact(4, 'pip.example.com'), isPiP: true };
  await mediaApi.applyMediaFacts(fact, 'pip_api', base);
  const legacy = await mediaApi.getMediaSession();
  check('legacy mirror exposes pip_video', legacy.framework === 'pip_video', JSON.stringify(legacy));
  await mediaApi.applyMediaFacts(fact, 'pip_api', base + 180_000);
  const checkpoint = await mediaApi.runMediaPeriodicCheckpoint(base + 180_000);
  check('pip checkpoint writes segment', checkpoint.flushedSegments === 1, JSON.stringify(checkpoint));
  const [row] = await segments();
  check('pip segment class', row.mediaClass === 'pip', JSON.stringify(row));
  check('pip segment visibility', row.visibility === 'pip', JSON.stringify(row));
}

async function testCloseWritesLocalMediaSegment() {
  resetAll();
  const base = 1778803000000;
  await mediaApi.applyMediaFacts(videoFact(5, 'close.example.com', { isActiveTab: false }), 'mediaState', base);
  const close = await mediaApi.closeMediaForTab(5, 'tab_close', { now: base + 12_000 });
  check('tab close closes one media session', close.closedSessions === 1, JSON.stringify(close));
  const [row] = await segments();
  check('tab close writes local media segment', row.mediaClass === 'backgroundVideo', JSON.stringify(row));
  check('tab close duration is 12s', row.durationSeconds === 12, JSON.stringify(row));
  check('description records close reason', row.description.end.reason === 'tab_close', JSON.stringify(row.description));
}

async function testMediaOutboxAndPayloadBuilders() {
  resetAll();
  const base = 1778803500000;
  await mediaApi.applyMediaFacts(audioFact(51, 'sync-media.example.com'), 'mediaState', base);
  await mediaApi.closeMediaForTab(51, 'tab_close', { now: base + 15_000 });
  const rows = await segments();
  check('media sync test writes one segment', rows.length === 1, JSON.stringify(rows));
  check('new media segment stores profile/device identity', rows[0].profileId === 'media-profile-1' && rows[0].deviceId === 'media-device-1', JSON.stringify(rows[0]));

  const pendingSegments = await mediaApi.getPendingMediaSegments();
  check('new media segment enters pending outbox', pendingSegments.pendingCount === 1, JSON.stringify(pendingSegments));
  const segmentPayload = await mediaApi.buildMediaSegmentsUploadPayload([rows[0].id]);
  check('media segment payload preserves mediaClass', segmentPayload.segments[0]?.mediaClass === 'backgroundAudio', JSON.stringify(segmentPayload));
  check('media segment payload preserves tab/window/domain', segmentPayload.segments[0]?.tabId === '51' && segmentPayload.segments[0]?.domain === 'sync-media.example.com', JSON.stringify(segmentPayload));
  check('media segment payload includes description', segmentPayload.segments[0]?.description?.end?.reason === 'tab_close', JSON.stringify(segmentPayload));
  check('media segment payload excludes profileId', !Object.prototype.hasOwnProperty.call(segmentPayload.segments[0] || {}, 'profileId'), JSON.stringify(segmentPayload));

  const pendingStats = await mediaApi.getPendingDailyMediaStats();
  check('daily media stats date enters dirty outbox', pendingStats.pendingCount === 1, JSON.stringify(pendingStats));
  const statsPayload = await mediaApi.buildDailyMediaStatsUploadPayload(rows[0].date);
  check('daily media stats payload preserves byMode', statsPayload.domains[0]?.byMode?.study?.backgroundAudioSeconds === 15, JSON.stringify(statsPayload));

  const hourlyStats = await mediaApi.getHourlyMediaStats();
  const hourKeys = Object.keys(hourlyStats);
  check('hourly media stats are materialized', hourKeys.length === 1, JSON.stringify(hourlyStats));
  check('hourly media stats preserves class seconds', hourlyStats[hourKeys[0]].domains['sync-media.example.com'].backgroundAudioSeconds === 15, JSON.stringify(hourlyStats));
  const pendingHourlyStats = await mediaApi.getPendingHourlyMediaStats();
  check('hourly media stats enters dirty outbox', pendingHourlyStats.pendingCount === 1, JSON.stringify(pendingHourlyStats));
  const hourlyPayload = await mediaApi.buildHourlyMediaStatsUploadPayload(hourKeys[0]);
  check('hourly media stats payload preserves byMode', hourlyPayload.domains[0]?.byMode?.study?.backgroundAudioSeconds === 15, JSON.stringify(hourlyPayload));
  check('hourly media stats payload carries row segment count', hourlyPayload.domains[0]?.byMode?.study?.segmentCounts?.backgroundAudio === 1, JSON.stringify(hourlyPayload));

  await mediaApi.markMediaSegmentsUploaded([rows[0].id], base + 20_000);
  await mediaApi.markDailyMediaStatsUploaded([rows[0].date], base + 20_000);
  await mediaApi.markHourlyMediaStatsUploaded([hourKeys[0]], base + 20_000);
  check('uploaded media segment leaves pending outbox', (await mediaApi.getPendingMediaSegments()).pendingCount === 0);
  check('uploaded daily media stats leaves dirty outbox', (await mediaApi.getPendingDailyMediaStats()).pendingCount === 0);
  check('uploaded hourly media stats leaves dirty outbox', (await mediaApi.getPendingHourlyMediaStats()).pendingCount === 0);
}

async function testHourlyMediaOutboxRecovery() {
  resetAll();
  const hourKey = '2026-08-09T11';
  localStorage.data.hourly_media_stats_v1 = {
    [hourKey]: { hourKey, date: '2026-08-09', hour: 11, domains: {} },
  };
  localStorage.data.hourly_media_stats_sync_outbox_v1 = {
    dirtyHourKeys: [hourKey],
    retryCounts: { [hourKey]: 3 },
    lastErrors: { [hourKey]: 'http_503' },
  };
  await mediaApi.markHourlyMediaStatsUploadFailed([hourKey], 'http_503');
  let pending = await mediaApi.getPendingHourlyMediaStats();
  check('hourly media failure records cooldown timestamp', Number(pending.lastAttemptAt[hourKey]) > 0, JSON.stringify(pending));
  const repair = await mediaApi.reconcileHourlyMediaStatsOutbox();
  check('empty stale hourly media outbox is removed', repair.removed === 1, JSON.stringify(repair));
  check('removed hourly media outbox clears retry metadata', !localStorage.data.hourly_media_stats_sync_outbox_v1.dirtyHourKeys.includes(hourKey), JSON.stringify(localStorage.data.hourly_media_stats_sync_outbox_v1));
}

async function testDailyMediaOutboxRecoveryMetadata() {
  resetAll();
  const date = '2026-08-14';
  localStorage.data.daily_media_stats_v1 = {
    [date]: { date, domains: { 'empty.example.com': { totalSeconds: 0 } } },
  };
  localStorage.data.media_stats_sync_outbox_v1 = {
    dirtyDates: [date, '2026-08-13'],
    retryCounts: { [date]: 3, '2026-08-13': 3 },
    lastErrors: { [date]: 'http_503', '2026-08-13': 'http_503' },
  };

  await mediaApi.markDailyMediaStatsUploadFailed([date], 'http_503');
  let pending = await mediaApi.getPendingDailyMediaStats();
  check('daily media failure records cooldown timestamp', Number(pending.lastAttemptAt[date]) > 0, JSON.stringify(pending));

  const repair = await mediaApi.reconcileDailyMediaStatsOutbox();
  const outbox = localStorage.data.media_stats_sync_outbox_v1;
  check('empty and missing daily media outbox entries are removed', repair.removed === 2, JSON.stringify(repair));
  check('daily media repair clears dirty dates', outbox.dirtyDates.length === 0, JSON.stringify(outbox));
  check('daily media repair clears retry metadata', Object.keys(outbox.retryCounts || {}).length === 0 && Object.keys(outbox.lastErrors || {}).length === 0 && Object.keys(outbox.lastAttemptAt || {}).length === 0, JSON.stringify(outbox));

  localStorage.data.daily_media_stats_v1 = {
    [date]: { date, domains: { 'valid.example.com': { totalSeconds: 60 } } },
  };
  localStorage.data.media_stats_sync_outbox_v1 = { dirtyDates: [date], retryCounts: {}, lastErrors: {} };
  const validRepair = await mediaApi.reconcileDailyMediaStatsOutbox();
  pending = await mediaApi.getPendingDailyMediaStats();
  check('positive daily media aggregate remains pending', validRepair.removed === 0 && pending.pendingCount === 1, JSON.stringify({ validRepair, pending }));
}

async function testMediaSegmentIdIncludesDeviceIdentity() {
  resetAll();
  const base = 1778803600000;
  const mediaApiDevice2 = loadProdModule('runtime/media-session.js', [
    'applyMediaFacts',
    'closeMediaForTab',
    'getMediaSegments',
    '__resetMediaSessionForTest',
  ], {
    getCachedEffectiveMode: () => 'study',
    resolveSettlementIdentity: async () => ({ profileId: 'media-profile-1', deviceId: 'media-device-2' }),
  });

  await mediaApi.applyMediaFacts(audioFact(52, 'device-id-media.example.com'), 'mediaState', base);
  await mediaApi.closeMediaForTab(52, 'tab_close', { now: base + 15_000 });
  await mediaApiDevice2.applyMediaFacts(audioFact(52, 'device-id-media.example.com'), 'mediaState', base);
  await mediaApiDevice2.closeMediaForTab(52, 'tab_close', { now: base + 15_000 });

  const rows = await segments();
  const ids = new Set(rows.map((row) => row.id));
  const deviceIds = new Set(rows.map((row) => row.deviceId));
  check('same media fact on different devices keeps two segment ids', rows.length === 2 && ids.size === 2, JSON.stringify(rows));
  check('media segment device identities are stored', deviceIds.has('media-device-1') && deviceIds.has('media-device-2'), JSON.stringify(rows));
}

async function testCloseAllSessions() {
  resetAll();
  const base = 1778804000000;
  await mediaApi.applyMediaFacts([
    audioFact(6, 'a.example.com'),
    audioFact(7, 'b.example.com'),
  ], 'mediaState', base);
  const close = await mediaApi.closeMediaSession('monitoring_off', { now: base + 5_000 });
  check('close all reports two sessions', close.closedSessions === 2, JSON.stringify(close));
  check('close all writes two segments', (await segments()).length === 2);
}

async function testCheckpointIgnoresFactsWithoutOpenSessions() {
  resetAll();
  const base = 1778805000000;
  localStorage.data.media_facts_v1 = {
    8: audioFact(8, 'stale-fact.example.com'),
  };
  const checkpoint = await mediaApi.runMediaPeriodicCheckpoint(base + 180_000);
  check('facts without open media sessions are not checkpointed', checkpoint.checkpointWindows === 0, JSON.stringify(checkpoint));
  check('facts without open media sessions do not write segments', (await segments()).length === 0);
}

async function testCheckpointEstimatedCloseWithoutFreshConfirmation() {
  resetAll();
  const base = 1778805100000;
  await mediaApi.applyMediaFacts(videoFact(18, 'stale-open.example.com'), 'mediaState', base);

  const checkpoint = await mediaApi.runMediaPeriodicCheckpoint(base + 180_000);
  check('stale open media session is estimated closed', checkpoint.estimatedCloseWindows === 1, JSON.stringify(checkpoint));
  check('stale open media session is not normal checkpointed', checkpoint.checkpointWindows === 0, JSON.stringify(checkpoint));

  const rows = await segments();
  check('estimated close writes one media segment', rows.length === 1, JSON.stringify(rows));
  check('estimated close uses dedicated reason', rows[0].settlementReason === 'media_checkpoint_estimated_close', JSON.stringify(rows[0]));
  check('estimated close description records half interval', rows[0].description.end.reason === 'media_checkpoint_estimated_half_interval_close', JSON.stringify(rows[0].description));
  check('estimated close uses half unconfirmed window', rows[0].durationSeconds === 90, JSON.stringify(rows[0]));
  check('estimated close removes open session', Object.keys(await mediaApi.getMediaSessions()).length === 0);
}

async function testCheckpointDoesNotRefreshLastObservedAt() {
  resetAll();
  const base = 1778805200000;
  await mediaApi.applyMediaFacts(videoFact(19, 'observed.example.com'), 'mediaState', base);
  await mediaApi.applyMediaFacts(videoFact(19, 'observed.example.com'), 'mediaState', base + 190_000);

  const checkpoint = await mediaApi.runMediaPeriodicCheckpoint(base + 200_000);
  check('freshly confirmed session is normally checkpointed', checkpoint.checkpointWindows === 1, JSON.stringify(checkpoint));

  const open = Object.values(await mediaApi.getMediaSessions())[0];
  check('checkpoint reopens at checkpoint boundary', open.startTime === base + 180_000, JSON.stringify(open));
  check('checkpoint keeps last observed media fact time', open.lastObservedAt === base + 190_000, JSON.stringify(open));
  check('checkpoint records separate checkpoint time', open.lastCheckpointAt === base + 180_000, JSON.stringify(open));
}

async function testStoppedFrameDoesNotClosePlayingFrameInSameTab() {
  resetAll();
  const base = 1778805500000;
  await mediaApi.applyMediaFacts({ ...videoFact(20, 'frames.example.com'), frameId: 1 }, 'mediaState', base);
  await mediaApi.applyMediaFacts(stoppedFact(20, 'frames.example.com', { frameId: 2 }), 'mediaState', base + 1000);

  const sessions = Object.values(await mediaApi.getMediaSessions());
  check('stopped sibling frame does not close tab media session', sessions.length === 1 && sessions[0].mediaClass === 'foregroundVideo', JSON.stringify(sessions));
  check('stopped sibling frame writes no segment', (await segments()).length === 0);

  await mediaApi.applyMediaFacts(stoppedFact(20, 'frames.example.com', { frameId: 1 }), 'mediaState', base + 10_000);
  const rows = await segments();
  check('all frames stopped closes media session', rows.length === 1, JSON.stringify(rows));
  check('all frames stopped duration uses original open time', rows[0].durationSeconds === 10, JSON.stringify(rows[0]));
}

async function testFrameAggregationVideoPrecedenceAndFallback() {
  resetAll();
  const base = 1778805600000;
  await mediaApi.applyMediaFacts([
    { ...audioFact(21, 'mixed-frames.example.com'), frameId: 1, isActiveTab: true },
    { ...videoFact(21, 'mixed-frames.example.com'), frameId: 2 },
  ], 'mediaState', base);
  let sessions = Object.values(await mediaApi.getMediaSessions());
  check('same-tab audio+video aggregates to one video session', sessions.length === 1 && sessions[0].mediaClass === 'foregroundVideo', JSON.stringify(sessions));

  await mediaApi.applyMediaFacts(stoppedFact(21, 'mixed-frames.example.com', { frameId: 2 }), 'mediaState', base + 5000);
  sessions = Object.values(await mediaApi.getMediaSessions());
  const rows = await segments();
  check('video stop falls back to remaining audio session', sessions.length === 1 && sessions[0].mediaClass === 'foregroundAudio', JSON.stringify(sessions));
  check('video-to-audio reclassification writes one video segment', rows.length === 1 && rows[0].mediaClass === 'foregroundVideo', JSON.stringify(rows));
}

async function testPiPFramePriorityAndFallback() {
  resetAll();
  const base = 1778805700000;
  await mediaApi.applyMediaFacts({ ...videoFact(22, 'pip-frames.example.com'), frameId: 1, isPiP: true }, 'pip_api', base);
  let sessions = Object.values(await mediaApi.getMediaSessions());
  check('pip frame opens pip session', sessions.length === 1 && sessions[0].mediaClass === 'pip', JSON.stringify(sessions));

  await mediaApi.applyMediaFacts({ ...videoFact(22, 'pip-frames.example.com'), frameId: 1, isPiP: false }, 'pip_api', base + 6000);
  sessions = Object.values(await mediaApi.getMediaSessions());
  const rows = await segments();
  check('leaving pip falls back to video session', sessions.length === 1 && sessions[0].mediaClass === 'foregroundVideo', JSON.stringify(sessions));
  check('pip fallback writes pip segment', rows.length === 1 && rows[0].mediaClass === 'pip', JSON.stringify(rows));
}

async function testNavigationClearsFrameFactsForTab() {
  resetAll();
  const base = 1778805800000;
  await mediaApi.applyMediaFacts({ ...videoFact(23, 'nav-old.example.com'), frameId: 1 }, 'mediaState', base);
  await mediaApi.applyMediaFacts({
    ...stoppedFact(23, 'nav-new.example.com', { frameId: 'tab' }),
    clearMediaFrames: true,
  }, 'tabUpdated', base + 7000);
  const frameFacts = await mediaApi.getMediaFrameFacts();
  const sessions = await mediaApi.getMediaSessions();
  const rows = await segments();
  check('navigation clears old frame facts for tab', Object.keys(frameFacts).length === 1 && frameFacts['23::tab'], JSON.stringify(frameFacts));
  check('navigation closes media session', Object.keys(sessions).length === 0, JSON.stringify(sessions));
  check('navigation writes media segment from old playing frame', rows.length === 1 && rows[0].durationSeconds === 7, JSON.stringify(rows));
}

async function testEmbeddedMediaFrameDomainReplacesStaleTopLevelFact() {
  resetAll();
  const base = 1778805900000;
  await mediaApi.applyMediaFacts({ ...videoFact(24, 'forms.office.com'), frameId: 0 }, 'mediaState', base);
  await mediaApi.applyMediaFacts({
    ...videoFact(24, 'www.youtube.com'),
    frameId: 7,
    documentId: 'youtube-frame',
  }, 'mediaState', base + 5000);
  const sessions = Object.values(await mediaApi.getMediaSessions());
  const rows = await segments();
  check('new embedded video source opens youtube media session', sessions.length === 1 && sessions[0].domain === 'www.youtube.com', JSON.stringify(sessions));
  check('stale top-level media source is closed at source change', rows.length === 1 && rows[0].domain === 'forms.office.com' && rows[0].durationSeconds === 5, JSON.stringify(rows));
}

async function testModeBoundarySplitsOpenMediaSessions() {
  resetAll();
  const base = 1778806000000;
  await mediaApi.applyMediaFacts(videoFact(9, 'mode.example.com'), 'mediaState', base);
  const split = await mediaApi.splitOpenMediaSessionsAtModeBoundary({
    boundaryAtMs: base + 30_000,
    fromMode: 'study',
    toMode: 'composite',
    reason: 'manual_mode_switch',
    source: 'runtime_message',
  });
  check('mode boundary splits one media session', split.split === 1, JSON.stringify(split));
  const rows = await segments();
  check('mode boundary writes old-mode media segment', rows.length === 1 && rows[0].mode === 'study', JSON.stringify(rows));
  check('mode boundary segment reason', rows[0].settlementReason === 'mode_effective_boundary', JSON.stringify(rows[0]));
  const sessions = await mediaApi.getMediaSessions();
  const open = Object.values(sessions)[0];
  check('mode boundary reopens media session with new mode', open?.mode === 'composite' && open.startTime === base + 30_000, JSON.stringify(open));
}

async function testModeBoundarySplitsMultipleOpenMediaSessions() {
  resetAll();
  const base = 1778807000000;
  await mediaApi.applyMediaFacts([
    videoFact(10, 'mode-video.example.com'),
    audioFact(11, 'mode-audio.example.com'),
  ], 'mediaState', base);
  const split = await mediaApi.splitOpenMediaSessionsAtModeBoundary({
    boundaryAtMs: base + 45_000,
    fromMode: 'study',
    toMode: 'rest',
    reason: 'manual_mode_switch',
    source: 'runtime_message',
  });
  check('mode boundary splits two media sessions', split.split === 2, JSON.stringify(split));
  const rows = await segments();
  check('mode boundary writes two media segments', rows.length === 2, JSON.stringify(rows));
  check('all mode boundary old segments use fromMode', rows.every((row) => row.mode === 'study'), JSON.stringify(rows));
  const sessions = Object.values(await mediaApi.getMediaSessions());
  check('all reopened media sessions use toMode', sessions.length === 2 && sessions.every((session) => session.mode === 'rest' && session.startTime === base + 45_000), JSON.stringify(sessions));
}

async function testModeBoundaryNoOpenMediaSessionsNoop() {
  resetAll();
  const base = 1778808000000;
  const split = await mediaApi.splitOpenMediaSessionsAtModeBoundary({
    boundaryAtMs: base + 10_000,
    fromMode: 'study',
    toMode: 'composite',
  });
  check('mode boundary without open media sessions is no-op', split.split === 0 && split.updated === 0 && split.appended === 0, JSON.stringify(split));
  check('mode boundary no-op writes no media segments', (await segments()).length === 0);
}

async function testModeBoundaryBeforeStartOnlyUpdatesMode() {
  resetAll();
  const base = 1778809000000;
  await mediaApi.applyMediaFacts(videoFact(12, 'mode-update.example.com'), 'mediaState', base);
  const split = await mediaApi.splitOpenMediaSessionsAtModeBoundary({
    boundaryAtMs: base,
    fromMode: 'study',
    toMode: 'rest',
  });
  check('mode boundary at session start updates without split', split.split === 0 && split.updated === 1 && split.appended === 0, JSON.stringify(split));
  check('mode boundary at start writes no zero-ms media segment', (await segments()).length === 0);
  const open = Object.values(await mediaApi.getMediaSessions())[0];
  check('mode boundary at start updates open media mode', open?.mode === 'rest' && open.startTime === base, JSON.stringify(open));
}

async function testForbiddenPiPCleanupClosesOpenPiP() {
  resetAll();
  const base = 1778810000000;
  await mediaApi.applyMediaFacts({ ...videoFact(24, 'pip-close.example.com'), isPiP: true }, 'pip_api', base);

  const cleanup = await mediaApi.closeForbiddenPiPSessionsForTab(24, 'pip_forbidden_cleanup', { now: base + 20_000 });

  check('forbidden cleanup closes open pip session', cleanup.closedPiP === 1, JSON.stringify(cleanup));
  const rows = await segments();
  check('pip cleanup writes explicit forbidden segment', rows.length === 1 && rows[0].mediaClass === 'pip' && rows[0].settlementReason === 'pip_forbidden_cleanup', JSON.stringify(rows));
  const sessions = Object.values(await mediaApi.getMediaSessions());
  check('pip is not reopened after forbidden cleanup', !sessions.some((session) => session.mediaClass === 'pip'), JSON.stringify(sessions));
}

async function testForbiddenPiPCleanupReclassifiesRemainingVideo() {
  resetAll();
  const base = 1778811000000;
  await mediaApi.applyMediaFacts([
    { ...videoFact(25, 'pip-reclassify.example.com'), frameId: 1, isPiP: true },
    { ...videoFact(25, 'pip-reclassify.example.com'), frameId: 2, isPiP: false },
  ], 'pip_api', base);

  const cleanup = await mediaApi.closeForbiddenPiPSessionsForTab(25, 'pip_forbidden_cleanup', { now: base + 20_000 });

  check('pip cleanup can reclassify remaining non-pip video', cleanup.closedPiP === 1 && cleanup.reclassified === 1, JSON.stringify(cleanup));
  const sessions = Object.values(await mediaApi.getMediaSessions());
  check('remaining video is reopened as foreground video, not pip', sessions.length === 1 && sessions[0].mediaClass === 'foregroundVideo', JSON.stringify(sessions));
  check('reclassified video uses current cached mode', sessions[0].mode === 'study', JSON.stringify(sessions[0]));
}

async function testPruneMediaStorageRemovesOldAndOrphanedOutboxEntries() {
  resetAll();
  const dayMs = 86400000;
  const dateKey = (ms) => new Date(ms).toISOString().slice(0, 10);
  const oldDate = dateKey(Date.now() - 40 * dayMs);
  const recentDate = dateKey(Date.now());
  const oldId = `mseg-${oldDate.replace(/-/g, '')}-aaaaaaaaaaaaaaaa`;
  const recentId = `mseg-${recentDate.replace(/-/g, '')}-bbbbbbbbbbbbbbbb`;
  const uploadedOldId = `mseg-${oldDate.replace(/-/g, '')}-cccccccccccccccc`;
  await chrome.storage.local.set({
    media_segments_v1: {
      [oldId]: { id: oldId, date: oldDate, startMs: Date.now() - 40 * dayMs, endMs: Date.now() - 40 * dayMs + 60000, durationSeconds: 60, domain: 'old-media.example.com' },
      [uploadedOldId]: { id: uploadedOldId, date: oldDate, startMs: Date.now() - 40 * dayMs, endMs: Date.now() - 40 * dayMs + 60000, durationSeconds: 60, domain: 'uploaded-old.example.com', uploadedAt: Date.now() },
      [recentId]: { id: recentId, date: recentDate, startMs: Date.now() - 60000, endMs: Date.now(), durationSeconds: 60, domain: 'recent-media.example.com' },
    },
    daily_media_stats_v1: {
      [oldDate]: { date: oldDate, domains: { 'old-media.example.com': { totalSeconds: 60 } } },
      [recentDate]: { date: recentDate, domains: { 'recent-media.example.com': { totalSeconds: 60 } } },
    },
    hourly_media_stats_v1: {
      [`${oldDate}T10`]: { hourKey: `${oldDate}T10`, date: oldDate, domains: { 'old-media.example.com': { totalSeconds: 60 } } },
      [`${recentDate}T10`]: { hourKey: `${recentDate}T10`, date: recentDate, domains: { 'recent-media.example.com': { totalSeconds: 60 } } },
    },
    media_segment_sync_outbox_v1: {
      pendingIds: [oldId, recentId, recentId, 'missing-media-segment'],
      retryCounts: { [oldId]: 2, [recentId]: 1, 'missing-media-segment': 9 },
      lastErrors: { [oldId]: 'old', [recentId]: 'recent', 'missing-media-segment': 'missing' },
    },
    media_stats_sync_outbox_v1: {
      dirtyDates: [oldDate, recentDate, recentDate, '1999-01-01'],
      retryCounts: { [oldDate]: 2, [recentDate]: 1, '1999-01-01': 9 },
      lastErrors: { [oldDate]: 'old', [recentDate]: 'recent', '1999-01-01': 'missing' },
      lastAttemptAt: { [oldDate]: 100, [recentDate]: 200, '1999-01-01': 300 },
    },
    hourly_media_stats_sync_outbox_v1: {
      dirtyHourKeys: [`${oldDate}T10`, `${recentDate}T10`, `${recentDate}T10`, '1999-01-01T01'],
      retryCounts: { [`${oldDate}T10`]: 2, [`${recentDate}T10`]: 1, '1999-01-01T01': 9 },
      lastErrors: { [`${oldDate}T10`]: 'old', [`${recentDate}T10`]: 'recent', '1999-01-01T01': 'missing' },
    },
  });

  const result = await mediaApi.pruneMediaStorage(30);
  const storage = await chrome.storage.local.get(null);

  check('media prune preserves old pending segment', !!storage.media_segments_v1[oldId], JSON.stringify(result));
  check('media prune removes old uploaded segment', !storage.media_segments_v1[uploadedOldId], JSON.stringify(result));
  check('media prune keeps recent segment', !!storage.media_segments_v1[recentId], JSON.stringify(result));
  check('media prune keeps 40-day aggregate under 365-day retention', !!storage.daily_media_stats_v1[oldDate], JSON.stringify(storage.daily_media_stats_v1));
  check('media prune keeps recent daily stats', !!storage.daily_media_stats_v1[recentDate], JSON.stringify(storage.daily_media_stats_v1));
  check('media prune preserves old and recent pending ids', JSON.stringify(storage.media_segment_sync_outbox_v1.pendingIds) === JSON.stringify([oldId, recentId]), JSON.stringify(storage.media_segment_sync_outbox_v1));
  check('media prune preserves backed dirty dates', JSON.stringify(storage.media_stats_sync_outbox_v1.dirtyDates) === JSON.stringify([oldDate, recentDate]), JSON.stringify(storage.media_stats_sync_outbox_v1));
  check('media prune preserves backed daily cooldown metadata and removes orphan timestamp', JSON.stringify(storage.media_stats_sync_outbox_v1.lastAttemptAt) === JSON.stringify({ [oldDate]: 100, [recentDate]: 200 }), JSON.stringify(storage.media_stats_sync_outbox_v1));
  check('media prune preserves backed dirty hours', JSON.stringify(storage.hourly_media_stats_sync_outbox_v1.dirtyHourKeys) === JSON.stringify([`${oldDate}T10`, `${recentDate}T10`]), JSON.stringify(storage.hourly_media_stats_sync_outbox_v1));
}

async function testAudibleFallbackCannotOverrideFreshVideo() {
  resetAll();
  const base = 1778805650000;
  await mediaApi.applyMediaFacts(videoFact(25, 'video-priority.example.com'), 'mediaState', base);
  await mediaApi.applyMediaFacts(stoppedFact(25, 'video-priority.example.com', {
    frameId: 'tab',
    evidenceTier: 'audible_fallback',
  }), 'tabAudible', base + 1000);

  const sessions = Object.values(await mediaApi.getMediaSessions());
  check('audible false does not close fresh content video', sessions.length === 1 && sessions[0].mediaClass === 'foregroundVideo', JSON.stringify(sessions));
  check('audible false over fresh video writes no segment', (await segments()).length === 0);
}

async function testStaleContentFallsBackToCurrentAudible() {
  resetAll();
  const base = 1778805670000;
  await mediaApi.applyMediaFacts(videoFact(26, 'stale-video.example.com'), 'mediaState', base);
  await mediaApi.applyMediaFacts(audioFact(26, 'stale-video.example.com', {
    isActiveTab: true,
    frameId: 'tab',
  }), 'tabAudible', base + 90_001);

  const sessions = Object.values(await mediaApi.getMediaSessions());
  const rows = await segments();
  check('stale content video yields to current audible fallback', sessions.length === 1 && sessions[0].mediaClass === 'foregroundAudio', JSON.stringify(sessions));
  check('stale video session closes once at fallback boundary', rows.length === 1 && rows[0].mediaClass === 'foregroundVideo', JSON.stringify(rows));
}

async function testLegacyContentFactUsesFrameIdForFreshness() {
  resetAll();
  const base = 1778805675000;
  await chrome.storage.local.set({
    media_frame_facts_v1: {
      '28::0': {
        tabId: '28', frameId: '0', windowId: 10, domain: 'legacy-video.example.com',
        playing: true, mediaKind: 'video', visibleMediaCount: 1, isActiveTab: true,
        isWindowFocused: true, windowState: 'normal', lastObservedAt: base,
      },
    },
  });
  const fresh = await mediaApi.getFreshContentMediaFact(28, base + 30_000);
  const stale = await mediaApi.getFreshContentMediaFact(28, base + 90_001);
  check('legacy numeric frame fact is inferred as fresh content evidence', fresh?.mediaKind === 'video', JSON.stringify(fresh));
  check('legacy numeric frame fact expires after 90 seconds', stale === null, JSON.stringify(stale));
}

async function testRepeatedFreshContentDoesNotOscillate() {
  resetAll();
  const base = 1778805680000;
  for (let i = 0; i < 60; i++) {
    await mediaApi.applyMediaFacts(videoFact(27, 'stable-video.example.com'), 'mediaState', base + (i * 1000));
  }
  const sessions = Object.values(await mediaApi.getMediaSessions());
  check('60 fresh content samples keep one foreground video session', sessions.length === 1 && sessions[0].mediaClass === 'foregroundVideo', JSON.stringify(sessions));
  check('60 unchanged samples produce no boundary segment', (await segments()).length === 0);
}

async function testContextReclassificationDoesNotDuplicateContentFrame() {
  resetAll();
  const base = 1778805700000;
  await mediaApi.applyMediaFacts(videoFact(32, 'www.bilibili.com'), 'mediaState', base);
  await mediaApi.applyMediaFacts({
    ...videoFact(32, 'www.bilibili.com', { frameId: 'tab', isActiveTab: false }),
    contextOnly: true,
    lastObservedAt: base,
  }, 'tabActivated_reclassify', base + 10_000);

  const frameFacts = await mediaApi.getMediaFrameFacts();
  const fact = await mediaApi.getMediaFact(32);
  const openSessions = Object.values(await mediaApi.getMediaSessions());
  check('context-only reclassification keeps one original content frame', Object.keys(frameFacts).length === 1, JSON.stringify(frameFacts));
  check('context-only reclassification does not double visible count', fact?.visibleMediaCount === 1, JSON.stringify(fact));
  check('context-only reclassification changes foreground video to background video', openSessions.length === 1 && openSessions[0].mediaClass === 'backgroundVideo', JSON.stringify(openSessions));
}
async function testModeBoundaryClosesStaleSessionWithoutReopen() {
  resetAll();
  const boundary = new Date('2026-08-06T10:00:00+08:00').getTime();
  const startTime = boundary - 9 * 60 * 60 * 1000;
  const lastObservedAt = boundary - 8 * 60 * 60 * 1000;
  await chrome.storage.local.set({
    media_sessions_v2: {
      '6::backgroundVideo': {
        tabId: 6, windowId: 1, domain: 'stale-boundary.example.com', mediaClass: 'backgroundVideo',
        mediaKind: 'video', visibility: 'background', startTime, lastObservedAt, mode: 'study',
      },
    },
  });
  const result = await mediaApi.splitOpenMediaSessionsAtModeBoundary({
    boundaryAtMs: boundary, fromMode: 'study', toMode: 'rest',
  });
  const storage = await chrome.storage.local.get(null);
  const settled = Object.values(storage.media_segments_v1 || {});
  check('mode boundary reports stale close', result.staleClosed === 1, JSON.stringify(result));
  check('mode boundary caps stale settlement at evidence plus 90 seconds', settled[0].endMs === lastObservedAt + 90000, JSON.stringify(settled[0]));
  check('mode boundary does not reopen stale media session', Object.keys(storage.media_sessions_v2 || {}).length === 0, JSON.stringify(storage.media_sessions_v2));
}
async function testLifecycleRecoveryCapsStaleEvidenceAndClearsSessions() {
  resetAll();
  const now = new Date('2026-08-06T10:00:00+08:00').getTime();
  const startTime = now - 9 * 60 * 60 * 1000;
  const lastObservedAt = now - 8 * 60 * 60 * 1000;
  await chrome.storage.local.set({
    media_sessions_v2: {
      '7::backgroundVideo': {
        tabId: 7, windowId: 1, domain: 'stale.example.com', mediaClass: 'backgroundVideo',
        mediaKind: 'video', visibility: 'background', startTime, lastObservedAt, mode: 'study',
      },
    },
    media_facts_v1: { 7: { tabId: 7 } },
    media_frame_facts_v1: { '7::tab': { tabId: 7 } },
    media_session_v1: { framework: 'background_video', startTime },
  });

  const result = await mediaApi.recoverMediaSessionsOnLifecycle(now, 'unit_lifecycle_update');
  const storage = await chrome.storage.local.get(null);
  const recovered = Object.values(storage.media_segments_v1 || {});
  check('lifecycle recovery settled one stale session', result.stale === 1 && recovered.length === 1, JSON.stringify(result));
  check('stale lifecycle end is capped at last evidence plus 90 seconds', recovered[0].endMs === lastObservedAt + 90000, JSON.stringify(recovered[0]));
  check('lifecycle recovery clears v2 sessions', Object.keys(storage.media_sessions_v2 || {}).length === 0, JSON.stringify(storage.media_sessions_v2));
  check('lifecycle recovery clears media facts', Object.keys(storage.media_facts_v1 || {}).length === 0 && Object.keys(storage.media_frame_facts_v1 || {}).length === 0);
  check('lifecycle recovery clears legacy session', storage.media_session_v1?.framework === 'none', JSON.stringify(storage.media_session_v1));

  resetAll();
  await chrome.storage.local.set({
    media_sessions_v2: {
      '8::foregroundVideo': {
        tabId: 8, windowId: 1, domain: 'fresh.example.com', mediaClass: 'foregroundVideo',
        mediaKind: 'video', visibility: 'foreground', startTime: now - 60000, lastObservedAt: now - 10000, mode: 'study',
      },
    },
  });
  const freshResult = await mediaApi.recoverMediaSessionsOnLifecycle(now, 'unit_lifecycle_startup');
  const freshSegments = Object.values((await chrome.storage.local.get('media_segments_v1')).media_segments_v1 || {});
  check('fresh lifecycle session settles to current time', freshResult.stale === 0 && freshSegments[0].endMs === now, JSON.stringify(freshSegments[0]));
}
// 使用实际媒体消费及串行结算，模拟 Chrome 漏掉 bounds/focus 事件。
async function testWindowSamplingBoundaries() {
  const timing = loadProdModule('core/media-timing.js', ['checkOpenMediaWindows'], mediaApi);
  const originalNow = Date.now;
  const base = Date.UTC(2026, 11, 14, 4);
  let now = base;
  let state = 'normal';
  let active = true;
  let delay = null;
  const prior = { tabs: chrome.tabs, windows: chrome.windows };
  try {
    Date.now = () => now;
    chrome.windows = { get: async () => ({ state, focused: state === 'normal' }) };
    chrome.tabs = { get: async id => {
      if (delay) await delay();
      return { id, windowId: 10, active, audible: true };
    } };
    for (const media of ['Video', 'Audio']) {
      resetAll();
      now = base;
      const fact = media === 'Video' ? videoFact(31, 'window.test')
        : audioFact(31, 'window.test', { frameId: 0, evidenceTier: 'content', isActiveTab: true });
      await mediaApi.applyMediaFacts(fact, 'play', base);
      state = 'minimized';
      now += 3000;
      await Promise.all([timing.checkOpenMediaWindows(), timing.checkOpenMediaWindows()]);
      now += 4000;
      await timing.checkOpenMediaWindows();
      state = 'normal';
      await timing.checkOpenMediaWindows();
      const current = Object.values(await mediaApi.getMediaSessions());
      check('one live session and no simulated heartbeat', current.length === 1 && current[0].lastObservedAt === base);
      await mediaApi.closeMediaForTab(31, 'tab_close', { now: now + 2000 });
      const rows = (await segments()).sort((a, b) => a.startMs - b.startMs);
      check('foreground/background/foreground ' + media,
        rows.map(r => r.mediaClass).join() === ['foreground'+media, 'background'+media, 'foreground'+media].join());
      check('adjacent boundaries, exactly nine seconds', rows.map(r => r.durationSeconds).join() === '3,4,2' &&
        rows[0].endMs === rows[1].startMs && rows[1].endMs === rows[2].startMs);
    }
    resetAll();
    now = base;
    await mediaApi.applyMediaFacts(videoFact(32, 'old.test'), 'play');
    state = 'minimized';
    now += 2000;
    active = false;
    await timing.checkOpenMediaWindows();
    check('inactive tab not promoted by window scan', !(await segments()).length);
    active = true;
    delay = async () => {
      await mediaApi.closeMediaForTab(32, 'navigate');
      await mediaApi.applyMediaFacts(videoFact(32, 'new.test'), 'new_page');
    };
    await timing.checkOpenMediaWindows();
    const after = Object.values(await mediaApi.getMediaSessions());
    check('late window result cannot split replacement', after.length === 1 &&
      after[0].domain === 'new.test' && after[0].mediaClass === 'foregroundVideo');
    now += 3000;
    delay = () => mediaApi.applyMediaFacts(stoppedFact(32, 'new.test', { frameId: 0 }), 'pause');
    await timing.checkOpenMediaWindows();
    check('pause while query pending does not reopen', !Object.keys(await mediaApi.getMediaSessions()).length);
    resetAll();
    delay = null;
    await mediaApi.applyMediaFacts(videoFact(33, 'stale.test'), 'play');
    now += 91000;
    await timing.checkOpenMediaWindows();
    check('no extension of stale evidence', !(await segments()).length &&
      Object.values(await mediaApi.getMediaSessions())[0].lastObservedAt === now - 91000);
  } finally {
    Date.now = originalNow;
    Object.assign(chrome, prior);
    resetAll();
  }
}


async function testColdMediaOpeningMode() {
  resetAll();
  let reads = 0;
  let cache = 'unknown';
  let stored = 'composite';
  let changedWhileReading = false;
  const api = loadProdModule('runtime/media-session.js', [
    'applyMediaFacts', 'getMediaSessions', 'getMediaSegments',
  ], {
    getCachedEffectiveMode: () => cache,
    readPersistedEffectiveMode: async () => {
      reads++;
      if (changedWhileReading) cache = 'rest';
      return stored;
    },
    resolveSettlementIdentity: async () => ({ profileId: 'media-profile-1', deviceId: 'media-device-1' }),
  });
  const at = 1797185740370;
  const open = (id, time) => api.applyMediaFacts(audioFact(id, 'page.test', { frameId: 0, evidenceTier: 'content' }), 'mediaState', time);
  await open(31, at);
  check('first background media segment uses saved composite', (await api.getMediaSessions())['31::backgroundAudio']?.mode === 'composite');
  await open(31, at + 1000);
  check('same segment does not read or relabel', reads === 1);

  stored = 'invalid';
  await open(32, at + 1500);
  check('invalid saved mode stays unknown', (await api.getMediaSessions())['32::backgroundAudio']?.mode === 'unknown');
  stored = 'study';
  changedWhileReading = true;
  await open(33, at + 2000);
  check('mode confirmed while reading wins over the old snapshot', (await api.getMediaSessions())['33::backgroundAudio']?.mode === 'rest');
  await open(34, at + 2500);
  check('known in-memory mode needs no read', reads === 3);
  resetAll();
}

// 跨检查点暂停：真实帧与其快照只能有一个播放来源。
async function testPauseAfterFrameCheckpoint() {
  const timing = loadProdModule('core/media-timing.js', ['discoverCheckpointMediaFacts'], {
    ...mediaApi, extractDomain: url => new URL(url).hostname,
  });
  const original = { tabs: chrome.tabs, windows: chrome.windows, webNavigation: chrome.webNavigation };
  const base = 1797185740370;
  const tab = { id: 41, windowId: 10, active: true, audible: false, url: 'https://page.test/' };
  const audio = frameId => ({
    ...audioFact(41, frameId ? 'player.test' : 'page.test', { frameId, evidenceTier: 'content', isActiveTab: true }),
    documentId: 'doc' + frameId,
  });
  const pause = frameId => stoppedFact(41, frameId ? 'player.test' : 'page.test', { frameId });
  const response = { ok: true, playing: true, mediaKind: 'audio', audible: true, documentVisible: true };
  let ids = [0];
  try {
    chrome.tabs = {
      query: async q => q.active ? [tab] : [],
      sendMessage: async () => response,
    };
    chrome.webNavigation = { getAllFrames: async () => ids.map(frameId => ({ frameId })) };
    chrome.windows = { get: async () => ({ state: 'normal', focused: true }) };
    resetAll();
    await mediaApi.applyMediaFacts(audio(0), 'mediaState', base);
    await timing.discoverCheckpointMediaFacts(base + 3000);
    const frames = await mediaApi.getMediaFrameFacts();
    check('checkpoint refreshes the real frame once', Object.keys(frames).join() === '41::0' &&
      frames['41::0'].lastObservedAt === base + 3000 && frames['41::0'].audible);
    await mediaApi.applyMediaFacts(pause(0), 'mediaState', base + 4000);
    check('pause closes immediately after snapshot', !Object.keys(await mediaApi.getMediaSessions()).length);
    await mediaApi.closeMediaForTab(41, 'tab_close', { now: base + 11977 });
    const rows = await segments();
    check('no seven extra seconds to tab close', rows.length === 1 && rows[0].durationSeconds === 4 &&
      rows[0].endMs === base + 4000 && rows[0].settlementReason === 'mediaState');

    resetAll();
    ids = [0, 7];
    await mediaApi.applyMediaFacts([audio(0), audio(7)], 'mediaState', base);
    await timing.discoverCheckpointMediaFacts(base + 2000);
    await mediaApi.applyMediaFacts(pause(0), 'mediaState', base + 4000);
    const [other] = Object.values(await mediaApi.getMediaSessions());
    check('sibling keeps original source', other?.domain === 'player.test' &&
      (await mediaApi.getMediaFrameFacts())['41::7'].documentId === 'doc7');
    await mediaApi.applyMediaFacts(pause(7), 'mediaState', base + 8000);
    check('no duplicate sibling time', !Object.keys(await mediaApi.getMediaSessions()).length &&
      (await segments()).reduce((sum, row) => sum + row.durationSeconds, 0) === 8);

    resetAll();
    ids = [0];
    await mediaApi.applyMediaFacts(audio(0), 'mediaState', base);
    chrome.tabs.sendMessage = async () => {
      await mediaApi.applyMediaFacts(pause(0), 'mediaState', base + 4100);
      return response;
    };
    await timing.discoverCheckpointMediaFacts(base + 4000);
    check('late positive snapshot cannot revive paused frame',
      !Object.keys(await mediaApi.getMediaSessions()).length && !(await mediaApi.getMediaFrameFacts())['41::0'].playing);

    resetAll();
    await mediaApi.applyMediaFacts([audio(0), audio(7), audio('checkpoint')], 'mediaState', base);
    check('legacy merged evidence exists before the real pause',
      (await mediaApi.getMediaFrameFacts())['41::checkpoint']?.playing === true);
    await mediaApi.applyMediaFacts(pause(0), 'mediaState', base + 3000);
    const legacy = await mediaApi.getMediaFrameFacts();
    check('old merged evidence is retired without clearing another frame',
      !legacy['41::checkpoint'] && legacy['41::7'].playing && Object.keys(await mediaApi.getMediaSessions()).length === 1);
    await mediaApi.applyMediaFacts(pause(7), 'mediaState', base + 5000);
    check('last real pause retires legacy session', !Object.keys(await mediaApi.getMediaSessions()).length);
  } finally {
    Object.assign(chrome, original);
    resetAll();
  }
}

async function run() {
  const tests = [
    testClassifierRules,
    testColdMediaOpeningMode,
    testPauseAfterFrameCheckpoint,
    testWindowSamplingBoundaries,
    testTwoTabsCountConcurrently,
    testVideoTakesPrecedenceWithinTab,
    testRepeatedSameMediaFactDoesNotWriteSegment,
    testSubsecondMediaSessionDoesNotWriteZeroSecondSegment,
    testInvisibleVideoDoesNotOpenForegroundVideoSession,
    testPiPTakesPrecedence,
    testCloseWritesLocalMediaSegment,
    testMediaOutboxAndPayloadBuilders,
    testMediaSegmentIdIncludesDeviceIdentity,
    testDailyMediaOutboxRecoveryMetadata,
    testHourlyMediaOutboxRecovery,
    testCloseAllSessions,
    testCheckpointIgnoresFactsWithoutOpenSessions,
    testCheckpointEstimatedCloseWithoutFreshConfirmation,
    testCheckpointDoesNotRefreshLastObservedAt,
    testStoppedFrameDoesNotClosePlayingFrameInSameTab,
    testFrameAggregationVideoPrecedenceAndFallback,
    testAudibleFallbackCannotOverrideFreshVideo,
    testStaleContentFallsBackToCurrentAudible,
    testLegacyContentFactUsesFrameIdForFreshness,
    testRepeatedFreshContentDoesNotOscillate,
    testContextReclassificationDoesNotDuplicateContentFrame,
    testPiPFramePriorityAndFallback,
    testNavigationClearsFrameFactsForTab,
    testEmbeddedMediaFrameDomainReplacesStaleTopLevelFact,
    testModeBoundarySplitsOpenMediaSessions,
    testModeBoundarySplitsMultipleOpenMediaSessions,
    testModeBoundaryNoOpenMediaSessionsNoop,
    testModeBoundaryBeforeStartOnlyUpdatesMode,
    testForbiddenPiPCleanupClosesOpenPiP,
    testForbiddenPiPCleanupReclassifiesRemainingVideo,
    testPruneMediaStorageRemovesOldAndOrphanedOutboxEntries,
    testModeBoundaryClosesStaleSessionWithoutReopen,
    testLifecycleRecoveryCapsStaleEvidenceAndClearsSessions,
  ];
  let passed = 0;
  for (const test of tests) {
    await test();
    passed++;
  }
  console.log(`[Media Timing] ${passed}/${tests.length} passed`);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
