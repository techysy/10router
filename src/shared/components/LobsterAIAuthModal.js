"use client";

import { useEffect, useState } from "react";
import PropTypes from "prop-types";
import { Modal, Button, Input, OAuthModal } from "@/shared/components";
import { translate } from "@/i18n/runtime";

// LobsterAI（有道龙虾）邀请码只在登录时生效：门户登录页读取 hash 查询里的
// ?invitationCode=，预填「输入好友的邀请码（选填）」，随登录一起提交到
// /api/auth/callback；只有新注册账号会绑定，没有登录后的补绑接口。
// 所以连接前先收集（可选的）邀请码，经 oauthMeta 传给 /authorize 拼进登录 URL。
const INVITE_CODE_RE = /^[A-Za-z0-9]{6}$/;
const STORAGE_KEY = "10r.lobsterai.inviteCode";
const MAX_SUGGESTION_LOOKUPS = 6;

function readStoredCode() {
  try {
    const value = typeof window !== "undefined" ? window.localStorage.getItem(STORAGE_KEY) : "";
    return value && INVITE_CODE_RE.test(value) ? value : "";
  } catch {
    return "";
  }
}

function storeCode(code) {
  try {
    if (typeof window === "undefined") return;
    if (code) window.localStorage.setItem(STORAGE_KEY, code);
    else window.localStorage.removeItem(STORAGE_KEY);
  } catch { /* storage may be unavailable */ }
}

export default function LobsterAIAuthModal({ isOpen, providerInfo, connections = [], onSuccess, onClose }) {
  // Mounted only while open (page renders it conditionally), so state starts fresh.
  const [inviteCode, setInviteCode] = useState(readStoredCode);
  const [error, setError] = useState(null);
  const [oauthMeta, setOauthMeta] = useState(null);
  const [suggestions, setSuggestions] = useState([]); // [{ code, label }]

  // Offer the invite codes of accounts already connected here (read-only GET —
  // never creates a code), so a new account can be invited by an existing one.
  useEffect(() => {
    let cancelled = false;
    const own = (connections || [])
      .filter((c) => c?.provider === "lobsterai" && !c.external && c.id)
      .slice(0, MAX_SUGGESTION_LOOKUPS);
    if (own.length === 0) return undefined;
    Promise.all(own.map(async (connection) => {
      try {
        const res = await fetch(`/api/usage/${connection.id}/lobsterai-invite`);
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.success === false || !INVITE_CODE_RE.test(data.code || "")) return null;
        return { code: data.code, label: connection.displayName || connection.name || connection.email || data.code };
      } catch {
        return null;
      }
    })).then((rows) => {
      if (cancelled) return;
      const seen = new Set();
      setSuggestions(rows.filter((row) => row && !seen.has(row.code) && seen.add(row.code)));
    });
    return () => { cancelled = true; };
    // Look up once per opening; later connection refreshes don't re-query.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleClose = () => {
    setOauthMeta(null);
    setError(null);
    onClose();
  };

  const handleStart = () => {
    const code = inviteCode.trim();
    if (code && !INVITE_CODE_RE.test(code)) {
      setError(translate("Invite code must be 6 letters or digits (case-sensitive)"));
      return;
    }
    setError(null);
    storeCode(code);
    setOauthMeta(code ? { invitationCode: code } : {});
  };

  if (!isOpen) return null;

  if (oauthMeta) {
    return (
      <OAuthModal
        isOpen
        provider="lobsterai"
        providerInfo={providerInfo}
        oauthMeta={oauthMeta}
        onSuccess={() => { onSuccess?.(); handleClose(); }}
        onClose={handleClose}
      />
    );
  }

  return (
    <Modal isOpen={isOpen} title={translate("Connect LobsterAI")} onClose={handleClose} size="md">
      <div className="flex flex-col gap-4">
        <p className="text-sm text-text-muted">
          {translate("Fill in a friend’s invitation code (optional). New accounts receive invite credits after sign-in. The code is pre-filled into the LobsterAI sign-in page; it is ignored for existing accounts and cannot be added later.")}
        </p>
        <Input
          label={translate("Invite code (optional)")}
          value={inviteCode}
          onChange={(e) => { setInviteCode(e.target.value.replace(/\s+/g, "").slice(0, 6)); setError(null); }}
          placeholder={translate("Enter your friend’s invite code (6 characters, case-sensitive)")}
          maxLength={6}
        />
        {suggestions.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="text-text-muted">{translate("Invite codes from connected accounts:")}</span>
            {suggestions.map((s) => (
              <button
                key={s.code}
                type="button"
                onClick={() => { setInviteCode(s.code); setError(null); }}
                className={`px-2 py-1 rounded border font-mono transition-colors ${inviteCode === s.code ? "border-primary text-primary bg-primary/5" : "border-border hover:border-primary"}`}
                title={s.label}
              >
                {s.code}
              </button>
            ))}
          </div>
        )}
        {error && <p className="text-sm text-red-500">{error}</p>}
        <div className="flex gap-2">
          <Button onClick={handleStart} fullWidth>
            {inviteCode.trim() ? translate("Sign in with invite code") : translate("Direct sign-in")}
          </Button>
          <Button onClick={handleClose} variant="ghost" fullWidth>
            {translate("Cancel")}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

LobsterAIAuthModal.propTypes = {
  isOpen: PropTypes.bool.isRequired,
  providerInfo: PropTypes.shape({ name: PropTypes.string }),
  connections: PropTypes.array,
  onSuccess: PropTypes.func,
  onClose: PropTypes.func.isRequired,
};
