// 後台「InBody 體測」：選學員 → 拍照（先縮小轉 JPEG）→ AI 讀數字（有開才有）→ 核對 → 儲存。
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
let student = null;     // { id, name, member_no }
let imageBase64 = null; // 縮小後的 JPEG（base64，不含前綴）

function showMsg(text, type) {
    const el = document.getElementById("ib-msg");
    el.textContent = text; el.className = "msg " + type; el.style.display = "block";
    el.scrollIntoView({ block: "nearest" });
}

async function postJson(url, body) {
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(typeof data.detail === "string" ? data.detail : "請求失敗（" + res.status + "）");
    return data;
}

// ---- 選學員 ----
let timer = null;
document.getElementById("q").addEventListener("input", (e) => {
    clearTimeout(timer);
    const q = e.target.value.trim();
    timer = setTimeout(async () => {
        const list = document.getElementById("sug");
        if (!q) { list.innerHTML = ""; return; }
        const rows = await (await fetch("/admin/inbody/students?q=" + encodeURIComponent(q))).json();
        list.innerHTML = rows.length
            ? rows.map((m) => `<button data-id="${m.id}" data-name="${esc(m.name)}" data-no="${esc(m.member_no)}"><span>${esc(m.name)}</span><small>${esc(m.member_no)}</small></button>`).join("")
            : `<div class="hint">找不到符合的學員（教練只能選自己帶的學員）</div>`;
    }, 250);
});
document.getElementById("sug").addEventListener("click", (e) => {
    const b = e.target.closest("button"); if (!b) return;
    student = { id: Number(b.dataset.id), name: b.dataset.name, member_no: b.dataset.no };
    document.getElementById("chosen-name").textContent = `${student.name}（${student.member_no}）`;
    document.getElementById("chosen").style.display = "flex";
    document.getElementById("pick").style.display = "none";
    document.getElementById("sug").innerHTML = "";
});
function clearStudent() {
    student = null;
    document.getElementById("chosen").style.display = "none";
    document.getElementById("pick").style.display = "block";
    document.getElementById("q").value = "";
}

// ---- 照片：縮小成長邊 1600px 的 JPEG（手機原圖 3~8MB，太大；轉成 JPEG 也同時處理旋轉與 HEIC）----
async function toJpegBase64(file) {
    let bitmap;
    try { bitmap = await createImageBitmap(file, { imageOrientation: "from-image" }); }
    catch (e) {
        bitmap = await new Promise((resolve, reject) => { const img = new Image(); img.onload = () => resolve(img); img.onerror = reject; img.src = URL.createObjectURL(file); });
    }
    const w0 = bitmap.width, h0 = bitmap.height;
    for (const [maxSide, quality] of [[1600, 0.72], [1400, 0.62], [1200, 0.55], [1000, 0.5]]) {
        const scale = Math.min(1, maxSide / Math.max(w0, h0));
        const canvas = document.createElement("canvas");
        canvas.width = Math.round(w0 * scale); canvas.height = Math.round(h0 * scale);
        canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
        if (blob && blob.size <= 900000) {
            const buf = new Uint8Array(await blob.arrayBuffer());
            let bin = ""; for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
            return btoa(bin);
        }
    }
    throw new Error("照片壓縮後還是太大，請重新拍攝");
}

document.getElementById("f-photo").addEventListener("change", async (e) => {
    const file = e.target.files[0]; if (!file) return;
    const status = document.getElementById("ai-status");
    try {
        imageBase64 = await toJpegBase64(file);
        const img = document.getElementById("preview");
        img.src = "data:image/jpeg;base64," + imageBase64; img.style.display = "block";
    } catch (err) { imageBase64 = null; return showMsg(err.message || "照片讀取失敗", "error"); }
    status.textContent = "讀取數字中，請稍候...";
    try {
        const r = await postJson("/admin/inbody/extract", { image_base64: imageBase64 });
        if (!r.enabled) { status.textContent = "請照報告輸入數字，沒有的欄位留空。"; return; }
        if (r.error) { status.textContent = r.error; return; }
        for (const key of window.IB_FIELDS) {
            const input = document.getElementById("v-" + key);
            if (r.values[key] !== null && r.values[key] !== undefined) { input.value = r.values[key]; input.classList.add("ai"); }
        }
        if (r.measured_on) document.getElementById("f-date").value = r.measured_on;
        status.textContent = "已自動讀出數字（橘色底），請對照照片逐項確認；讀不出來的格子留空，請手動補上。";
    } catch (err) { status.textContent = "自動讀取失敗，請手動輸入：" + err.message; }
});
document.querySelectorAll(".ib-fields input").forEach((el) => el.addEventListener("input", () => el.classList.remove("ai")));

// ---- 儲存 ----
async function save() {
    if (!student) return showMsg("請先選擇學員", "error");
    const body = { member_id: student.id, measured_on: document.getElementById("f-date").value, note: document.getElementById("f-note").value || null };
    for (const key of window.IB_FIELDS) {
        const v = document.getElementById("v-" + key).value;
        body[key] = v === "" ? null : Number(v);
    }
    if (imageBase64) body.image_base64 = imageBase64;
    const btn = document.getElementById("save-btn");
    btn.disabled = true;
    try {
        await postJson("/admin/inbody/records", body);
        showMsg("已儲存，學員可以在 LINE 看到了", "success");
        setTimeout(() => location.reload(), 900);
    } catch (err) { showMsg(err.message, "error"); btn.disabled = false; }
}

async function removeRecord(id) {
    if (!confirm("確定刪除這筆 InBody 紀錄？學員那邊也會一起消失。")) return;
    try { await postJson("/admin/inbody/records/" + id + "/delete", {}); location.reload(); } catch (err) { showMsg(err.message, "error"); }
}
