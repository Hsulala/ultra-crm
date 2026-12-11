// 後台「進館掃碼」頁：手機相機（jsQR）、條碼槍（鍵盤輸入）、手動點名、到訪紀錄。
const WEEK = ["日", "一", "二", "三", "四", "五", "六"];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
const fmtDate = (ymd) => { if (!ymd) return ""; const d = new Date(ymd + "T00:00:00Z"); return `${d.getUTCMonth() + 1}/${d.getUTCDate()}（${WEEK[d.getUTCDay()]}）`; };

function showMsg(text, type) {
    const el = document.getElementById("scan-msg");
    el.textContent = text; el.className = "msg " + type; el.style.display = "block";
}

// 提示音與震動：櫃台不用一直盯著螢幕
let audio;
function beep(ok) {
    try {
        audio = audio || new (window.AudioContext || window.webkitAudioContext)();
        const osc = audio.createOscillator(), gain = audio.createGain();
        osc.frequency.value = ok ? 880 : 220; gain.gain.value = 0.15;
        osc.connect(gain); gain.connect(audio.destination);
        osc.start(); osc.stop(audio.currentTime + (ok ? 0.12 : 0.35));
    } catch (e) { /* 沒有音效也沒關係 */ }
    try { if (navigator.vibrate) navigator.vibrate(ok ? 60 : [120, 60, 120]); } catch (e) { /* 同上 */ }
}

function renderResult(r) {
    const m = r.member, ms = r.membership, t = r.ticket; // t：場租學生的票券（一般會員是 null）
    const cls = !ms.active ? "bad" : r.duplicate ? "dup" : "ok";
    const status = !ms.active ? (t ? "沒有可用的票券" : ms.until ? "會籍已到期" : "尚無會籍") : r.duplicate ? "剛剛已經記錄過了" : "進館成功";
    const ticketLine = !t ? "" : `<div class="line">場租票券　${t.charged ? "<b>已扣 1 張</b>，" : t.used_today ? "今天已扣過票，" : ""}剩餘 <b>${t.remaining}</b> 張</div>`;
    const left = ms.active && !r.leave && ms.days_left !== null && ms.days_left <= 14 ? `<div class="line">【提醒】會籍還有 <b>${ms.days_left}</b> 天到期，提醒會員續約</div>` : "";
    // 請假中卻來了：提醒櫃台，可以一鍵幫他今天銷假（會籍到期日會依實際請假天數重算）
    const leave = !r.leave ? "" : `<div class="line leave-line">【提醒】這位會員請假中（${fmtDate(r.leave.start_date)}～${fmtDate(r.leave.end_date)}）
        <button type="button" class="btn-sm" onclick="endLeaveToday(${Number(m.id)}, ${Number(r.leave.id)}, this)">今天銷假</button></div>`;
    document.getElementById("scan-result").innerHTML = `
    <div class="res ${cls}">
        <div class="who">${esc(m.name)}<small>${esc(m.member_no)}${m.card_no ? "　卡號 " + esc(m.card_no) : ""}</small></div>
        <span class="status">${status}</span>
        ${ticketLine}
        ${ms.until ? `<div class="line">會籍到期日　<b>${esc(ms.until)}</b></div>` : ""}
        ${left}
        ${leave}
        <div class="line">上次來訪　<b>${r.last_visit ? fmtDate(r.last_visit) : "沒有先前紀錄"}</b></div>
        <div class="line">本月第 <b>${r.month_visits}</b> 天來　累計 ${r.total_visits} 天</div>
    </div>`;
    beep(ms.active && !r.duplicate);
}

async function endLeaveToday(memberId, leaveId, btn) {
    if (!confirm("確定幫這位會員今天銷假？會籍到期日會依實際請假天數重新計算。")) return;
    btn.disabled = true;
    try {
        const r = await post(`/admin/members/${memberId}/leaves/${leaveId}/end`, {});
        btn.closest(".leave-line").innerHTML = `已銷假，會籍到期日改為 <b>${esc(r.membership_active_until)}</b>`;
    } catch (e) {
        btn.disabled = false;
        alert(e.message);
    }
}

function renderError(text) {
    document.getElementById("scan-result").innerHTML = `<div class="res bad"><div class="who">無法進館</div><div class="line">${esc(text)}</div></div>`;
    beep(false);
}

async function post(url, body) {
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(typeof data.detail === "string" ? data.detail : "請求失敗（" + res.status + "）");
    return data;
}

let busy = false, lastText = "", lastAt = 0;
async function handleToken(text) {
    const now = Date.now();
    if (busy || (text === lastText && now - lastAt < 4000)) return;
    busy = true; lastText = text; lastAt = now;
    try { renderResult(await post("/admin/checkin/scan", { token: text })); }
    catch (err) { renderError(err.message); }
    finally { setTimeout(() => { busy = false; }, 1500); }
}

// 條碼槍：像鍵盤一樣輸入，最後送出 Enter
const gun = document.getElementById("gun");
gun.addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    const v = gun.value.trim(); gun.value = "";
    if (v) handleToken(v);
});
if (matchMedia("(pointer: fine)").matches) gun.focus();

// 手機相機
let stream = null, scanning = false, frame = 0;
const video = document.getElementById("cam-video"), canvas = document.getElementById("cam-canvas"), box = document.getElementById("cam-box");
async function toggleCamera() {
    if (scanning) return stopCamera();
    try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" } }, audio: false });
    } catch (err) {
        return showMsg("無法開啟相機：請確認瀏覽器已允許使用相機（網址列的鎖頭圖示可以設定）", "error");
    }
    video.srcObject = stream; await video.play();
    box.classList.add("live"); scanning = true;
    document.getElementById("cam-btn").textContent = "關閉相機";
    requestAnimationFrame(loop);
}
function stopCamera() {
    scanning = false;
    if (stream) stream.getTracks().forEach((t) => t.stop());
    stream = null; video.srcObject = null; box.classList.remove("live");
    document.getElementById("cam-btn").textContent = "開啟相機";
}
function loop() {
    if (!scanning) return;
    frame += 1;
    if (frame % 3 === 0 && !busy && video.readyState === video.HAVE_ENOUGH_DATA && video.videoWidth) {
        // 縮小再解碼：手機才不會燙、也夠快
        const scale = Math.min(1, 640 / video.videoWidth);
        const w = Math.round(video.videoWidth * scale), h = Math.round(video.videoHeight * scale);
        canvas.width = w; canvas.height = h;
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        ctx.drawImage(video, 0, 0, w, h);
        const img = ctx.getImageData(0, 0, w, h);
        const code = jsQR(img.data, w, h, { inversionAttempts: "dontInvert" });
        if (code && code.data) handleToken(code.data);
    }
    requestAnimationFrame(loop);
}

// 手動點名
let timer = null;
document.getElementById("q").addEventListener("input", (e) => {
    clearTimeout(timer);
    const q = e.target.value.trim();
    timer = setTimeout(async () => {
        const list = document.getElementById("sug");
        if (!q) { list.innerHTML = ""; return; }
        const rows = await (await fetch("/admin/checkin/search?q=" + encodeURIComponent(q))).json();
        list.innerHTML = rows.length
            ? rows.map((m) => `<button onclick="manual(${m.id})"><span>${esc(m.name)}</span><small>${esc(m.member_no)}${m.membership_card_no ? "・卡號 " + esc(m.membership_card_no) : ""}</small></button>`).join("")
            : `<div class="hint">找不到符合的會員</div>`;
    }, 250);
});
async function manual(id) {
    try { renderResult(await post("/admin/checkin/manual", { member_id: id })); }
    catch (err) { renderError(err.message); }
}

async function removeCheckin(id) {
    if (!confirm("確定刪除這筆進館紀錄？")) return;
    try { await post("/admin/checkin/" + id + "/delete", {}); location.reload(); } catch (err) { showMsg(err.message, "error"); }
}

async function showHistory(id) {
    const dlg = document.getElementById("history-dialog");
    document.getElementById("h-body").innerHTML = "載入中...";
    dlg.showModal();
    try {
        const d = await (await fetch("/admin/checkin/member/" + id)).json();
        document.getElementById("h-title").textContent = d.member.name + " 的到訪紀錄";
        const s = d.summary;
        document.getElementById("h-body").innerHTML = `
            <p style="margin:0 0 10px;">會員編號 ${esc(d.member.member_no)}　本月 <b>${s.month_visits}</b> 天　累計 ${s.total_visits} 天</p>
            ${d.history.length ? `<table><tr><th>日期</th><th>當天次數</th></tr>${d.history.map((h) => `<tr><td>${fmtDate(h.visit_date)} ${esc(h.visit_date)}</td><td>${h.times}</td></tr>`).join("")}</table>` : `<div class="empty">還沒有任何到訪紀錄</div>`}`;
    } catch (err) { document.getElementById("h-body").textContent = "載入失敗"; }
}
window.addEventListener("pagehide", stopCamera);
