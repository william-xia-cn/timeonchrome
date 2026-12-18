import type {Env} from '../db/middleware';
import {buildAuditDeviceAccountFromSegments,compareDeviceAccountAudit} from '../../../extension/core/account-reconciliation-v2.js';
import {canonicalDeviceAccountJson,hashDeviceAccountValue,splitDeviceAccountRows,validateDeviceAccountRows} from '../../../extension/core/device-account-v2.js';
import {readRawSegments} from './accountReconciliationV2';
import {publishDeviceAccountWithEvidenceV2,readManifestAccountV2} from './profileAccountsV2';

const date='2026-12-15', priorRevision=80, nextRevision=81, priorCutoff=1797348118562;
const dayStart=Date.parse(date+'T00:00:00+08:00'), dayEnd=dayStart+86400000;
const priorCount=443, frozenCount=464;
const groups=['daily_domain','hourly_domain','daily_target','hourly_target'];
const hex=/^[a-f0-9]{64}$/;
const id=/^[A-Za-z0-9:_-]{1,128}$/;

export type HistoricalDeviceRepairProof={
  accountId:string;profileId:string;deviceId:string;priorManifestHash:string;rawFactHash:string;cutoffMs:number;
};
type ScopeRow={manifest_id:string;manifest_hash:string;revision:number;clock:number|null;max_revision:number;binding_epoch:number};

function accountMatches(rows:any[],active:number,rest:number) {
  const grouped=rows.filter(row=>row.channel==='active');
  const sum=(kind:string,bucket?:string)=>grouped.filter(row=>row.kind===kind&&(!bucket||row.quotaBucket===bucket))
    .reduce((seconds,row)=>seconds+row.durationSeconds,0);
  return groups.every(kind=>sum(kind)===active)&&sum('daily_target','rest')===rest&&sum('hourly_target','rest')===rest;
}

function factsMatch(raw:any[],prefix:any[]) {
  if(raw.length!==frozenCount||prefix.length!==priorCount||new Set(raw.map(row=>row.id)).size!==frozenCount||
    raw.some(row=>row.date!==date||!Number.isSafeInteger(row.startMs)||!Number.isSafeInteger(row.endMs)||
      !Number.isSafeInteger(row.durationSeconds)||row.durationSeconds<0||row.startMs<dayStart||row.endMs>dayEnd||
      row.startMs>row.endMs||row.durationSeconds>Math.ceil((row.endMs-row.startMs)/1000)))return false;
  const known=new Set(prefix.map(row=>row.id));
  const late=raw.filter(row=>!known.has(row.id)&&row.channel==='active'&&row.durationSeconds>0);
  return late.length===18&&late.reduce((sum,row)=>sum+row.durationSeconds,0)===1776&&late.every(row=>
    row.quotaBucketAtTime==='rest'&&raw.every(other=>row.id===other.id||other.channel!=='active'||other.durationSeconds===0||
      row.startMs>=other.endMs||other.startMs>=row.endMs));
}

/** 已批准的历史设备日补救。此模块无公网入口、计划任务或自行选择档案的权限。 */
export async function repairHistoricalDeviceAccountV2(env:Env,proof:HistoricalDeviceRepairProof,now=Date.now()) {
  if(!proof||![proof.accountId,proof.profileId,proof.deviceId].every(value=>typeof value==='string'&&id.test(value))||
    !hex.test(proof.priorManifestHash)||!hex.test(proof.rawFactHash)||!Number.isSafeInteger(proof.cutoffMs)||
    proof.cutoffMs<dayEnd||proof.cutoffMs>now)throw Error('DEVICE_ACCOUNT_REPAIR_INVALID_PROOF');
  const {accountId,profileId,deviceId,cutoffMs,priorManifestHash,rawFactHash}=proof;
  const proofHash=await hashDeviceAccountValue({accountId,profileId,deviceId,date,cutoffMs,priorManifestHash,rawFactHash});
  const replay=async()=>{
    const row=await env.DB.prepare(`SELECT r.proof_hash,h.revision,h.published_at FROM device_account_history_repairs_v2 r
      JOIN profiles p ON p.id=r.profile_id JOIN devices d ON d.id=r.device_id AND d.profile_id=p.id
      JOIN device_account_heads_v2 h ON h.profile_id=r.profile_id AND h.device_id=r.device_id AND h.date=r.date
        AND h.manifest_id=r.repair_manifest_id
      WHERE r.profile_id=? AND r.device_id=? AND r.date=? AND p.account_id=? AND d.status='bound' AND d.created_at<=?`)
      .bind(profileId,deviceId,date,accountId,priorCutoff).first<{proof_hash:string;revision:number;published_at:number}>();
    if(!row)return null;
    if(row.proof_hash!==proofHash||row.revision!==nextRevision)throw Error('DEVICE_ACCOUNT_REPAIR_CONFLICT');
    return {published:true,publishedRevision:row.revision,publishedAt:row.published_at,idempotent:true};
  };
  const existing=await replay();
  if(existing)return existing;

  const source=await env.DB.prepare(`SELECT h.manifest_id,m.manifest_hash,h.revision,k.revision AS clock,
    MAX(d.created_at,COALESCE(d.last_recovered_at,0),COALESCE(d.unbound_at,0)) AS binding_epoch,
    (SELECT MAX(revision) FROM device_account_manifests_v2 WHERE profile_id=?1 AND device_id=?2 AND date=?3) AS max_revision
    FROM device_account_heads_v2 h JOIN device_account_manifests_v2 m ON m.id=h.manifest_id AND m.revision=h.revision
    JOIN profiles p ON p.id=h.profile_id JOIN devices d ON d.id=h.device_id AND d.profile_id=p.id
    LEFT JOIN effective_web_clock_v1 k ON k.profile_id=p.id
    WHERE h.profile_id=?1 AND h.device_id=?2 AND h.date=?3 AND p.account_id=?4 AND d.status='bound' AND d.created_at<=?5`)
    .bind(profileId,deviceId,date,accountId,priorCutoff).first<ScopeRow>();
  if(!source||source.revision!==priorRevision||source.max_revision!==priorRevision||source.manifest_hash!==priorManifestHash||
    !Number.isSafeInteger(source.clock)||!Number.isSafeInteger(source.binding_epoch)) {
    const concurrent=await replay();
    if(concurrent)return concurrent;
    throw Error('DEVICE_ACCOUNT_REPAIR_SCOPE_CHANGED');
  }

  const [old,prefix,raw]=await Promise.all([
    readManifestAccountV2(env,source.manifest_id),
    readRawSegments(env,profileId,deviceId,date,priorCutoff),
    readRawSegments(env,profileId,deviceId,date,cutoffMs),
  ]);
  if(!old||old.profileId!==profileId||old.deviceId!==deviceId||old.date!==date||old.generatedAt!==priorCutoff||
    old.revision!==priorRevision||!old.complete||old.lossCount!==0||old.rawFactCount!==priorCount||
    !factsMatch(raw,prefix)||!accountMatches(old.rows,19967,12511))throw Error('DEVICE_ACCOUNT_REPAIR_INSUFFICIENT_EVIDENCE');

  // r80 已核验原发布分块哈希；旧范围复算核原段和逐桶秒数，保留原元数据。
  const prior=await buildAuditDeviceAccountFromSegments(date,prefix);
  const priorRows=validateDeviceAccountRows(old.rows,date);
  const diff=compareDeviceAccountAudit({...old,totalSeconds:priorRows.totalSeconds},prior);
  if(!priorRows.ok||!diff.rawFactHashMatched||diff.rawFactCountDelta!==0||diff.totalSecondsDelta!==0||diff.rowDifferenceCount!==0)
    throw Error('DEVICE_ACCOUNT_REPAIR_BASE_MISMATCH');

  const rebuilt=await buildAuditDeviceAccountFromSegments(date,raw);
  if(rebuilt.rawFactHash!==rawFactHash||!accountMatches(rebuilt.rows,21743,14287))throw Error('DEVICE_ACCOUNT_REPAIR_FROZEN_MISMATCH');
  const chunks=await splitDeviceAccountRows(rebuilt.rows);
  const manifestId=crypto.randomUUID();
  const base={schemaVersion:2,date,revision:nextRevision,generatedAt:cutoffMs,rowCount:rebuilt.rowCount,
    chunkCount:chunks.length,rawFactCount:frozenCount,rawFactHash,statsHash:rebuilt.statsHash,complete:true,lossCount:0};
  const manifestHash=await hashDeviceAccountValue(base);
  const beforePublish=[
    env.DB.prepare(`INSERT INTO device_account_manifests_v2
      (id,profile_id,device_id,date,revision,generated_at,row_count,chunk_count,raw_fact_count,raw_fact_hash,
        stats_hash,complete,loss_count,manifest_hash,status,created_at,updated_at,committed_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,1,0,?,'committed',?,?,?)`)
      .bind(manifestId,profileId,deviceId,date,nextRevision,cutoffMs,rebuilt.rowCount,chunks.length,frozenCount,rawFactHash,
        rebuilt.statsHash,manifestHash,now,now,now),
    ...chunks.map(chunk=>env.DB.prepare(`INSERT INTO device_account_chunks_v2
      (manifest_id,chunk_index,row_count,chunk_hash,payload_json,created_at) VALUES(?,?,?,?,?,?)`)
      .bind(manifestId,chunk.chunkIndex,chunk.rowCount,chunk.chunkHash,canonicalDeviceAccountJson(chunk.rows),now)),
    // 失去前置条件时 NOT NULL 使整批回滚；原账和更正的并发写由既有时钟覆盖。
    env.DB.prepare(`INSERT INTO device_account_history_repairs_v2
      (profile_id,device_id,date,proof_hash,prior_manifest_id,repair_manifest_id,created_at)
      VALUES(CASE WHEN EXISTS (
        SELECT 1 FROM device_account_heads_v2 h JOIN profiles p ON p.id=h.profile_id
        JOIN devices d ON d.id=h.device_id AND d.profile_id=p.id JOIN effective_web_clock_v1 k ON k.profile_id=p.id
        JOIN device_account_manifests_v2 m ON m.id=h.manifest_id AND m.manifest_hash=?10
        WHERE h.profile_id=?1 AND h.device_id=?2 AND h.date=?3 AND h.manifest_id=?5 AND h.revision=?8
          AND p.account_id=?9 AND d.status='bound' AND d.created_at<=?14 AND k.revision=?11
          AND MAX(d.created_at,COALESCE(d.last_recovered_at,0),COALESCE(d.unbound_at,0))=?15
      ) AND (SELECT MAX(revision) FROM device_account_manifests_v2 WHERE profile_id=?1 AND device_id=?2 AND date=?3)=?12
        AND (SELECT COUNT(*) FROM usage_segments_v1 WHERE profile_id=?1 AND device_id=?2 AND date=?3)=?13
      THEN ?1 ELSE NULL END,?2,?3,?4,?5,?6,?7)`)
      .bind(profileId,deviceId,date,proofHash,source.manifest_id,manifestId,now,priorRevision,accountId,priorManifestHash,source.clock,nextRevision,frozenCount,priorCutoff,source.binding_epoch),
  ];
  try {
    const result=await publishDeviceAccountWithEvidenceV2(env,{...base,manifestId,profileId,deviceId,
      committedAt:now,rows:rebuilt.rows},beforePublish);
    return {...result,idempotent:false};
  } catch(error) {
    const concurrent=await replay();
    if(concurrent)return concurrent;
    throw error;
  }
}
