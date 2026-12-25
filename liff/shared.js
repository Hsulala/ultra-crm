// LIFF 頁面共用的認證邏輯：正式環境走真的 LINE LIFF ID Token；
// 本機開發（沒有設定 LIFF_ID 時）改用後端的 dev_mode X-Dev-Line-User-Id 繞過。
// DEV_LINE_USER_ID 由每支頁面自己指定要用哪個測試身分登入。

// 所有頁面共用一個 LIFF（Endpoint：https://ultra.kulalab.app/liff/），選單用 https://liff.line.me/<ID>/<頁面>/ 開啟
// 本機（localhost）不走 LIFF，改用 X-Dev-Line-User-Id
const LIFF_ID = /^(localhost|127\.0\.0\.1)$/.test(location.hostname) ? "" : "2007905512-Vv8dar8X";

let liffReady = null;
function initLiff() {
  if (!liffReady) liffReady = liff.init({ liffId: LIFF_ID });
  return liffReady;
}

async function getAuthHeaders(devLineUserId) {
  if (LIFF_ID) {
    await initLiff();
    if (!liff.isLoggedIn()) {
      liff.login();
      return null;
    }
    const idToken = liff.getIDToken();
    return { Authorization: "Bearer " + idToken };
  }
  return { "X-Dev-Line-User-Id": devLineUserId };
}

async function apiFetch(path, devLineUserId, options = {}) {
  const authHeaders = await getAuthHeaders(devLineUserId);
  if (!authHeaders) return null; // 正式環境走到這裡代表正在 liff.login() 跳轉中

  const response = await fetch(path, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...authHeaders,
      ...(options.headers || {}),
    },
  });

  if (!response.ok) {
    const { detail } = await response.json().catch(() => ({}));
    const error = new Error((typeof detail === "string" ? detail : detail && detail.message) || `請求失敗（${response.status}）`);
    if (detail && detail.confirm) error.confirm = detail.confirm;
    throw error;
  }
  return response.json();
}

// 送出後伺服器可能要再確認一次（例如約超過剩餘堂數）：問過使用者，再帶著同名參數重送。使用者按取消回 null
async function apiPostAsk(path, devLineUserId, payload) {
  for (;;) {
    try {
      return await apiFetch(path, devLineUserId, { method: "POST", body: JSON.stringify(payload) });
    } catch (error) {
      if (!error.confirm || payload[error.confirm]) throw error;
      if (!confirm(error.message)) return null;
      payload[error.confirm] = true;
    }
  }
}
