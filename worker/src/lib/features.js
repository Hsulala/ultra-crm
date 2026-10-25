// 各店家可以選擇要不要開的功能模組：在 wrangler.jsonc 的 vars.FEATURES 用逗號列出要開的，例如 "richmenu"。
// 沒列到的功能：後台不顯示入口、網址直接開也是 404，原本的行為完全不變。
export const featureOn = (env, name) => String(env?.FEATURES ?? '').split(',').map((s) => s.trim()).includes(name);

export const featuresOf = (env) => Object.fromEntries(String(env?.FEATURES ?? '').split(',').map((s) => s.trim()).filter(Boolean).map((s) => [s, true]));
