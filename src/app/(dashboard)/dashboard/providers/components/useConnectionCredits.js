"use client";

import { useEffect, useState } from "react";
import { isUsageEligible } from "@/shared/utils/usageEligibility";
import {
  QUOTA_CACHE_DATA,
  QUOTA_WINDOWS_CACHE,
  readCreditWindowsCache,
  summarizeCreditWindows,
} from "@/shared/utils/creditWindows";

export default function useConnectionCredits(providerId, connections) {
  const [credits, setCredits] = useState({});
  // Toggling, editing or sorting a connection should not refetch its quota.
  const ids = connections.filter(isUsageEligible).map((c) => c.id).sort().join("\0");

  useEffect(() => {
    if (!ids) return;
    const connectionIds = ids.split("\0");
    const controller = new AbortController();
    const { signal } = controller;
    let overview;
    const update = () => {
      if (signal.aborted) return;
      let cache;
      try {
        cache = readCreditWindowsCache(window.localStorage);
      } catch { /* Storage may be disabled. The overview still works. */ }
      setCredits(summarizeCreditWindows({
        quotaCache: cache?.quotaCache,
        connections: overview ?? cache?.connections,
        connectionIds,
      }).byConnection);
    };
    const onStorage = (event) => {
      if (event.key === QUOTA_WINDOWS_CACHE) overview = undefined;
      if (event.key === QUOTA_WINDOWS_CACHE || event.key === QUOTA_CACHE_DATA) update();
    };
    window.addEventListener("storage", onStorage);
    // Paint the tracker's cache first, then refresh just this provider.
    Promise.resolve().then(update);
    fetch(`/api/usage/quotas?provider=${encodeURIComponent(providerId)}`, { signal, cache: "no-store" })
      .then((response) => response.ok ? response.json() : null)
      .then((body) => {
        if (!Array.isArray(body?.connections)) return;
        overview = body.connections;
        update();
      })
      .catch(() => { /* No snapshot and no response leaves the badge unavailable. */ });
    return () => {
      controller.abort();
      window.removeEventListener("storage", onStorage);
    };
  }, [ids, providerId]);

  return ids ? credits : {};
}
