"use client";

import { create } from "zustand";
import { persist } from "zustand/middleware";

// 胶囊风格开关。默认开启（新版悬浮胶囊视觉语言）；用户在「实验性」页关掉时
// 回到经典风格。
//
// 为什么存在一个开关：这套视觉语言是按参考图重做的，属于「审美偏好」而非
// 功能需求——有人会觉得更清爽，也有人更想要原来紧凑朴素的排版。与其让用户
// 在「喜欢 / 不喜欢」之间二选一，不如留一个随时能退回去的开关。
//
// 存储形态与主题一致（zustand persist → localStorage），因为它是**每浏览器**
// 的显示偏好而不是实例级设置：同一个 10router 实例可以被多台设备访问，
// 把「我喜欢哪种排版」存到服务端会让一台设备的选择影响所有人。
export const CAPSULE_UI_STORAGE_KEY = "capsuleUi";

/**
 * 把「关闭胶囊风格」同步到 <html> 的 class 上。
 *
 * 用根元素 class 而不是逐组件读 store：切换时无需让 122 个 <Card> 各自
 * 重新渲染，浏览器直接换掉整套样式——一次 class 变化，整个仪表盘立刻回到
 * 经典风格，零卡顿。
 */
function applyCapsuleOff(off) {
  if (typeof document === "undefined") return;
  document.documentElement.classList.toggle("capsule-off", off);
}

const useCapsuleStore = create(
  persist(
    (set, get) => ({
      // 默认开启胶囊风格。
      capsule: true,

      setCapsule: (capsule) => {
        set({ capsule });
        applyCapsuleOff(!capsule);
      },

      // 首帧同步：persist 会在 store 创建时从 localStorage 复原，这里再把
      // class 打上，保证刷新后不会先闪一下新样式再跳回旧样式。
      initCapsule: () => {
        applyCapsuleOff(!get().capsule);
      },
    }),
    {
      name: CAPSULE_UI_STORAGE_KEY,
      onRehydrateStorage: () => (state) => {
        if (state) applyCapsuleOff(!state.capsule);
      },
    },
  ),
);

export default useCapsuleStore;
