// 定时自动备份：服务进程内每 60s 轮询一次，逐个检查已启用的 provider 是否到期。
// 上次尝试时间用 cloudBackupState.updated_at（每次备份成功/失败都会刷新），
// 失败后同样等满一个间隔再重试，不会每个 tick 反复打云端。
import { listStates } from "./store.js";
import { runCloudBackup, isCloudBackupRunning } from "./service.js";

export function shouldRunScheduled(state, nowMs = Date.now()) {
  const interval = Number(state?.interval_min);
  if (!state?.enabled || !state?.provider || !Number.isFinite(interval) || interval <= 0) return false;
  if (isCloudBackupRunning()) return false;
  const lastAttempt = Date.parse(state.updated_at || state.last_backup_at || "") || 0;
  if (lastAttempt && nowMs - lastAttempt < interval * 60 * 1000) return false;
  return true;
}

export function dueProviders(states = [], nowMs = Date.now()) {
  return states.filter((s) => shouldRunScheduled(s, nowMs)).map((s) => s.provider);
}

let timer = null;

export function startCloudBackupScheduler({ intervalMs = 60 * 1000 } = {}) {
  if (timer || !intervalMs || intervalMs <= 0) return timer;
  timer = setInterval(async () => {
    try {
      const states = await listStates();
      for (const provider of dueProviders(states)) {
        await runCloudBackup(provider).catch((err) => {
          console.warn(`[cloud-backup] 定时备份 ${provider} 失败:`, err?.message || err);
        });
      }
    } catch (err) {
      console.warn("[cloud-backup] 定时轮询异常:", err?.message || err);
    }
  }, intervalMs);
  if (typeof timer.unref === "function") timer.unref();
  return timer;
}

export function stopCloudBackupScheduler() {
  if (timer) clearInterval(timer);
  timer = null;
}
