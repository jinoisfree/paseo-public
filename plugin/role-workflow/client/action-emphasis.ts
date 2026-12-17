import { useEffect, useState } from "react";
import { AccessibilityInfo, type ViewStyle } from "react-native";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import { BLINK_MS } from "../shared/executor-picker";

/** One clock per active question. Keep the border steady until motion is allowed. */
export function useActionEmphasis(theme: PluginHostProps["theme"] | undefined, activeKey: string | null) {
  const active = !!theme && !!activeKey;
  const [reduceMotion, setReduceMotion] = useState(true);
  const [blink, setBlink] = useState({ target: activeKey, on: true });
  useEffect(() => {
    if (!active) return;
    let live = true, changed = false;
    let subscription: { remove: () => void } | undefined;
    try {
      subscription = AccessibilityInfo.addEventListener("reduceMotionChanged", value => {
        changed = true;
        if (live) setReduceMotion(value);
      });
      void AccessibilityInfo.isReduceMotionEnabled().then(value => {
        if (live && !changed) setReduceMotion(value);
      }).catch(() => { if (live && !changed) setReduceMotion(true); });
    } catch { setReduceMotion(true); }
    return () => { live = false; subscription?.remove(); };
  }, [active]);
  useEffect(() => {
    if (!active) {
      setReduceMotion(true);
      return;
    }
    if (reduceMotion) return;
    setBlink({ target: activeKey, on: true });
    const timer = setInterval(() => setBlink(previous => ({ target: activeKey, on: !previous.on })), BLINK_MS);
    return () => clearInterval(timer);
  }, [active, activeKey, reduceMotion]);

  return (recommended = false): ViewStyle => {
    if (!theme || !active) return {};
    const c = theme.colors;
    const highlight = recommended ? c.statusSuccess ?? "#16a34a" : c.statusWarning ?? "#e0a020";
    return { borderWidth: 2, borderColor: reduceMotion || blink.target !== activeKey || blink.on ? highlight : c.border };
  };
}
