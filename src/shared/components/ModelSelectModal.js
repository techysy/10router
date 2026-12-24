"use client";

import { useState, useMemo, useEffect } from "react";
import PropTypes from "prop-types";
import Modal from "./Modal";
import Button from "./Button";
import ProviderIcon from "./ProviderIcon";
import CapacityBadges from "./CapacityBadges";
import { useModelCaps } from "@/shared/hooks/useModelCaps";
import { getModelsByProviderId, getModelKind } from "@/shared/constants/models";
import { OAUTH_PROVIDERS, APIKEY_PROVIDERS, FREE_PROVIDERS, FREE_TIER_PROVIDERS, AI_PROVIDERS, isOpenAICompatibleProvider, isAnthropicCompatibleProvider, getProviderAlias } from "@/shared/constants/providers";
import { translate, getCurrentLocale } from "@/i18n/runtime";
import { promotionBadgeNote } from "@/shared/utils/offPeak";

// Provider order: OAuth first, then Free Tier, then API Key (matches dashboard/providers)
const PROVIDER_ORDER = [
  ...Object.keys(OAUTH_PROVIDERS),
  ...Object.keys(FREE_PROVIDERS),
  ...Object.keys(FREE_TIER_PROVIDERS),
  ...Object.keys(APIKEY_PROVIDERS),
];

// Providers that need no auth — candidates for the model selector (exclude
// registry-hidden ones). Whether each actually appears is decided per-mount by
// the user's topology visibility (see isTopologyVisibleFor below): the picker
// must agree with the providers page / usage topology canvas, so a noAuth
// channel the user hid from the topology (or that defaults hidden) must not
// resurface here.
const NO_AUTH_PROVIDER_IDS = Object.keys(FREE_PROVIDERS).filter(
  (id) => FREE_PROVIDERS[id].noAuth && !FREE_PROVIDERS[id].hidden
);

// 需要按账号拉取 live 目录的供应商（Cursor 的可选模型随账号订阅浮动；Zed 的
// 静态 registry 目录是空的、靠 passthrough 透传，由 modelsUrl 实时下发；
// QwenWork 的目录按账号套餐浮动且静态表只是兜底 —— 用户手建别名只有 4 个时
// 组合选择器会远落后于详情页的 live 目录，2026-11-23 用户报；PhanthyCode
// 的账号目录逐行带积分价，倍率徽章要跟官网「倍率」列同口径）。静态
// 目录只作拉取失败/为空时的兜底 —— 不同账号可能拿到不同的模型清单。
const LIVE_CATALOG_PROVIDERS = ["cursor", "zed", "qwenwork", "qwenwork-cn", "phanthycode", "xiaohuanxiong"];

// 上游促销徽章文案（「限免」/「会员限免」/「首发上线」/「限时1折」），按当前
// 语言取。详情页 ModelRow 走同一个 promotionBadgeNote，两处口径必须一致：
// 徽章只说价格，文案在 title 里解释这价格从哪来。
const promoBadgeNote = (promotion) => promotionBadgeNote(promotion, getCurrentLocale());

export default function ModelSelectModal({
  isOpen,
  onClose,
  onSelect,
  onDeselect,
  selectedModel,
  activeProviders = [],
  title,
  modelAliases = {},
  kindFilter = null,
  capFilter = null,
  addedModelValues = [],
  closeOnSelect = true,
}) {
  // Filter activeProviders by serviceKinds when kindFilter set (e.g. "webSearch", "webFetch")
  const filteredActiveProviders = useMemo(() => {
    if (!kindFilter) return activeProviders;
    return activeProviders.filter((p) => {
      const info = AI_PROVIDERS[p.provider];
      const kinds = info?.serviceKinds || ["llm"];
      return kinds.includes(kindFilter);
    });
  }, [activeProviders, kindFilter]);
  const { getCaps } = useModelCaps();
  const [searchQuery, setSearchQuery] = useState("");
  const [onlyConnected, setOnlyConnected] = useState(() => {
    if (typeof window === "undefined") return true;
    const saved = window.localStorage.getItem("modelSelectOnlyConnected");
    return saved !== null ? saved === "1" : true;
  });
  const [combos, setCombos] = useState([]);
  const [providerNodes, setProviderNodes] = useState([]);
  const [customModels, setCustomModels] = useState([]);
  const [disabledModels, setDisabledModels] = useState({});
  // 拓扑可见性（与供应商页 / 用量拓扑同一口径，2026-11-23 用户报）：noAuth
  // 免费渠道此前无条件进选择器，用户在拓扑里藏掉后仍会冒出来。
  const [topologyVisibility, setTopologyVisibility] = useState({});
  const [showCommunityProviders, setShowCommunityProviders] = useState(true);
  // live 目录按供应商分组缓存：{ [providerId]: models }
  const [liveCatalogModels, setLiveCatalogModels] = useState({});

  // noAuth 渠道的拓扑可见性 — 与 providers/page.js 的 topologyVisibleFor 和
  // UsageStats 的 isTopologyVisible 完全同语义（三处必须一起改）：
  // setting===false 隐藏 / setting===true 显示 / 未设置看 topologyHiddenByDefault。
  const isTopologyVisibleFor = (info, id) => {
    const setting = topologyVisibility?.[id];
    return setting === false
      ? false
      : setting === true
        ? true
        : !info.topologyHiddenByDefault;
  };

  // 每个 live 供应商取它所有已连接账号的 connection id。
  const liveConnectionIdsByProvider = useMemo(() => {
    const map = Object.fromEntries(LIVE_CATALOG_PROVIDERS.map((providerId) => [providerId, []]));
    for (const provider of activeProviders) {
      if (Object.hasOwn(map, provider.provider) && provider.id) map[provider.provider].push(provider.id);
    }
    // 兼容节点（openai/anthropic-compatible，用户自建「供应商」）也走 live 目录：
    // 节点新建后没有任何 alias/custom 注册时，选择器只出一个 placeholder chip
    // （「供应商X/model-id」孤行）—— 而节点的 /models 端点明明列得出真实模型。
    // 连接 id 即节点 id（isCustomProvider 分支按 providerId 匹配 providerNodes）。
    for (const provider of activeProviders) {
      if (provider.id && (isOpenAICompatibleProvider(provider.provider) || isAnthropicCompatibleProvider(provider.provider))) {
        if (!map[provider.provider]) map[provider.provider] = [];
        if (!map[provider.provider].includes(provider.id)) map[provider.provider].push(provider.id);
      }
    }
    return map;
  }, [activeProviders]);


  useEffect(() => {
    if (!isOpen) {
      setLiveCatalogModels({});
      return undefined;
    }

    let cancelled = false;
    // 逐供应商聚合其全部账号的目录；同 id 跨账号去重（provider:model 对唯一）。
    // 键集 = LIVE_CATALOG_PROVIDERS ∪ 兼容节点（liveConnectionIdsByProvider 已并入）。
    const catalogProviderIds = [...new Set([...LIVE_CATALOG_PROVIDERS, ...Object.keys(liveConnectionIdsByProvider)])];
    Promise.all(catalogProviderIds.map(async (providerId) => {
      const connectionIds = liveConnectionIdsByProvider[providerId];
      if (connectionIds.length === 0) return [providerId, []];
      const modelLists = await Promise.all(connectionIds.map(async (connectionId) => {
        const response = await fetch(`/api/providers/${connectionId}/models`, { cache: "no-store" });
        if (!response.ok) return [];
        const data = await response.json();
        return Array.isArray(data.models) ? data.models : [];
      }));
      const seen = new Set();
      return [providerId, modelLists.flat().filter((model) => {
        if (!model?.id || seen.has(model.id)) return false;
        seen.add(model.id);
        return true;
      })];
    }))
      .then((entries) => {
        if (!cancelled) setLiveCatalogModels(Object.fromEntries(entries));
      })
      .catch((error) => {
        // Do not hide the static fallback when the account catalog is unavailable.
        console.warn("Unable to load live catalog models for selector:", error);
        if (!cancelled) setLiveCatalogModels({});
      });

    return () => { cancelled = true; };
  }, [isOpen, liveConnectionIdsByProvider]);

  const fetchCombos = async () => {
    try {
      const res = await fetch("/api/combos");
      if (!res.ok) throw new Error(`Failed to fetch combos: ${res.status}`);
      const data = await res.json();
      setCombos(data.combos || []);
    } catch (error) {
      console.error("Error fetching combos:", error);
      setCombos([]);
    }
  };

  useEffect(() => {
    if (isOpen) fetchCombos();
  }, [isOpen]);

  const fetchProviderNodes = async () => {
    try {
      const res = await fetch("/api/provider-nodes");
      if (!res.ok) throw new Error(`Failed to fetch provider nodes: ${res.status}`);
      const data = await res.json();
      setProviderNodes(data.nodes || []);
    } catch (error) {
      console.error("Error fetching provider nodes:", error);
      setProviderNodes([]);
    }
  };

  useEffect(() => {
    if (isOpen) fetchProviderNodes();
  }, [isOpen]);

  const fetchCustomModels = async () => {
    try {
      const res = await fetch("/api/models/custom");
      if (!res.ok) throw new Error(`Failed to fetch custom models: ${res.status}`);
      const data = await res.json();
      setCustomModels(data.models || []);
    } catch (error) {
      console.error("Error fetching custom models:", error);
      setCustomModels([]);
    }
  };

  useEffect(() => {
    if (isOpen) fetchCustomModels();
  }, [isOpen]);

  const fetchDisabledModels = async () => {
    try {
      const res = await fetch("/api/models/disabled");
      if (!res.ok) throw new Error(`Failed to fetch disabled models: ${res.status}`);
      const data = await res.json();
      setDisabledModels(data.disabled || {});
    } catch (error) {
      console.error("Error fetching disabled models:", error);
      setDisabledModels({});
    }
  };

  useEffect(() => {
    if (isOpen) fetchDisabledModels();
  }, [isOpen]);

  // 拓扑可见性设置（2026-11-23 用户报）：选择器与供应商页/拓扑图口径统一，
  // 失败时保持默认（community 显示、无隐藏）—— 宁多显示不可静默吞渠道。
  const fetchSettings = async () => {
    try {
      const res = await fetch("/api/settings", { cache: "no-store" });
      if (!res.ok) throw new Error(`Failed to fetch settings: ${res.status}`);
      const s = await res.json();
      setTopologyVisibility(s?.topologyVisibility || {});
      setShowCommunityProviders(s?.showCommunityProviders !== false);
    } catch (error) {
      console.error("Error fetching settings for selector:", error);
    }
  };

  useEffect(() => {
    if (isOpen) fetchSettings();
  }, [isOpen]);

  const allProviders = useMemo(() => ({ ...OAUTH_PROVIDERS, ...FREE_PROVIDERS, ...FREE_TIER_PROVIDERS, ...APIKEY_PROVIDERS }), []);

  // Group models by provider with priority order
  const groupedModels = useMemo(() => {
    const groups = {};

    // Kinds where the provider IS the model (no per-model selection needed)
    const PROVIDER_AS_MODEL_KINDS = new Set(["webSearch", "webFetch"]);
    // Kinds that map directly to model.type field. "systemone" (decision
    // models) joins it for the combo `router` strategy picker (issue #73):
    // the decision model is a per-combo config, never a chat member, so the
    // picker must list exactly the kind:"systemone" rows.
    const TYPED_KINDS = new Set(["image", "tts", "stt", "embedding", "imageToText", "systemone"]);
    // For these kinds, providers without hardcoded models can still be picked (provider-as-model fallback)
    const ALLOW_PROVIDER_FALLBACK_KINDS = new Set(["tts", "image", "webFetch"]);

    // Filter a models[] array by kindFilter (keep only matching kind)
    const filterByKind = (models) => {
      // No kindFilter means the LLM selector. Keep custom models visible because
      // user-added models may have typed capabilities (for example imageToText)
      // while still being valid chat/combo targets.
      if (!kindFilter) return models.filter((m) => m.isPlaceholder || m.isCustom || !getModelKind(m) || getModelKind(m) === "llm");
      if (!TYPED_KINDS.has(kindFilter)) return models;
      return models.filter((m) => m.isPlaceholder || getModelKind(m) === kindFilter);
    };

    // Get all active provider IDs from connections (filtered by kindFilter if set)
    // 「仅已连接的提供商」= 有**启用中**的连接。isActive=false 的禁用连接
    // （issue #91 后续）不进可选池——组合里能加进来的必须真的可路由。
    const activeConnectionIds = filteredActiveProviders
      .filter((p) => p.isActive !== false)
      .map((p) => p.provider);

    // No-auth providers: topology visibility first (same semantics as the
    // providers page toggle / usage topology — hidden there, hidden here),
    // then the community toggle (公益站), then kindFilter.
    const noAuthIds = NO_AUTH_PROVIDER_IDS.filter((id) => {
      const info = AI_PROVIDERS[id];
      if (!isTopologyVisibleFor(info, id)) return false;
      if (!showCommunityProviders && info?.community === true) return false;
      if (kindFilter) return (info?.serviceKinds || ["llm"]).includes(kindFilter);
      return true;
    });

    // Connected providers + no-auth providers
    const connectedIds = new Set([
      ...activeConnectionIds,
      ...noAuthIds,
    ]);

    // Unconnected standard providers that match kindFilter. A topology-hidden
    // noAuth provider must not slip back in here: it leaves noAuthIds above,
    // and without this guard it would resurface as an "unconnected" group.
    const unconnectedIds = Object.keys(allProviders).filter((id) => {
      if (connectedIds.has(id)) return false;
      const p = allProviders[id];
      if (!p || p.hidden) return false;
      if (p.noAuth && !isTopologyVisibleFor(p, id)) return false;
      if (p.noAuth && !showCommunityProviders && p.community === true) return false;
      if (kindFilter) {
        const kinds = p.serviceKinds || ["llm"];
        return kinds.includes(kindFilter);
      }
      return true;
    });

    const sortOrder = (a, b) => {
      const indexA = PROVIDER_ORDER.indexOf(a);
      const indexB = PROVIDER_ORDER.indexOf(b);
      return (indexA === -1 ? 999 : indexA) - (indexB === -1 ? 999 : indexB);
    };

    const sortedProviderIds = [
      ...[...connectedIds].sort(sortOrder),
      ...[...unconnectedIds].sort(sortOrder),
    ];

    sortedProviderIds.forEach((providerId) => {
      const alias = getProviderAlias(providerId);
      const providerInfo = allProviders[providerId] || { name: providerId, color: "#666" };
      // Hidden providers without active connection must not surface in the picker
      if (providerInfo.hidden && !activeConnectionIds.includes(providerId)) return;
      const isCustomProvider = isOpenAICompatibleProvider(providerId) || isAnthropicCompatibleProvider(providerId);
      const isConnected = connectedIds.has(providerId);

      // For provider-as-model kinds (webSearch/webFetch): emit a single entry where value === providerId
      if (kindFilter && PROVIDER_AS_MODEL_KINDS.has(kindFilter)) {
        groups[providerId] = {
          name: providerInfo.name,
          alias,
          color: providerInfo.color,
          models: [{ id: providerId, name: providerInfo.name, value: providerId }],
          isConnected,
        };
        return;
      }

      if (providerInfo.passthroughModels) {
        const aliasModels = Object.entries(modelAliases)
          .filter(([, fullModel]) => fullModel.startsWith(`${alias}/`))
          .map(([aliasName, fullModel]) => ({
            id: fullModel.replace(`${alias}/`, ""),
            name: aliasName,
            value: fullModel,
          }));
        const customRegisteredModels = customModels
          .filter((m) => m.providerAlias === alias)
          .map((m) => ({
            id: m.id,
            name: m.name || m.id,
            value: `${alias}/${m.id}`,
            kind: getModelKind(m),
            isCustom: true,
          }));

        // For typed kinds, only include hardcoded typed models (aliases are typically LLM-only and lack type info)
        let combined = aliasModels;
        if (kindFilter && TYPED_KINDS.has(kindFilter)) {
          const registeredTyped = customRegisteredModels.filter((m) => getModelKind(m) === kindFilter);
          combined = [
            ...registeredTyped,
            ...getModelsByProviderId(providerId)
            .filter((m) => getModelKind(m) === kindFilter)
            .map((m) => ({ id: m.id, name: m.name, value: `${alias}/${m.id}`, kind: getModelKind(m) }))
            .filter((m) => !registeredTyped.some((registered) => registered.value === m.value)),
          ];
          // Fallback: provider-as-model when no hardcoded models match (tts/image/webFetch only)
          if (combined.length === 0 && ALLOW_PROVIDER_FALLBACK_KINDS.has(kindFilter)) {
            const supports = (providerInfo.serviceKinds || ["llm"]).includes(kindFilter);
            if (supports) combined = [{ id: providerId, name: providerInfo.name, value: alias }];
          }
        } else {
          // LLM/null kind: merge hardcoded models (e.g. mimo-free → mimo-auto) with user-added models
          const registeredLlms = customRegisteredModels.filter((m) => !getModelKind(m) || getModelKind(m) === "llm");
          const seen = new Set([...aliasModels, ...registeredLlms].map((m) => m.value));
          const hardcoded = getModelsByProviderId(providerId)
            .filter((m) => !getModelKind(m) || getModelKind(m) === "llm")
            .map((m) => ({ id: m.id, name: m.name, value: `${alias}/${m.id}`, kind: getModelKind(m) }))
            .filter((m) => !seen.has(m.value));
          for (const m of hardcoded) seen.add(m.value);
          combined = [...registeredLlms, ...aliasModels.filter((m) => !registeredLlms.some((registered) => registered.value === m.value)), ...hardcoded];
          // Live 目录补位（qwenwork 等，2026-11-23 用户报）：passthrough 供应商的
          // 组合选择器此前只出别名+自定义+静态表 —— 别名是用户手建的（qwenwork 只建
          // 过 4 个），远落后于详情页的 live 目录。live 行 id 以裸键为主
          // （qwen4-max）；带 provider 前缀的旧形态（qwenwork-cn/flash，2026-11-23
          // 之前的 route 行为）剥掉再拼，两种形态都归一到本供应商 alias 下的
          // value（<alias>/<modelKey>，与路由一致）；按 value 去重，别名/custom
          // 优先。拉取失败/为空时保持现状，不清空可选池。
          const providerLiveModels = (liveCatalogModels[providerId] || []).filter((m) => m?.id);
          if (providerLiveModels.length > 0) {
            const livePrefix = `${providerId}/`;
            const liveRows = providerLiveModels.map((m) => {
              const modelKey = m.id.startsWith(livePrefix) ? m.id.slice(livePrefix.length) : m.id;
              return {
                id: modelKey,
                name: m.name || modelKey,
                value: `${alias}/${modelKey}`,
                rateMultiplier: m.rateMultiplier,
                originalRateMultiplier: m.originalRateMultiplier,
                promotion: m.promotion,
                isLive: true,
              };
            });
            // 目录行与已有行同 id 时并进去（字段补缺不覆盖），别让去重把
            // 倍率徽章吃掉：phanthycode 的静态表与 live 目录 id 全等，
            // 之前的 concat+filter 会把所有 live 行丢掉 → 徽章永远不亮。
            const liveByValue = new Map(liveRows.map((m) => [m.value, m]));
            combined = combined.map((row) => {
              const live = liveByValue.get(row.value);
              if (!live) return row;
              const next = { ...row };
              for (const field of ["rateMultiplier", "originalRateMultiplier", "promotion"]) {
                if (next[field] === undefined && live[field] !== undefined) next[field] = live[field];
              }
              next.isLive = true;
              return next;
            });
            combined = combined.concat(liveRows.filter((m) => !seen.has(m.value)));
          }
        }

        if (combined.length > 0) {
          // Check for custom name from providerNodes (for compatible providers)
          const matchedNode = providerNodes.find(node => node.id === providerId);
          const displayName = matchedNode?.name || providerInfo.name;

          groups[providerId] = {
            name: displayName,
            alias: alias,
            color: providerInfo.color,
            models: combined,
            isConnected,
          };
        }
      } else if (isCustomProvider) {
        // Custom (openai/anthropic-compatible) providers are LLM-only — skip for typed media kinds
        if (kindFilter && TYPED_KINDS.has(kindFilter)) return;
        // Find connection object to get prefix synchronously without waiting for providerNodes fetch
        const connection = activeProviders.find(p => p.provider === providerId);
        const matchedNode = providerNodes.find(node => node.id === providerId);
        const displayName = matchedNode?.name || connection?.name || providerInfo.name;
        const nodePrefix = connection?.providerSpecificData?.prefix || matchedNode?.prefix || providerId;

        // 兼容节点的 live 目录（2026-11-12）：节点 /models 端点列出的真实模型，
        // 供 placeholder 兜底前优先使用 —— 新建节点没有 alias/custom 注册时不再
        // 只出「供应商X/model-id」孤行。live 返回的 name 已带展示名。
        const nodeLiveModels = (liveCatalogModels[providerId] || []).filter((m) => m?.id && !m.isPlaceholder);

        // Aliases are stored using the raw providerId as key (e.g. "openai-compatible-chat-<uuid>/glm-4.7"),
        // so we must filter by providerId, not by the display prefix.
        const nodeModels = Object.entries(modelAliases)
          .filter(([, fullModel]) => fullModel.startsWith(`${providerId}/`))
          .map(([aliasName, fullModel]) => ({
            id: fullModel.replace(`${providerId}/`, ""),
            name: aliasName,
            value: `${nodePrefix}/${fullModel.replace(`${providerId}/`, "")}`,
          }));

        // Merge custom models registered via /api/models/custom for this provider
        // providerAlias in DB uses the raw providerId, not the display prefix
        const registeredCustom = customModels
          .filter((m) => m.providerAlias === providerId)
          .map((m) => ({
            id: m.id,
            name: m.name || m.id,
            value: `${nodePrefix}/${m.id}`,
            isCustom: true,
          }));
        // 去重（2026-11-29 用户报「重复加重」）：alias/custom/live 三路共用一个
        // 贯穿全程的 seen。此前 seen 只装 alias 行的 value，custom 注册行的
        // value 从不入集合 —— 同一模型既在 /api/models/custom 注册过、又出现
        // 在节点 /models live 目录里时，会并排出两行（一行带 custom 小字、一行
        // 带能力图标），选择器还两行各自可点。custom 行是用户显式注册，优先
        // 保留；live 行并进已存在的行，把目录侧独有的展示字段（倍率/促销）
        // 合并过去，不为去重丢徽章。判重键 = 剥前缀后的模型 id 归一小写：
        // custom 注册的 id 可能与 live 目录 id 只差大小写，不能只比原始字符串。
        const normalizeKey = (value) => value.replace(`${nodePrefix}/`, "").toLowerCase();
        const dedupeSeen = new Set();
        const mergedModels = [];
        for (const m of nodeModels) {
          const key = normalizeKey(m.value);
          if (dedupeSeen.has(key)) continue;
          dedupeSeen.add(key);
          mergedModels.push(m);
        }
        for (const m of registeredCustom) {
          const key = normalizeKey(m.value);
          const existing = mergedModels.find((x) => normalizeKey(x.value) === key);
          if (existing) {
            // alias 行已占位：custom 注册是更明确的意图，标记跟过去
            existing.isCustom = true;
            continue;
          }
          dedupeSeen.add(key);
          mergedModels.push(m);
        }
        for (const m of nodeLiveModels) {
          const value = `${nodePrefix}/${m.id}`;
          const key = normalizeKey(value);
          const existing = mergedModels.find((x) => normalizeKey(x.value) === key);
          if (existing) {
            // custom/alias 行已在：并进它，目录侧字段补缺不覆盖
            for (const field of ["rateMultiplier", "originalRateMultiplier", "promotion"]) {
              if (existing[field] === undefined && m[field] !== undefined) existing[field] = m[field];
            }
            continue;
          }
          dedupeSeen.add(key);
          mergedModels.push({
            id: m.id,
            name: m.name || m.id,
            value,
            isLive: true,
          });
        }

        // Always show compatible providers that are connected, even with no aliases.
        // When no aliases exist, show a placeholder so users know it's available.
        const modelsToShow = mergedModels.length > 0 ? mergedModels : [{
          id: `__placeholder__${providerId}`,
          name: `${nodePrefix}/model-id`,
          value: `${nodePrefix}/model-id`,
          isPlaceholder: true,
        }];

        groups[providerId] = {
          name: displayName,
          alias: nodePrefix,
          color: providerInfo.color,
          models: modelsToShow,
          isCustom: true,
          hasModels: mergedModels.length > 0,
          isConnected,
        };
      } else {
        const providerLiveModels = liveCatalogModels[providerId] || [];
        const hardcodedModels = providerLiveModels.length > 0
          ? providerLiveModels
          : getModelsByProviderId(providerId);
        const hardcodedIds = new Set(hardcodedModels.map((m) => m.id));

        // Custom models: if no hardcoded models (e.g. openrouter), show all aliases for this provider
        // Otherwise only show aliases where aliasName === modelId ("Add Model" button pattern)
        const hasHardcoded = hardcodedModels.length > 0;
        const customAliasModels = Object.entries(modelAliases)
          .filter(([aliasName, fullModel]) =>
            fullModel.startsWith(`${alias}/`) &&
            (hasHardcoded ? aliasName === fullModel.replace(`${alias}/`, "") : true) &&
            !hardcodedIds.has(fullModel.replace(`${alias}/`, ""))
          )
          .map(([aliasName, fullModel]) => {
            const modelId = fullModel.replace(`${alias}/`, "");
            return { id: modelId, name: aliasName, value: fullModel, isCustom: true };
          });

        // Custom models registered via /api/models/custom (provider "Add Model" button)
        const customAliasIds = new Set(customAliasModels.map((m) => m.id));
        const customRegisteredModels = customModels
          .filter((m) => m.providerAlias === alias && !hardcodedIds.has(m.id) && !customAliasIds.has(m.id))
          .map((m) => ({ id: m.id, name: m.name || m.id, value: `${alias}/${m.id}`, isCustom: true }));

        const merged = [
          ...hardcodedModels.map((m) => ({ id: m.id, name: m.name, value: `${alias}/${m.id}`, kind: getModelKind(m) })),
          ...customAliasModels,
          ...customRegisteredModels,
        ];
        // Dedupe by value (alias may equal hardcoded id, causing React key collision)
        const seen = new Set();
        let allModels = filterByKind(merged.filter((m) => {
          if (seen.has(m.value)) return false;
          seen.add(m.value);
          return true;
        }));

        // Provider-as-model fallback: providers that support the kind but have no hardcoded models
        // can still be picked (value = providerAlias). Skips embedding (always needs model).
        if (allModels.length === 0 && kindFilter && ALLOW_PROVIDER_FALLBACK_KINDS.has(kindFilter)) {
          const supports = (providerInfo.serviceKinds || ["llm"]).includes(kindFilter);
          if (supports) {
            allModels = [{ id: providerId, name: providerInfo.name, value: alias }];
          }
        }

        if (allModels.length > 0) {
          groups[providerId] = {
            name: providerInfo.name,
            alias: alias,
            color: providerInfo.color,
            models: allModels,
            isConnected,
          };
        }
      }
    });

    // Filter out disabled models per provider (disabled keyed by storage alias OR providerId)
    Object.entries(groups).forEach(([providerId, group]) => {
      const aliasKey = getProviderAlias(providerId);
      const disabledIds = new Set([
        ...(disabledModels[aliasKey] || []),
        ...(disabledModels[providerId] || []),
      ]);
      if (disabledIds.size === 0) return;
      group.models = group.models.filter((m) => !disabledIds.has(m.id));
      if (group.models.length === 0) delete groups[providerId];
    });

    return groups;
  }, [filteredActiveProviders, modelAliases, allProviders, providerNodes, customModels, disabledModels, kindFilter, activeProviders, liveCatalogModels, topologyVisibility, showCommunityProviders]);

  // Filter combos by search query (and hide combos when kindFilter is set — combos are LLM-only by design)
  const filteredCombos = useMemo(() => {
    if (kindFilter || capFilter) return [];
    if (!searchQuery.trim()) return combos;
    const query = searchQuery.toLowerCase();
    return combos.filter(c => c.name.toLowerCase().includes(query));
  }, [combos, searchQuery, kindFilter]);

  // Sort models alphabetically, with added models floated to top
  const sortModels = (models) => {
    const added = models.filter(m => addedModelValues.includes(m.value)).sort((a, b) => a.name.localeCompare(b.name));
    const rest = models.filter(m => !addedModelValues.includes(m.value)).sort((a, b) => a.name.localeCompare(b.name));
    return [...added, ...rest];
  };

  // Filter models by search query and connection status
  const filteredGroups = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();

    const filtered = {};
    Object.entries(groupedModels).forEach(([providerId, group]) => {
      if (onlyConnected && !group.isConnected) return;
      let models = group.models;
      // Filter by input-modality capability (vision/pdf/audioInput/videoInput).
      if (capFilter) {
        models = models.filter((m) => getCaps(m.value)?.[capFilter] === true);
        if (models.length === 0) return;
      }
      if (query) {
        const providerNameMatches = group.name.toLowerCase().includes(query);
        models = models.filter(
          (m) =>
            m.name.toLowerCase().includes(query) ||
            m.id.toLowerCase().includes(query)
        );
        if (models.length === 0 && !providerNameMatches) return;
      }
      filtered[providerId] = {
        ...group,
        models: sortModels(models),
      };
    });

    return filtered;
  }, [groupedModels, searchQuery, addedModelValues, onlyConnected, capFilter]);

  const handleToggleOnlyConnected = (val) => {
    setOnlyConnected(val);
    try {
      if (typeof window !== "undefined") {
        window.localStorage.setItem("modelSelectOnlyConnected", val ? "1" : "0");
      }
    } catch {}
  };

  const handleSelect = (model) => {
    const value = model?.value || model?.name || model;
    const isAdded = addedModelValues.includes(value);

    if (isAdded && onDeselect) {
      onDeselect(model);
    } else {
      onSelect(model);
    }

    if (closeOnSelect) {
      onClose();
      setSearchQuery("");
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={() => {
        onClose();
        setSearchQuery("");
      }}
      title={title ?? translate("Select Model")}
      size="md"
      className="p-4!"
      footer={
        <div className="flex items-center justify-between w-full">
          <div className="text-xs text-text-muted">
            {addedModelValues.length > 0 ? (
              <span className="flex items-center gap-1.5">
                <span className="inline-block w-2 h-2 rounded-full bg-primary" />
                <span>
                  {translate("Selected only")}: <strong className="text-text-main font-semibold">{addedModelValues.length}</strong>
                </span>
              </span>
            ) : (
              <span>{translate("No models selected")}</span>
            )}
          </div>
          <Button
            size="sm"
            onClick={() => {
              onClose();
              setSearchQuery("");
            }}
          >
            {!closeOnSelect || addedModelValues.length > 0 ? translate("Done") : translate("Close")}
          </Button>
        </div>
      }
    >
      {/* Info bar */}
      <div className="flex items-center gap-2 mb-3 px-2.5 py-2 bg-primary/8 border border-primary/20 rounded-lg text-xs text-text-muted">
        <span className="material-symbols-outlined text-primary shrink-0" style={{ fontSize: "14px" }}>info</span>
        <span>{translate("Click to add, click again to remove. Changes are saved automatically.")}</span>
      </div>

      {/* Search and filter controls - compact */}
      <div className="mb-3 flex items-center gap-2.5">
        <div className="relative flex-1 min-w-0">
          <span className="material-symbols-outlined absolute left-2.5 top-1/2 -translate-y-1/2 text-text-muted text-[16px]">
            search
          </span>
          <input
            type="text"
            placeholder={translate("Search...")}
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="w-full pl-8 pr-3 py-1.5 bg-surface border border-border rounded text-xs focus:outline-none focus:ring-1 focus:ring-primary/50"
          />
        </div>
        <label className="flex items-center gap-1.5 shrink-0 text-xs text-text-muted cursor-pointer select-none hover:text-text-main transition-colors">
          <input
            type="checkbox"
            checked={onlyConnected}
            onChange={(e) => handleToggleOnlyConnected(e.target.checked)}
            className="w-3.5 h-3.5 rounded border-border text-primary focus:ring-primary/50 cursor-pointer accent-primary"
          />
          <span>{translate("Connected providers only")}</span>
        </label>
      </div>

      {/* Models grouped by provider - compact */}
      <div className="max-h-[400px] overflow-y-auto space-y-3">
        {/* Combos section - always first */}
        {filteredCombos.length > 0 && (
          <div>
            <div className="flex items-center gap-1.5 mb-1.5 sticky top-0 bg-surface py-0.5">
              <span className="material-symbols-outlined text-primary text-[14px]">layers</span>
              <span className="text-xs font-medium text-primary">{translate("Combos")}</span>
              <span className="text-[10px] text-text-muted">({filteredCombos.length})</span>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {filteredCombos.map((combo) => {
                const isSelected = selectedModel === combo.name;
                return (
                  <button
                    key={combo.id}
                    onClick={() => handleSelect({ id: combo.name, name: combo.name, value: combo.name })}
                    className={`
                      px-2 py-1 rounded-xl text-xs font-medium transition-all border hover:cursor-pointer flex items-center gap-1
                      ${isSelected
                        ? "bg-primary text-white border-primary"
                        : addedModelValues.includes(combo.name)
                          ? "bg-primary border-primary text-white hover:bg-primary-hover"
                          : "bg-surface border-border text-text-main hover:border-primary/50 hover:bg-primary/5"
                      }
                    `}
                  >
                    {addedModelValues.includes(combo.name) && (
                      <span className="material-symbols-outlined leading-none" style={{ fontSize: "10px" }}>check</span>
                    )}
                    {combo.name}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Provider models */}
        {Object.entries(filteredGroups).map(([providerId, group]) => (
          <div key={providerId}>
            {/* Provider header */}
            <div className="flex items-center gap-1.5 mb-1.5 sticky top-0 z-10 bg-surface py-0.5">
              <ProviderIcon
                src={`/providers/${providerId}.png`}
                alt={group.name}
                size={14}
                fallbackText={(group.name || providerId).slice(0, 2).toUpperCase()}
                fallbackColor={group.color}
              />
              <span className="text-xs font-medium text-primary">
                {group.name}
              </span>
              <span className="text-[10px] text-text-muted">
                ({group.models.length})
              </span>
              {!group.isConnected && (
                <span className="text-[10px] text-text-muted bg-surface-2 px-1.5 py-0.5 rounded font-normal ml-auto">
                  {translate("Not connected")}
                </span>
              )}
            </div>

            <div className="flex flex-wrap gap-1.5">
              {group.models.map((model) => {
                const isSelected = selectedModel === model.value;
                const isPlaceholder = model.isPlaceholder;
                const promoNote = promoBadgeNote(model.promotion);
                // live 目录行的倍率徽章（详情页 ModelRow 同口径）。
                // 「免费」只认 rateMultiplier === 0：目录侧已经做过
                // 判定（price_factor 0 且无激活促销 → 不发倍率），所以
                // 0 就是真免费。**不能**再或上 `|| model.promotion` —
                // 促销不等于免费：CN live 目录实测（2026-11-27，四个
                // 真号一致）glm-5.4「首发上线」1.2x、ling-3.1-flash
                // 「限时1折」0.1x 都带激活 promotion 却是打折，或上去
                // 就成了对用户谎报免费。促销文案只进 title 解释价格
                // 从哪来（ModelRow 的 promotionBadgeNote 同款）。
                // custom 行并入 live 目录字段后同样可能带倍率（去重时
                // 合并补缺），两个渲染分支共用这一个徽章。
                const rateBadge = model.isLive && typeof model.rateMultiplier === "number" ? (
                  <span
                    className={`shrink-0 rounded px-1 text-[9px] font-normal leading-none ${
                      model.rateMultiplier === 0
                        ? "bg-green-500/10 text-green-600 dark:text-green-400"
                        : "bg-surface-2 text-text-muted font-mono"
                    }`}
                    title={`${translate("Credit multiplier")}: ${model.rateMultiplier}x${model.originalRateMultiplier ? ` — ${translate("standard rate")} ${model.originalRateMultiplier}x` : ""}${promoNote ? ` (${promoNote})` : ""}`}
                  >
                    {model.rateMultiplier === 0 ? "free" : `${model.rateMultiplier.toFixed(2)}x`}
                  </span>
                ) : null;
                return (
                  <button
                    key={model.value}
                    onClick={() => handleSelect(model)}
                    title={isPlaceholder ? "Select to pre-fill, then edit model ID in the input" : undefined}
                    className={`
                      px-2 py-1 rounded-xl text-xs font-medium transition-all border hover:cursor-pointer
                      ${isPlaceholder
                        ? "border-dashed border-border text-text-muted hover:border-primary/50 hover:text-primary bg-surface italic"
                        : isSelected
                          ? "bg-primary text-white border-primary"
                          : addedModelValues.includes(model.value)
                            ? "bg-primary border-primary text-white hover:bg-primary-hover"
                            : "bg-surface border-border text-text-main hover:border-primary/50 hover:bg-primary/5"
                      }
                    `}
                  >
                    <span className="flex items-center gap-1">
                      {addedModelValues.includes(model.value) && !isPlaceholder && (
                        <span className="material-symbols-outlined leading-none" style={{ fontSize: "10px" }}>check</span>
                      )}
                      {isPlaceholder ? (
                        <>
                          <span className="material-symbols-outlined text-[11px]">edit</span>
                          {model.name}
                        </>
                      ) : model.isCustom ? (
                        <>
                          {model.name}
                          <span className="text-[9px] opacity-60 font-normal">custom</span>
                          {rateBadge}
                          <CapacityBadges caps={getCaps(model.value)} />
                        </>
                      ) : (
                        <>
                          {model.name}
                          {/* live 目录行的倍率徽章（详情页 ModelRow 同口径）。
                              「免费」只认 rateMultiplier === 0：目录侧已经做过
                              判定（price_factor 0 且无激活促销 → 不发倍率），所以
                              0 就是真免费。**不能**再或上 `|| model.promotion` —
                              促销不等于免费：CN live 目录实测（2026-11-27，四个
                              真号一致）glm-5.4「首发上线」1.2x、ling-3.1-flash
                              「限时1折」0.1x 都带激活 promotion 却是打折，或上去
                              就成了对用户谎报免费。促销文案只进 title 解释价格
                              从哪来（ModelRow 的 promotionBadgeNote 同款）。 */}
                          {rateBadge}
                          <CapacityBadges caps={getCaps(model.value)} />
                        </>
                      )}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        ))}

        {Object.keys(filteredGroups).length === 0 && filteredCombos.length === 0 && (
          <div className="text-center py-4 text-text-muted">
            <span className="material-symbols-outlined text-2xl mb-1 block">
              search_off
            </span>
            <p className="text-xs">{translate("No models found")}</p>
          </div>
        )}
      </div>
    </Modal>
  );
}

ModelSelectModal.propTypes = {
  isOpen: PropTypes.bool.isRequired,
  onClose: PropTypes.func.isRequired,
  onSelect: PropTypes.func.isRequired,
  onDeselect: PropTypes.func,
  selectedModel: PropTypes.string,
  activeProviders: PropTypes.arrayOf(
    PropTypes.shape({
      provider: PropTypes.string.isRequired,
    })
  ),
  title: PropTypes.string,
  modelAliases: PropTypes.object,
  kindFilter: PropTypes.string,
  addedModelValues: PropTypes.arrayOf(PropTypes.string),
  closeOnSelect: PropTypes.bool,
};
