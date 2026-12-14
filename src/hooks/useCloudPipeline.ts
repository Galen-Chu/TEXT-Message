/**
 * 無人值守發文的前端狀態機(PIPELINE-PLAN 架構 2 / P4,2026-12-08)。
 * 鏡像 useThreadsProxy 的慣例:未設 VITE_API_BASE = disabled(相關 UI 不出現)、
 * installId 對應 worker 保管的規則與內容池。
 *
 * 分工鐵則:**生成永遠在瀏覽器**(Gemini 金鑰不離開瀏覽器,CLAUDE.md 紅線)——
 * 這個 hook 只負責把「已經生成好的貼文成品」送進池、以及讀寫週期規則;
 * worker 到點只從池裡取一篇排進佇列,不生成任何內容。
 * 因此 P4 是「無人**發佈**」,不是「無人生成」:池見底仍要開站補糧。
 *
 * 時區:`tzOffsetMinutes` 一律由這裡以瀏覽器的 getTimezoneOffset() 算出並存進規則,
 * worker 只做純算術(不做 IANA 時區換算,理由見 worker/src/pipeline/rule.ts 檔頭)。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  addPoolItems,
  getPostingRule,
  listPool,
  removePoolItems,
  savePostingRule,
  type BackendErrorCode,
  type BackendResult,
  type PoolItemView,
  type PostingRuleView,
} from '../services/backend/client';
import { BACKEND_API_BASE, BACKEND_ENABLED } from '../services/backend/config';
import { getInstallId } from '../services/backend/installId';

export interface UseCloudPipelineResult {
  enabled: boolean;
  /** 規則(null=這個安裝還沒設過);loaded 用來區分「沒有規則」與「還沒讀過」。 */
  rule: PostingRuleView | null;
  ruleLoaded: boolean;
  ruleLoading: boolean;
  /** 回傳當下規則(null=沒有規則或讀取失敗);**呼叫端不要讀 state**——state 要等重渲染才更新。 */
  loadRule: () => Promise<PostingRuleView | null>;
  /** 寫入規則(tzOffsetMinutes 由瀏覽器當下時區算出)。 */
  saveRule: (opts: {
    enabled: boolean;
    platform: string;
    time: string;
  }) => Promise<BackendResult<{ rule: PostingRuleView }> | null>;
  /** 內容池,**FIFO**——`pool[0]` 就是下次規則到點要發的那篇。 */
  pool: PoolItemView[];
  poolSize: number;
  poolLimit: number;
  poolLoaded: boolean;
  poolLoading: boolean;
  /**
   * 回傳**當下**的池快照(null=讀取失敗)。補糧前的存量判斷一定要用這個回傳值,
   * 不能讀 `poolSize` state——state 要等重渲染才更新,在同一個 async 流程裡讀到的是舊值
   * (架構 1 的佇列比對就踩過這個形狀)。
   */
  loadPool: () => Promise<{ items: PoolItemView[]; size: number; limit: number } | null>;
  /** 把已生成好的貼文成品送進池(生成在呼叫端做完)。 */
  addToPool: (opts: {
    texts: string[];
    platform: string;
    source?: string;
  }) => Promise<BackendResult<{ added: number; size: number; limit: number }> | null>;
  removeFromPool: (itemId: string) => Promise<BackendResult<{ removed: number; size: number }> | null>;
  clearPool: () => Promise<BackendResult<{ removed: number; size: number }> | null>;
  busy: boolean;
  /** 最近一次失敗的錯誤碼(pool_full / invalid_time 等可行動錯誤,UI 誠實顯示)。 */
  lastError: BackendErrorCode | null;
}

/** 瀏覽器時區偏移(UTC−本機,分鐘;UTC+8 = −480)——與 worker 的純算術約定一致。 */
export function currentTzOffsetMinutes(now = new Date()): number {
  return now.getTimezoneOffset();
}

export function useCloudPipeline(
  platform: 'threads' | 'facebook' | 'linkedin' = 'threads',
): UseCloudPipelineResult {
  const installId = useRef(getInstallId()).current;
  const [rule, setRule] = useState<PostingRuleView | null>(null);
  const [ruleLoaded, setRuleLoaded] = useState(false);
  const [ruleLoading, setRuleLoading] = useState(false);
  const [pool, setPool] = useState<PoolItemView[]>([]);
  const [poolSize, setPoolSize] = useState(0);
  const [poolLimit, setPoolLimit] = useState(0);
  const [poolLoaded, setPoolLoaded] = useState(false);
  const [poolLoading, setPoolLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [lastError, setLastError] = useState<BackendErrorCode | null>(null);
  const busyRef = useRef(false);
  const ruleReqId = useRef(0);
  const poolReqId = useRef(0);

  const loadRule = useCallback(async () => {
    if (!BACKEND_ENABLED) return null;
    const id = ++ruleReqId.current;
    setRuleLoading(true);
    const r = await getPostingRule({ base: BACKEND_API_BASE, installId, platform });
    // 連點兩次只認最後一次的結果(避免舊回應覆蓋新回應)
    if (id !== ruleReqId.current) return null;
    setRuleLoading(false);
    setRuleLoaded(true);
    if (r.ok) {
      setRule(r.data.rule);
      setLastError(null);
      return r.data.rule;
    }
    setLastError(r.code);
    return null;
  }, [installId, platform]);

  const loadPool = useCallback(async () => {
    if (!BACKEND_ENABLED) return null;
    const id = ++poolReqId.current;
    setPoolLoading(true);
    const r = await listPool({ base: BACKEND_API_BASE, installId, platform });
    if (id !== poolReqId.current) return null;
    setPoolLoading(false);
    setPoolLoaded(true);
    if (r.ok) {
      setPool(r.data.items);
      setPoolSize(r.data.size);
      setPoolLimit(r.data.limit);
      setLastError(null);
      return r.data;
    }
    // 讀取失敗保留上一次成功的內容(清空會讓畫面在暫時性錯誤下閃爛掉)
    setLastError(r.code);
    return null;
  }, [installId, platform]);

  // 掛載或切換平台時讀一次該平台的規則與池(沿 useThreadsProxy 的 refresh 慣例)。
  useEffect(() => {
    if (!BACKEND_ENABLED) return;
    void loadRule();
    void loadPool();
  }, [loadRule, loadPool]);

  /** 同步鎖:防同一影格內的快速連點在 React 重渲染前穿過 disabled 屬性(沿 useThreadsProxy)。 */
  const guarded = useCallback(async <T,>(fn: () => Promise<T>): Promise<T | null> => {
    if (busyRef.current) return null;
    busyRef.current = true;
    setBusy(true);
    try {
      return await fn();
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, []);

  const saveRule = useCallback(
    (opts: { enabled: boolean; platform: string; time: string }) =>
      guarded(async () => {
        const r = await savePostingRule({
          base: BACKEND_API_BASE,
          installId,
          enabled: opts.enabled,
          platform: opts.platform,
          time: opts.time,
          tzOffsetMinutes: currentTzOffsetMinutes(),
        });
        if (r.ok) {
          setRule(r.data.rule);
          setRuleLoaded(true);
          setLastError(null);
        } else {
          setLastError(r.code);
        }
        return r;
      }),
    [guarded, installId],
  );

  const addToPool = useCallback(
    (opts: { texts: string[]; platform: string; source?: string }) =>
      guarded(async () => {
        const r = await addPoolItems({
          base: BACKEND_API_BASE,
          installId,
          texts: opts.texts,
          platform: opts.platform,
          source: opts.source,
        });
        if (r.ok) setLastError(null);
        else setLastError(r.code);
        await loadPool();
        return r;
      }),
    [guarded, installId, loadPool],
  );

  const removeFromPool = useCallback(
    (itemId: string) =>
      guarded(async () => {
        const r = await removePoolItems({ base: BACKEND_API_BASE, installId, platform, itemId });
        if (!r.ok) setLastError(r.code);
        await loadPool();
        return r;
      }),
    [guarded, installId, platform, loadPool],
  );

  const clearPool = useCallback(
    () =>
      guarded(async () => {
        const r = await removePoolItems({ base: BACKEND_API_BASE, installId, platform, all: true });
        if (!r.ok) setLastError(r.code);
        await loadPool();
        return r;
      }),
    [guarded, installId, platform, loadPool],
  );

  return {
    enabled: BACKEND_ENABLED,
    rule,
    ruleLoaded,
    ruleLoading,
    loadRule,
    saveRule,
    pool,
    poolSize,
    poolLimit,
    poolLoaded,
    poolLoading,
    loadPool,
    addToPool,
    removeFromPool,
    clearPool,
    busy,
    lastError,
  };
}
