// 每一格的動作：存成資料，發布時才轉成 LINE 的 action。
//   { kind: 'preset', preset: '功能代號' }   專案提供的功能清單（例如會員卡、預約頁）
//   { kind: 'uri', uri: 'https://…' }        開網址（也可以是 LINE 的 LIFF 網址）
//   { kind: 'message', text: '…' }           讓客人「送出」一段文字（機器人收到後照關鍵字回覆）
//   { kind: 'tel', number: '0912…' }         撥電話
// config.presets：[{ key, label, uri }]，由各專案自己定義。

export const ACTION_KINDS = ['preset', 'uri', 'message', 'tel'];

export class ActionError extends Error {}

const clean = (s) => (typeof s === 'string' ? s.trim() : '');

/** 整理後台送來的動作，只留下需要的欄位 */
export function normalizeArea(area) {
  const a = area && typeof area === 'object' ? area : {};
  const kind = ACTION_KINDS.includes(a.kind) ? a.kind : 'uri';
  const out = { kind, label: clean(a.label).slice(0, 20) };
  if (kind === 'preset') out.preset = clean(a.preset);
  if (kind === 'uri') out.uri = clean(a.uri);
  if (kind === 'message') out.text = clean(a.text);
  if (kind === 'tel') out.number = clean(a.number);
  return out;
}

/** 轉成 LINE 的 action；內容不完整就丟出看得懂的錯誤（index 從 0 起算） */
export function toLineAction(area, config, index) {
  const where = `第 ${index + 1} 格`;
  const label = area.label || undefined;
  if (area.kind === 'preset') {
    const preset = config.presets.find((p) => p.key === area.preset);
    if (!preset) throw new ActionError(`${where}：還沒選擇功能`);
    return { type: 'uri', label: label ?? preset.label.slice(0, 20), uri: preset.uri };
  }
  if (area.kind === 'uri') {
    if (!area.uri) throw new ActionError(`${where}：網址還沒填`);
    if (!/^https:\/\/\S+$/i.test(area.uri) && !/^(line|liff|mailto):\S+$/i.test(area.uri)) throw new ActionError(`${where}：網址必須是 https:// 開頭`);
    return { type: 'uri', label, uri: area.uri };
  }
  if (area.kind === 'message') {
    if (!area.text) throw new ActionError(`${where}：要送出的文字還沒填`);
    if (area.text.length > 300) throw new ActionError(`${where}：文字最多 300 字`);
    return { type: 'message', label, text: area.text };
  }
  if (area.kind === 'tel') {
    const digits = area.number.replace(/[\s()-]/g, '');
    if (!digits) throw new ActionError(`${where}：電話還沒填`);
    if (!/^\+?\d{5,15}$/.test(digits)) throw new ActionError(`${where}：電話格式不對`);
    return { type: 'uri', label, uri: `tel:${digits}` };
  }
  throw new ActionError(`${where}：動作不明`);
}
