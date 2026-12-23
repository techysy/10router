"use client";

import { useEffect } from "react";
import useThemeStore from "@/store/themeStore";
import useCapsuleStore from "@/store/capsuleStore";

export function ThemeProvider({ children }) {
  const { initTheme } = useThemeStore();
  const initCapsule = useCapsuleStore((s) => s.initCapsule);

  useEffect(() => {
    initTheme();
    // Follow the OS while the preference is "system" — this is the layer that
    // makes pages WITHOUT a useTheme() consumer (login, error pages) switch
    // live when Windows personalization / macOS appearance / the fnOS browser
    // changes day/night. Components that call useTheme() subscribe separately.
    const mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
    const handleChange = () => {
      if (useThemeStore.getState().theme === "system") initTheme();
    };
    mediaQuery.addEventListener("change", handleChange);
    return () => mediaQuery.removeEventListener("change", handleChange);
  }, [initTheme]);

  // The capsule-style layout is a per-browser display preference (see
  // src/store/capsuleStore.js). The pre-paint script in layout.js already set
  // the class before first paint; this keeps the store and the DOM in sync when
  // the user flips the switch on the Experimental page.
  useEffect(() => {
    initCapsule();
  }, [initCapsule]);

  return <>{children}</>;
}
