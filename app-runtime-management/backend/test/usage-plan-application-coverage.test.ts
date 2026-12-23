import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  APPLICATION_FIXED_IDENTITY_SECONDS_ALGORITHM, createUsageAccountV2, type UsageAccountRowV2,
} from '@timeonchrome/app-runtime-contracts/usage-account';
import { readUsagePlanApplication } from '../src/usagePlanApplication';

const weekdays = ['2026-12-21', '2026-12-22', '2026-12-23'];
const day = 86_400_000;
const midnight = (date: string) => Date.parse(`${date}T00:00:00+08:00`);
const now = Date.parse('2026-12-23T13:30:00+08:00');
const established = midnight('2026-12-01');
const db = env.RUNTIME_DB;

async function fixture({ publishAll = true } = {}) {
  const machine = crypto.randomUUID();
  const accountId = `account-${machine}`;
  const childId = `child-${machine}`;
  const scope = { accountId, childId, fromDate: weekdays[0], toDate: weekdays[2], webActivated: false };
  const user = (version: number) => `user-${version}`;
  const run = (sql: string, ...args: unknown[]) => db.prepare(sql).bind(...args).run();
  await run(`INSERT INTO runtime_machines_v2
    (id,account_id,platform,token_hash,last_seen_at_ms,created_at_ms,updated_at_ms)
    VALUES (?,?,'macos',?,?,?,?)`, machine, accountId, machine, now, established, now);
  for (const [version, seen] of [[93, now - 60_000], [2, midnight('2026-12-20')], [2267, midnight('2026-12-16')]]) {
    await run(`INSERT INTO runtime_machine_users_v2
      (machine_id,local_user_id,display_name,first_seen_at_ms,last_seen_at_ms,session_active) VALUES (?,?,?,?,?,1)`,
    machine, user(version), user(version), established, seen);
    await run(`INSERT INTO runtime_user_assignments_v2
      (machine_id,local_user_id,assignment_version,child_id,protected,assignment_source,effective_at_ms,created_at_ms)
      VALUES (?,?,?,?,1,'override',?,?)`, machine, user(version), version, childId, established, established);
  }

  async function publish(date: string, version: number, seconds: number, staged = false) {
    const through = Math.min(now - 3_600_000, midnight(date) + day);
    const row = (hour: number | null, category: 'restrictedEntertainment' | null, duration: number): UsageAccountRowV2 => ({
      kind: category ? 'category' : 'total', hour, category, duration, subjectKey: null, displayName: null,
    });
    const rows = [row(null, null, seconds), ...Array.from({ length: 24 }, (_, hour) => row(hour, null, hour === 0 ? seconds : 0)),
      row(null, 'restrictedEntertainment', seconds), row(0, 'restrictedEntertainment', seconds)];
    const { manifest, chunks } = await createUsageAccountV2({ schemaVersion: 2, sourceKind: 'application', durationUnit: 'seconds',
      timezone: 'Asia/Shanghai', date, childId, revision: 1, generatedAtMs: through, settledThroughMs: through,
      algorithmVersion: APPLICATION_FIXED_IDENTITY_SECONDS_ALGORITHM, policyVersions: [], associationVersion: null,
      correctionVersion: 0, rawFactCount: 1, rawFactHash: 'a'.repeat(64), complete: true, reasonCodes: [],
      applicationUsage: { nonSpecialTotal: seconds, nonSpecialCategories: { restrictedEntertainment: seconds }, specialTotal: 0,
        complete: true, reasonCodes: [] },
    }, rows);
    const id = `${machine}-${date}-${version}`;
    await db.batch([
      db.prepare(`INSERT INTO runtime_application_account_manifests_v1
        (id,machine_id,local_user_id,assignment_version,account_id,child_id,date,revision,manifest_hash,manifest_json,state,created_at_ms,received_at_ms)
        VALUES (?,?,?,?,?,?,?,1,?,?,'received',?,?)`)
        .bind(id, machine, user(version), version, accountId, childId, date, manifest.manifestHash, JSON.stringify(manifest), through, through),
      ...chunks.map(chunk => db.prepare('INSERT INTO runtime_application_account_chunks_v1 VALUES (?,?,?,?)')
        .bind(id, chunk.chunkIndex, chunk.chunkHash, JSON.stringify(chunk.rows))),
    ]);
    const commit = () => run(`INSERT INTO runtime_application_account_publications_v1
      (machine_id,local_user_id,assignment_version,account_id,child_id,date,revision,manifest_id,source_revision,published_at_ms)
      VALUES (?,?,?,?,?,?,1,?,?,?)`, machine, user(version), version, accountId, childId, date, id, manifest.manifestHash, through);
    if (!staged) await commit();
    return commit;
  }

  await publish(weekdays[0], 93, 100);
  if (publishAll) await publish(weekdays[1], 93, 200);
  await publish(weekdays[2], 93, 300);
  const clock = (version: number, first: number, last: number) => run(`UPDATE runtime_machine_users_v2
    SET first_seen_at_ms=?,last_seen_at_ms=? WHERE machine_id=? AND local_user_id=?`, first, last, machine, user(version));
  const raw = (date: string, version: number) => {
    const starts = midnight(date) + 1000;
    return run(`INSERT INTO runtime_usage_segments_v2
      (id,machine_id,local_user_id,assignment_version,child_id,runtime_session_id,platform,runtime_identity,start_at_ms,
        end_at_ms,duration_ms,end_reason,content_hash,uploaded_at_ms)
      VALUES (?,?,?,?,?,'session','macos','test-app',?,?,1000,'idle','isolated',?)`,
    crypto.randomUUID(), machine, user(version), version, childId, starts, starts + 1000, now);
  };
  const diagnostic = (date: string, version: number) => run(`INSERT INTO runtime_usage_diagnostic_segments_v2
    (id,machine_id,local_user_id,assignment_version,child_id,runtime_session_id,platform,clock_epoch_id,
      wall_time_ms,monotonic_time_ms,diagnostic_code,content_hash,uploaded_at_ms)
    VALUES (?,?,?,?,?,'session','macos','epoch',?,1000,'clockReset','isolated',?)`,
  crypto.randomUUID(), machine, user(version), version, childId, midnight(date) + 1000, now);
  return { clock, diagnostic, machine, publish, raw, run, scope, user,
    read: (database: D1Database = db) => readUsagePlanApplication(database, scope, now) };
}

type Result = Awaited<ReturnType<typeof readUsagePlanApplication>>;
const days = (result: Result) => {
  if (!('days' in result) || !result.days) throw new Error('Missing plan projection');
  return result.days;
};
const usage = (result: Result) => days(result).map(({ snapshot }) => snapshot?.applicationUsage.nonSpecialTotal ?? null);

afterEach(() => vi.useRealTimers());

describe('应用计划用量的逐日来源覆盖', () => {
  it('只有协商的执行读取能使用缺其他来源的已核实并集，恢复后不叠加', async () => {
    const f = await fixture({ publishAll: false });
    const read = async () => days(await readUsagePlanApplication(db, f.scope, now, undefined, false, true));
    await f.raw(weekdays[0], 2);
    await f.clock(2267, established, now);
    const old = days(await f.read());
    expect(old.every(d => !('lowerBoundSnapshot' in d))).toBe(true);
    const partial = await read();
    expect(partial.map(d => d.snapshot)).toEqual([null, null, null]);
    expect(partial.map(d => d.lowerBoundSnapshot?.applicationUsage.nonSpecialTotal)).toEqual([100, undefined, 300]);
    expect(partial[0].lowerBoundSnapshot?.references.length).toBe(1);
    await f.publish(weekdays[0], 2, 10);
    const recovered = await read();
    expect(recovered[0].snapshot?.applicationUsage.nonSpecialTotal).toBe(110);
    expect(recovered[0]).not.toHaveProperty('lowerBoundSnapshot');
    const foreign = days(await readUsagePlanApplication(db, { ...f.scope, accountId: 'foreign' }, now, undefined, false, true));
    expect(foreign.every(d => !d.snapshot && !d.lowerBoundSnapshot)).toBe(true);
  });

  it('上周最后出现但本周无活动的两个来源不阻断三天有效发布', async () => {
    const f = await fixture();
    const result = await f.read();
    expect(usage(result)).toEqual([100, 200, 300]);
    expect(days(result).map(({ snapshot }) => snapshot?.references.length)).toEqual([1, 1, 1]);
    expect(await f.read()).toEqual(result);
  });

  it('保留首次历史观察与最近观察，同日心跳稳定，旧依据不能通过复核', async () => {
    const f = await fixture();
    const original = await f.read();
    await f.clock(2, midnight(weekdays[0]), now - 1000);
    const observed = await f.read();
    expect(usage(observed)).toEqual([null, 200, null]);
    await f.clock(2, midnight(weekdays[0]), now);
    expect(await f.read()).toEqual(observed);
    await expect(readUsagePlanApplication(db, { ...f.scope, basis: original.basis }, now))
      .rejects.toMatchObject({ status: 409, code: 'PLAN_APPLICATION_BASIS_CHANGED' });
  });

  it('原段、诊断及待发布清单各自保留待核，发布后只计算各来源一次', async () => {
    const f = await fixture();
    await f.raw(weekdays[0], 2);
    expect(usage(await f.read())).toEqual([null, 200, 300]);
    await f.diagnostic(weekdays[1], 2267);
    expect(usage(await f.read())).toEqual([null, null, 300]);
    const commit = await f.publish(weekdays[2], 2, 30, true);
    expect(usage(await f.read())).toEqual([null, null, null]);
    await f.publish(weekdays[0], 2, 10);
    await f.publish(weekdays[1], 2267, 20);
    await commit();
    const recovered = await f.read();
    expect(usage(recovered)).toEqual([110, 220, 330]);
    expect(days(recovered).map(({ snapshot }) => snapshot?.references.length)).toEqual([2, 2, 2]);
    expect(await f.read()).toEqual(recovered);
  });

  it('缺少可信发布、用户记录或有效观察时间仍待核', async () => {
    vi.setSystemTime(now);
    const f = await fixture({ publishAll: false });
    expect(usage(await f.read())).toEqual([100, null, 300]);
    for (const [first, last] of [[established, now + 1000], [0, now], [now, now - 1000]]) {
      await f.clock(2, first, last);
      expect(usage(await f.read())).toEqual([null, null, null]);
    }
    await f.run('DELETE FROM runtime_machine_users_v2 WHERE machine_id=? AND local_user_id=?', f.machine, f.user(2));
    expect(usage(await f.read())).toEqual([null, null, null]);
  });

  it('已失效分配在生效范围内仍待核，失效后及其他账号均不混用证据', async () => {
    const f = await fixture();
    await f.clock(2, 0, 0);
    const ends = midnight(weekdays[1]);
    await f.run(`INSERT INTO runtime_user_assignments_v2
      (machine_id,local_user_id,assignment_version,child_id,protected,assignment_source,effective_at_ms,created_at_ms)
      VALUES (?,?,3,NULL,0,'unprotected',?,?)`, f.machine, f.user(2), ends, ends);
    expect(usage(await f.read())).toEqual([null, 200, 300]);
    expect(usage(await readUsagePlanApplication(db, { ...f.scope, accountId: 'foreign-account' }, now)))
      .toEqual([null, null, null]);
  });

  it('在途跨日观察使依据失效，当日正常心跳不改变依据', async () => {
    vi.setSystemTime(now);
    const f = await fixture();
    const duringFirstBatch = (mutate: () => Promise<unknown>) => {
      let batches = 0;
      return new Proxy(db, { get(target, property) {
        if (property === 'batch') return async <T>(statements: D1PreparedStatement[]) => {
          const results = await target.batch<T>(statements);
          if (++batches === 1) await mutate();
          return results;
        };
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      } });
    };
    const original = await f.read();
    expect(await f.read(duringFirstBatch(async () => {
      vi.setSystemTime(now + 1000);
      await f.clock(93, established, now + 1000);
    }))).toEqual(original);
    await expect(f.read(duringFirstBatch(() => f.clock(2, established, now))))
      .rejects.toMatchObject({ status: 409, code: 'PLAN_APPLICATION_BASIS_CHANGED' });
    expect(usage(await f.read())).toEqual([100, 200, null]);
  });
});
