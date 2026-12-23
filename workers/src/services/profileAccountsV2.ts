import { Env } from '../db/middleware';
import {
  canonicalDeviceAccountJson,
  hashDeviceAccountValue,
  splitDeviceAccountRows,
  validateDeviceAccountRows,
} from '../../../extension/core/device-account-v2.js';
import {
  buildProfileDayAccount,
  buildProfileWeekAccount,
  getBeijingWeekPeriod,
} from '../../../extension/core/profile-account-v2.js';

export type DeviceAccountManifestV2 = {
  manifestId: string;
  profileId: string;
  deviceId: string;
  date: string;
  revision: number;
  generatedAt: number;
  rawFactCount: number;
  rawFactHash: string;
  statsHash: string;
  complete: boolean;
  lossCount: number;
  committedAt: number;
  rows: any[];
  manifestVerified?: boolean;
};

function parseArray(value: string | null): any[] {
  if (!value) return [];
  const parsed = JSON.parse(value);
  if (!Array.isArray(parsed)) throw new Error('PROFILE_ACCOUNT_INVALID_STORED_JSON');
  return parsed;
}

function manifestQuery(env: Env, manifestId: string) {
  return env.DB.prepare(
    `SELECT id, profile_id, device_id, date, revision, generated_at, row_count, chunk_count,
            raw_fact_count, raw_fact_hash, stats_hash, complete, loss_count, manifest_hash, status, committed_at
       FROM device_account_manifests_v2 WHERE id = ?`
  ).bind(manifestId);
}

export async function readManifestAccountV2(env: Env, manifestId: string, batchRead=false): Promise<DeviceAccountManifestV2 | null> {
  const chunkQuery=() => env.DB.prepare(
    `SELECT chunk_index, row_count, chunk_hash, payload_json
       FROM device_account_chunks_v2 WHERE manifest_id = ? ORDER BY chunk_index ASC`
  ).bind(manifestId);
  // 计划投影已固定当前已发布头。相同批次读取清单与其分块。
  const packed=batchRead?await env.DB.batch([manifestQuery(env,manifestId),chunkQuery()]):null;
  const manifest:any=packed?packed[0].results[0]:await manifestQuery(env,manifestId).first<any>();
  if (!manifest || manifest.status !== 'committed' || !manifest.committed_at) return null;
  const chunks:any[]=packed?packed[1].results:(await chunkQuery().all<any>()).results||[];
  if (chunks.length !== Number(manifest.chunk_count)) throw new Error('PROFILE_ACCOUNT_MISSING_DEVICE_CHUNKS');
  const rows: any[] = [];
  for (let index = 0; index < chunks.length; index++) {
    const chunk = chunks[index];
    if (Number(chunk.chunk_index) !== index) throw new Error('PROFILE_ACCOUNT_NON_CONTIGUOUS_DEVICE_CHUNKS');
    const parsed = parseArray(chunk.payload_json);
    if (parsed.length !== Number(chunk.row_count) || await hashDeviceAccountValue(parsed) !== chunk.chunk_hash) {
      throw new Error('PROFILE_ACCOUNT_DEVICE_CHUNK_MISMATCH');
    }
    rows.push(...parsed);
  }
  if (rows.length !== Number(manifest.row_count) || await hashDeviceAccountValue(rows) !== manifest.stats_hash) {
    throw new Error('PROFILE_ACCOUNT_DEVICE_STATS_MISMATCH');
  }
  const validation = validateDeviceAccountRows(rows, manifest.date);
  if (!validation.ok) throw new Error(validation.code);
  return {
    manifestId: manifest.id,
    profileId: manifest.profile_id,
    deviceId: manifest.device_id,
    date: manifest.date,
    revision: Number(manifest.revision),
    generatedAt: Number(manifest.generated_at),
    rawFactCount: Number(manifest.raw_fact_count),
    rawFactHash: manifest.raw_fact_hash,
    statsHash: manifest.stats_hash,
    complete: Number(manifest.complete) === 1,
    lossCount: Number(manifest.loss_count || 0),
    committedAt: Number(manifest.committed_at),
    rows,
    ...(batchRead?{manifestVerified:manifest.manifest_hash===await hashDeviceAccountValue({
      schemaVersion:2,date:manifest.date,revision:Number(manifest.revision),generatedAt:Number(manifest.generated_at),
      rowCount:rows.length,chunkCount:chunks.length,rawFactCount:Number(manifest.raw_fact_count),
      rawFactHash:manifest.raw_fact_hash,statsHash:manifest.stats_hash,complete:Number(manifest.complete)===1,
      lossCount:Number(manifest.loss_count||0),
    })}:{}),
  };
}

async function readDeviceHeadsForDate(env: Env, profileId: string, date: string): Promise<any[]> {
  const result = await env.DB.prepare(
    `SELECT device_id, manifest_id, revision FROM device_account_heads_v2
      WHERE profile_id = ? AND date = ? ORDER BY device_id ASC`
  ).bind(profileId, date).all<any>();
  return result.results || [];
}

type DeviceHead = { device_id: string; manifest_id: string; revision: number };
const HISTORY_READ_LIMIT = 8;
function checkScope(valid: boolean) {
  if (!valid) throw new Error('PROFILE_ACCOUNT_SOURCE_SCOPE_MISMATCH');
}
function rejectScopeFailure(error: unknown) {
  if (error instanceof Error && error.message === 'PROFILE_ACCOUNT_SOURCE_SCOPE_MISMATCH') throw error;
}

/** 仅回退有published事件证明的旧版；不把已接收但未发布的清单升级为权威。 */
async function readConfirmedDeviceAccount(env: Env, profileId: string, date: string, head: DeviceHead) {
  const read = async (manifestId: string, revision: number) => {
    const account = await readManifestAccountV2(env, manifestId);
    if (account) checkScope(account.profileId === profileId && account.deviceId === head.device_id
      && account.date === date && account.revision === Number(revision));
    return account;
  };
  try {
    const account = await read(head.manifest_id, head.revision);
    if (account) return { account, degraded: false };
  } catch (error) { rejectScopeFailure(error); }
  console.warn('PROFILE_ACCOUNT_SOURCE_READ_DEGRADED');
  try {
    const history = await env.DB.prepare(`SELECT manifest_id, revision FROM profile_account_publication_events_v2
      WHERE profile_id = ? AND device_id = ? AND date = ? AND event_code = 'published'
        AND revision <= ? AND manifest_id != ? ORDER BY revision DESC LIMIT ?`)
      .bind(profileId, head.device_id, date, head.revision, head.manifest_id, HISTORY_READ_LIMIT)
      .all<{ manifest_id: string; revision: number }>();
    for (const prior of history.results) {
      try {
        const account = await read(prior.manifest_id, prior.revision);
        if (account) return { account: { ...account, complete: false }, degraded: true };
      } catch (error) { rejectScopeFailure(error); }
    }
  } catch (error) { rejectScopeFailure(error); }
  return { account: null, degraded: true };
}

async function partialAccount<T extends { totalHash: string; complete: boolean; incompleteDevices: string[] }>(
  account: T, degraded: boolean, missingDevices: string[] = []): Promise<T> {
  if (!degraded) return account;
  const partial = { ...account, complete: false,
    incompleteDevices: [...new Set([...account.incompleteDevices, ...missingDevices])].sort() };
  const { totalHash: _hash, ...body } = partial;
  return { ...partial, totalHash: await hashDeviceAccountValue(body) };
}

export async function readProfileDayAccountV2(env: Env, generationId: string): Promise<any | null> {
  const row = await env.DB.prepare(
    `SELECT id, profile_id, date, week_start, generation, as_of, device_version_vector_json,
            row_count, chunk_count, rows_hash, total_seconds, total_hash, complete,
            incomplete_devices_json, created_at
       FROM profile_account_day_generations_v2 WHERE id = ?`
  ).bind(generationId).first<any>();
  if (!row) return null;
  const result = await env.DB.prepare(
    `SELECT chunk_index, row_count, chunk_hash, payload_json
       FROM profile_account_day_chunks_v2 WHERE generation_id = ? ORDER BY chunk_index ASC`
  ).bind(generationId).all<any>();
  const chunks = result.results || [];
  if (chunks.length !== Number(row.chunk_count)) throw new Error('PROFILE_ACCOUNT_MISSING_DAY_CHUNKS');
  const rows: any[] = [];
  for (let index = 0; index < chunks.length; index++) {
    const chunk = chunks[index];
    if (Number(chunk.chunk_index) !== index) throw new Error('PROFILE_ACCOUNT_NON_CONTIGUOUS_DAY_CHUNKS');
    const parsed = parseArray(chunk.payload_json);
    if (parsed.length !== Number(chunk.row_count) || await hashDeviceAccountValue(parsed) !== chunk.chunk_hash) {
      throw new Error('PROFILE_ACCOUNT_DAY_CHUNK_MISMATCH');
    }
    rows.push(...parsed);
  }
  if (rows.length !== Number(row.row_count) || await hashDeviceAccountValue(rows) !== row.rows_hash) {
    throw new Error('PROFILE_ACCOUNT_DAY_ROWS_MISMATCH');
  }
  return {
    id: row.id,
    profileId: row.profile_id,
    date: row.date,
    weekStart: row.week_start,
    generation: Number(row.generation),
    asOf: Number(row.as_of),
    deviceVersionVector: parseArray(row.device_version_vector_json),
    rows,
    totalSeconds: Number(row.total_seconds),
    totalHash: row.total_hash,
    complete: Number(row.complete) === 1,
    incompleteDevices: parseArray(row.incomplete_devices_json),
    createdAt: Number(row.created_at),
  };
}

export async function readProfileWeekAccountV2(env: Env, generationId: string): Promise<any | null> {
  const row = await env.DB.prepare(
    `SELECT id, profile_id, week_start, week_end, generation, as_of, day_version_vector_json,
            device_version_vector_json, profile_total_json, total_hash, complete,
            incomplete_devices_json, created_at
       FROM profile_account_week_generations_v2 WHERE id = ?`
  ).bind(generationId).first<any>();
  if (!row) return null;
  return {
    id: row.id,
    profileId: row.profile_id,
    weekStart: row.week_start,
    weekEnd: row.week_end,
    generation: Number(row.generation),
    asOf: Number(row.as_of),
    dayVersionVector: parseArray(row.day_version_vector_json),
    deviceVersionVector: parseArray(row.device_version_vector_json),
    profileTotal: JSON.parse(row.profile_total_json),
    totalHash: row.total_hash,
    complete: Number(row.complete) === 1,
    incompleteDevices: parseArray(row.incomplete_devices_json),
    createdAt: Number(row.created_at),
  };
}

async function readDayHeadsForWeek(env: Env, profileId: string, weekStart: string, replacingDay: any) {
  const { weekEnd } = getBeijingWeekPeriod(weekStart);
  const result = await env.DB.prepare(
    `SELECT date, generation_id, generation FROM profile_account_day_heads_v2
      WHERE profile_id = ? AND date >= ? AND date <= ? ORDER BY date ASC`
  ).bind(profileId, weekStart, weekEnd).all<any>();
  const days = [];
  let replaced = false, degraded = false;
  for (const head of result.results || []) {
    if (head.date === replacingDay.date) {
      days.push(replacingDay);
      replaced = true;
    } else {
      const read = async (id: string) => {
        const day = await readProfileDayAccountV2(env, id);
        if (day) checkScope(day.profileId === profileId && day.date === head.date && day.weekStart === weekStart);
        if (day && await hashDeviceAccountValue({schemaVersion: 2, profileId: day.profileId, date: day.date,
          generation: day.generation, asOf: day.asOf, deviceVersionVector: day.deviceVersionVector,
          rows: day.rows, totalSeconds: day.totalSeconds, complete: day.complete, incompleteDevices: day.incompleteDevices}) !== day.totalHash)
          throw new Error('PROFILE_ACCOUNT_DAY_HASH_MISMATCH');
        return day;
      };
      let day = null;
      try { day = await read(head.generation_id); } catch (error) { rejectScopeFailure(error); }
      if (!day) {
        degraded = true;
        console.warn('PROFILE_ACCOUNT_DAY_READ_DEGRADED');
        try {
          const history = await env.DB.prepare(`SELECT id FROM profile_account_day_generations_v2
            WHERE profile_id = ? AND date = ? AND generation <= ? AND id != ?
            ORDER BY generation DESC LIMIT ?`)
            .bind(profileId, head.date, head.generation, head.generation_id, HISTORY_READ_LIMIT)
            .all<{ id: string }>();
          for (const prior of history.results) {
            try { day = await read(prior.id); if (day) break; } catch (error) { rejectScopeFailure(error); }
          }
        } catch (error) { rejectScopeFailure(error); }
      }
      if (day) days.push(day);
    }
  }
  if (!replaced) days.push(replacingDay);
  return { days: days.sort((left, right) => left.date.localeCompare(right.date)), degraded };
}

export async function getDeviceAccountPublishedRevision(
  env: Env, profileId: string, deviceId: string, date: string
): Promise<{ revision: number; manifestId: string; publishedAt: number } | null> {
  const row = await env.DB.prepare(
    `SELECT revision, manifest_id, published_at FROM device_account_heads_v2
      WHERE profile_id = ? AND device_id = ? AND date = ?`
  ).bind(profileId, deviceId, date).first<any>();
  return row ? { revision: Number(row.revision), manifestId: row.manifest_id, publishedAt: Number(row.published_at) } : null;
}

export async function publishCommittedDeviceAccountV2(
  env: Env, manifestId: string, profileId: string, deviceId: string
): Promise<any> {
  const candidate = await readManifestAccountV2(env, manifestId);
  if (!candidate || candidate.profileId !== profileId || candidate.deviceId !== deviceId) {
    throw new Error('PROFILE_ACCOUNT_DEVICE_MANIFEST_NOT_COMMITTED');
  }
  return publishDeviceAccountWithEvidenceV2(env,candidate);
}

function zeroPublicationConflict(profile:string,date:string,device:string) {
  return `EXISTS (SELECT 1 FROM usage_segments_v1
    WHERE profile_id=${profile} AND date=${date} AND device_id=${device})
    OR EXISTS (SELECT 1 FROM device_account_heads_v2 h
      LEFT JOIN device_account_manifests_v2 m ON m.id=h.manifest_id
      WHERE h.profile_id=${profile} AND h.date=${date} AND h.device_id=${device}
      AND (m.id IS NULL OR m.raw_fact_count>0 OR m.row_count>0))`;
}

/** 受控补救证据与发布共用 D1 批次。普通上传仍以已提交的清单进入。 */
export async function publishDeviceAccountWithEvidenceV2(
  env:Env,candidate:DeviceAccountManifestV2,prelude:D1PreparedStatement[]=[]
):Promise<any> {
  const {profileId,deviceId}=candidate;
  const { weekStart } = getBeijingWeekPeriod(candidate.date);
  // 先固定周generation再读来源；并发发布由现有UNIQUE约束使整批回滚，不能覆盖陈旧输入。
  const currentWeekHead = await env.DB.prepare(
    `SELECT generation FROM profile_account_week_heads_v2 WHERE profile_id = ? AND week_start = ?`
  ).bind(profileId, weekStart).first<any>();
  const existingHead = await getDeviceAccountPublishedRevision(env, profileId, deviceId, candidate.date);
  if (existingHead && existingHead.revision >= candidate.revision) {
    if(prelude.length)throw new Error('DEVICE_ACCOUNT_REPAIR_SCOPE_CHANGED');
    return {
      published: true,
      stale: existingHead.revision > candidate.revision,
      publishedRevision: existingHead.revision,
      publishedAt: existingHead.publishedAt,
    };
  }

  const zeroPublication=candidate.rawFactCount===0&&candidate.rows.length===0;
  if(zeroPublication){
    if(!candidate.complete||candidate.lossCount!==0||candidate.rawFactHash!==await hashDeviceAccountValue([]))
      throw new Error('DEVICE_ACCOUNT_ZERO_INCOMPLETE');
    const conflict=await env.DB.prepare(`SELECT (${zeroPublicationConflict('?1','?2','?3')}) AS present`)
      .bind(profileId,candidate.date,deviceId).first<number>('present');
    if(conflict!==0)throw new Error('DEVICE_ACCOUNT_ZERO_CONFLICT');
  }

  const headRows = await readDeviceHeadsForDate(env, profileId, candidate.date);
  const manifests: DeviceAccountManifestV2[] = [];
  const missingDevices: string[] = [];
  let candidateAdded = false;
  for (const head of headRows) {
    if (head.device_id === deviceId) {
      manifests.push(candidate);
      candidateAdded = true;
    } else {
      const source = await readConfirmedDeviceAccount(env, profileId, candidate.date, head);
      if (source.degraded) missingDevices.push(head.device_id);
      if (source.account) manifests.push(source.account);
    }
  }
  if (!candidateAdded) manifests.push(candidate);
  manifests.sort((left, right) => left.deviceId.localeCompare(right.deviceId));

  const currentDayHead = await env.DB.prepare(
    `SELECT generation FROM profile_account_day_heads_v2 WHERE profile_id = ? AND date = ?`
  ).bind(profileId, candidate.date).first<any>();
  const dayGeneration = Number(currentDayHead?.generation || 0) + 1;
  const dayAccount = await partialAccount(
    await buildProfileDayAccount({ profileId, date: candidate.date, generation: dayGeneration, manifests }),
    missingDevices.length > 0, missingDevices);
  const dayAccounts = await readDayHeadsForWeek(env, profileId, weekStart, dayAccount);
  const weekGeneration = Number(currentWeekHead?.generation || 0) + 1;
  const weekAccount = await partialAccount(
    await buildProfileWeekAccount({ profileId, weekStart, generation: weekGeneration, dayAccounts: dayAccounts.days }),
    dayAccounts.degraded || dayAccounts.days.some(day => !day.complete),
    dayAccounts.days.flatMap(day => day.incompleteDevices));
  const now = Date.now();
  const dayGenerationId = crypto.randomUUID();
  const weekGenerationId = crypto.randomUUID();
  const eventId = crypto.randomUUID();
  const dayChunks = await splitDeviceAccountRows(dayAccount.rows);

  // 再在写批次中复核零发布。若冲突，不创建日代际，后续日头外键使整批回滚。
  const dayGenerationValues=zeroPublication
    ?`SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16
      WHERE NOT (${zeroPublicationConflict('?2','?3','?17')})`
    :'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';
  await env.DB.batch([
    ...prelude,
    env.DB.prepare(
      `INSERT INTO profile_account_day_generations_v2
        (id, profile_id, date, week_start, generation, as_of, device_count,
         device_version_vector_json, row_count, chunk_count, rows_hash, total_seconds,
         total_hash, complete, incomplete_devices_json, created_at)
       ${dayGenerationValues}`
    ).bind(
      dayGenerationId, profileId, candidate.date, weekStart, dayGeneration, dayAccount.asOf,
      dayAccount.deviceVersionVector.length, canonicalDeviceAccountJson(dayAccount.deviceVersionVector),
      dayAccount.rows.length, dayChunks.length, await hashDeviceAccountValue(dayAccount.rows),
      dayAccount.totalSeconds, dayAccount.totalHash,
      dayAccount.complete ? 1 : 0, canonicalDeviceAccountJson(dayAccount.incompleteDevices), now,
      ...(zeroPublication?[deviceId]:[])
    ),
    ...dayChunks.map((chunk) => env.DB.prepare(
      `INSERT INTO profile_account_day_chunks_v2
        (generation_id, chunk_index, row_count, chunk_hash, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(
      dayGenerationId, chunk.chunkIndex, chunk.rowCount, chunk.chunkHash,
      canonicalDeviceAccountJson(chunk.rows), now
    )),
    env.DB.prepare(
      `INSERT INTO profile_account_week_generations_v2
        (id, profile_id, week_start, week_end, generation, as_of, day_version_vector_json,
         device_version_vector_json, profile_total_json, total_hash, complete,
         incomplete_devices_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      weekGenerationId, profileId, weekAccount.weekStart, weekAccount.weekEnd, weekGeneration,
      weekAccount.asOf, canonicalDeviceAccountJson(weekAccount.dayVersionVector),
      canonicalDeviceAccountJson(weekAccount.deviceVersionVector), canonicalDeviceAccountJson(weekAccount.profileTotal),
      weekAccount.totalHash, weekAccount.complete ? 1 : 0,
      canonicalDeviceAccountJson(weekAccount.incompleteDevices), now
    ),
    env.DB.prepare(
      `INSERT INTO device_account_heads_v2
        (profile_id, device_id, date, manifest_id, revision, stats_hash, raw_fact_hash,
         complete, loss_count, generated_at, committed_at, published_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(profile_id, device_id, date) DO UPDATE SET
         manifest_id = excluded.manifest_id, revision = excluded.revision,
         stats_hash = excluded.stats_hash, raw_fact_hash = excluded.raw_fact_hash,
         complete = excluded.complete, loss_count = excluded.loss_count,
         generated_at = excluded.generated_at, committed_at = excluded.committed_at,
         published_at = excluded.published_at
       WHERE excluded.revision > device_account_heads_v2.revision`
    ).bind(
      profileId, deviceId, candidate.date, candidate.manifestId, candidate.revision,
      candidate.statsHash, candidate.rawFactHash, candidate.complete ? 1 : 0, candidate.lossCount,
      candidate.generatedAt, candidate.committedAt, now
    ),
    env.DB.prepare(
      `INSERT INTO profile_account_day_heads_v2
        (profile_id, date, generation_id, generation, total_hash, complete, as_of, published_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(profile_id, date) DO UPDATE SET
         generation_id = excluded.generation_id, generation = excluded.generation,
         total_hash = excluded.total_hash, complete = excluded.complete,
         as_of = excluded.as_of, published_at = excluded.published_at`
    ).bind(profileId, candidate.date, dayGenerationId, dayGeneration, dayAccount.totalHash, dayAccount.complete ? 1 : 0, dayAccount.asOf, now),
    env.DB.prepare(
      `INSERT INTO profile_account_week_heads_v2
        (profile_id, week_start, generation_id, generation, total_hash, complete, as_of, published_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(profile_id, week_start) DO UPDATE SET
         generation_id = excluded.generation_id, generation = excluded.generation,
         total_hash = excluded.total_hash, complete = excluded.complete,
         as_of = excluded.as_of, published_at = excluded.published_at`
    ).bind(profileId, weekStart, weekGenerationId, weekGeneration, weekAccount.totalHash, weekAccount.complete ? 1 : 0, weekAccount.asOf, now),
    env.DB.prepare(
      `INSERT INTO profile_account_publication_events_v2
        (id, profile_id, device_id, date, revision, manifest_id, day_generation,
         week_generation, event_code, error_code, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'published', NULL, ?)`
    ).bind(eventId, profileId, deviceId, candidate.date, candidate.revision, candidate.manifestId, dayGeneration, weekGeneration, now),
    env.DB.prepare(
      `DELETE FROM profile_account_publication_events_v2 WHERE id IN (
         SELECT id FROM profile_account_publication_events_v2 WHERE profile_id = ?
          ORDER BY created_at DESC LIMIT -1 OFFSET 200
       )`
    ).bind(profileId),
  ]);

  return {
    published: true,
    publishedRevision: candidate.revision,
    publishedAt: now,
    dayGeneration,
    dayTotalHash: dayAccount.totalHash,
    weekGeneration,
    weekTotalHash: weekAccount.totalHash,
  };
}

export async function listPublishedDeviceAccountsForWeek(env: Env, profileId: string, weekStart: string,
  versionVector?: Array<{deviceId: string; manifestId: string; date: string; revision: number; statsHash: string; complete: boolean}>): Promise<DeviceAccountManifestV2[]> {
  const { weekEnd } = getBeijingWeekPeriod(weekStart);
  if (versionVector) {
    // 传输快照必须读取该周generation确认的版本，不能混入读取期间变化的设备头。
    const accounts: DeviceAccountManifestV2[] = [];
    for (const reference of versionVector) {
      checkScope(reference.date >= weekStart && reference.date <= weekEnd);
      const account = await readManifestAccountV2(env, reference.manifestId);
      if (!account) throw new Error('PROFILE_ACCOUNT_DEVICE_HEAD_MISSING');
      checkScope(account.profileId === profileId && account.deviceId === reference.deviceId && account.date === reference.date);
      if (account.revision !== reference.revision || account.statsHash !== reference.statsHash)
        throw new Error('PROFILE_ACCOUNT_SOURCE_VERSION_MISMATCH');
      accounts.push({ ...account, complete: account.complete && reference.complete });
    }
    return accounts;
  }
  const result = await env.DB.prepare(
    `SELECT manifest_id, device_id, date, revision FROM device_account_heads_v2
      WHERE profile_id = ? AND date >= ? AND date <= ? ORDER BY date ASC, device_id ASC`
  ).bind(profileId, weekStart, weekEnd).all<any>();
  const accounts: DeviceAccountManifestV2[] = [];
  for (const row of result.results || []) {
    const account = await readManifestAccountV2(env, row.manifest_id);
    if (!account) throw new Error('PROFILE_ACCOUNT_DEVICE_HEAD_MISSING');
    checkScope(account.profileId === profileId && account.deviceId === row.device_id && account.date === row.date);
    accounts.push(account);
  }
  return accounts;
}
