// 「補上新資料」的比對：拿匯入檔（scripts/legacy/convert.py 產生）跟系統現有資料逐筆對，只挑出系統還沒有的。
// 在瀏覽器裡跑（資料量大，不佔 Worker 的運算時間），伺服器只負責寫入；這支沒有碰畫面，測試直接 import。
// 原則：現有資料不覆蓋、不刪除。有疑問的（可能是同一筆但內容不同）不寫入，列進 review 讓人確認。

const txt = (s) => String(s ?? '').trim();
const up = (s) => txt(s).toUpperCase();
const nameKey = (s) => up(s).replace(/\s+/g, '');
const cents = (n) => Math.round(Number(n) * 100);
const push = (map, k, v) => { if (!map.has(k)) map.set(k, []); map.get(k).push(v); };
const count = (obj, k, n = 1) => { obj[k] = (obj[k] ?? 0) + n; };

/** 會籍品項 → 月數（跟 worker/src/services/revenue.js 的 membershipMonths 同一套規則） */
export function membershipMonths(itemName) {
  const n = txt(itemName);
  if (/單次|製卡|補辦/.test(n)) return 0;
  if (/半年/.test(n)) return 6;
  if (/年/.test(n)) return 12;
  if (/月/.test(n)) return 1;
  return 0;
}
const isoDate = (d) => d.toISOString().slice(0, 10);
const addDays = (iso, n) => { const d = new Date(`${iso}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return isoDate(d); };
export function membershipEnd(start, months) {
  const [y, m, d] = start.split('-').map(Number);
  const last = new Date(Date.UTC(y, m - 1 + months + 1, 0)).getUTCDate();
  return addDays(isoDate(new Date(Date.UTC(y, m - 1 + months, Math.min(d, last)))), -1);
}

/** 系統的合約欄位順序見 worker/src/services/legacySync.js 的 snapshot */
const asContract = ([id, no, course_type, purchase_date, total, used, status, coach, students, imported]) => ({
  id, no: txt(no) ? txt(no).padStart(5, '0') : '', course_type, purchase_date, total, used, status, coach: up(coach),
  students: (students ?? []).map(nameKey), imported: Boolean(imported),
});

function matchContracts(sheet, existing, review) {
  const byKey = new Map();
  for (const c of existing) if (c.no) push(byKey, `${c.course_type}|${c.no}`, c);
  const taken = new Set();
  const matched = new Map(); // 匯入檔的合約 → 系統的合約
  const score = (s, c) => {
    const names = new Set(s.students.map(nameKey));
    return (c.students.some((n) => names.has(n)) ? 4 : 0) + (c.purchase_date === s.purchase_date ? 2 : 0) + (c.coach === up(s.coach) ? 1 : 0);
  };
  const pairs = [];
  for (const s of sheet) {
    for (const c of byKey.get(`${s.course_type}|${s.contract_no}`) ?? []) { const p = score(s, c); if (p >= 2) pairs.push([p, s, c]); }
  }
  pairs.sort((a, b) => b[0] - a[0]);
  for (const [, s, c] of pairs) if (!matched.has(s) && !taken.has(c)) { matched.set(s, c); taken.add(c); }

  // 直接在系統裡建的合約可能沒填合約編號：同學員、同堂數、購買日差 3 天以內，視為同一份
  const noNumber = existing.filter((c) => !c.no && !taken.has(c));
  const added = [];
  for (const s of sheet) {
    if (matched.has(s)) continue;
    const names = s.students.map(nameKey);
    const same = noNumber.find((c) => !taken.has(c) && c.course_type === s.course_type && c.total === s.total_sessions
      && Math.abs(Date.parse(c.purchase_date) - Date.parse(s.purchase_date)) <= 3 * 86400000 && c.students.some((n) => names.includes(n)));
    if (same) { matched.set(s, same); taken.add(same); continue; }
    const rival = (byKey.get(`${s.course_type}|${s.contract_no}`) ?? []).find((c) => !taken.has(c));
    if (rival) {
      taken.add(rival);
      review.push({ where: `合約 ${s.contract_no}`, kind: '編號相同但學員、購買日都不同，沒有匯入', value: `舊表：${s.students.join('/')}（${s.purchase_date}）` });
      matched.set(s, null);
      continue;
    }
    added.push(s);
  }
  return { matched, added };
}

/** 一份合約：舊表的每一堂跟系統的每一堂對，回傳系統缺的 */
function missingSessions(contractNo, sheet, have, review) {
  const left = [...have]; // [no, date, raw]
  const take = (test) => { const i = left.findIndex(test); return i < 0 ? false : (left.splice(i, 1), true); };
  let rest = sheet.filter((s) => !take(([no, date]) => no === s.no && (date ?? null) === (s.date ?? null)));
  rest = rest.filter((s) => !(s.date && take(([, date]) => date === s.date)));
  const used = new Set(have.map(([no]) => no));
  let next = Math.max(0, ...used, ...sheet.map((s) => s.no));
  const out = [];
  for (const s of rest) {
    if (take(([no]) => no === s.no)) {
      review.push({ where: `合約 ${contractNo} 第 ${s.no} 堂`, kind: '系統已有這一堂，但日期跟舊表不同，保留系統的', value: `舊表：${s.date ?? s.raw ?? '無日期'}` });
      continue;
    }
    let { no } = s;
    if (used.has(no)) { next += 1; no = next; }
    used.add(no);
    out.push({ ...s, no });
  }
  return out;
}

function missingRevenue(sheet, have, review) {
  const days = new Map();
  for (const r of have) push(days, r.entry_date, r);
  const byDay = new Map();
  for (const r of sheet) push(byDay, r.entry_date, r);
  const out = [];
  for (const [day, rows] of byDay) {
    const left = [...(days.get(day) ?? [])];
    const pass = (list, test) => list.filter((s) => { const i = left.findIndex((d) => test(s, d)); if (i < 0) return true; left.splice(i, 1); return false; });
    const sameMoney = (s, d) => cents(s.amount) === cents(d.amount);
    const sameItem = (s, d) => nameKey(s.item_name) === nameKey(d.item_name);
    let rest = pass(rows, (s, d) => sameMoney(s, d) && sameItem(s, d) && nameKey(s.customer_name) === nameKey(d.customer_name) && up(s.coach) === up(d.coach) && nameKey(s.payment_method) === nameKey(d.payment_method));
    rest = pass(rest, (s, d) => sameMoney(s, d) && sameItem(s, d));
    const keep = pass(rest, (s, d) => sameMoney(s, d) || (txt(s.customer_name) && nameKey(d.customer_name).includes(nameKey(s.customer_name)) && s.item_category === d.item_category));
    for (const s of rest) {
      if (keep.includes(s)) out.push(s);
      else review.push({ where: `營收 ${day}`, kind: '系統當天有一筆很像的，沒有匯入', value: `舊表：${s.item_name}｜${s.customer_name ?? '未填姓名'}｜${s.amount} 元` });
    }
  }
  return out;
}

/**
 * bundle：匯入檔；snap：{ contracts, sessions, members, venue_coaches, revenue, marks }（欄位順序見 legacySync.js）
 * 回傳 { plan, report }：plan 直接送給伺服器寫入，report 給畫面顯示
 */
export function buildPlan(bundle, snap, today) {
  if (bundle?.format !== 'ultra-legacy-v1') throw new Error('檔案格式不對，請選擇轉好的匯入檔');
  const review = [];
  const existing = snap.contracts.map(asContract);
  const haveSessions = new Map();
  for (const [cid, no, date, raw] of snap.sessions) push(haveSessions, cid, [no, date, raw]);

  // ---- 人 ----
  const coachId = new Map();
  const studentIds = new Map();
  const membersById = new Map();
  for (const [id, member_no, name, role, start, until, card] of snap.members) {
    if (role === 'coach') { if (!coachId.has(up(name))) coachId.set(up(name), id); continue; }
    push(studentIds, nameKey(name), id);
    membersById.set(id, { id, member_no, name, start, until, card });
  }
  const venueId = new Map(snap.venue_coaches.map(([id, name]) => [up(name), id]));
  const newVenue = new Map();
  const newStudents = new Map(); // key → 姓名
  const coachRef = (name) => {
    const k = up(name) || '原表未填教練';
    if (coachId.has(k)) return { coach_id: coachId.get(k) };
    if (venueId.has(k)) return { venue_coach_id: venueId.get(k) };
    if (!newVenue.has(k)) newVenue.set(k, txt(name) || k);
    return { venue_name: newVenue.get(k) };
  };
  const studentRef = (name, where) => {
    const ids = studentIds.get(nameKey(name)) ?? [];
    if (ids.length > 1) review.push({ where, kind: '系統有同名學員，掛在最早建立的那一位', value: name });
    if (ids.length) return Math.min(...ids);
    if (!newStudents.has(nameKey(name))) newStudents.set(nameKey(name), txt(name));
    return newStudents.get(nameKey(name));
  };

  // ---- 合約與上課紀錄 ----
  // 還沒到的日期一定是打錯：照舊記為上過一堂、日期留原文
  const fix = (no) => (s) => {
    if (!s.date || s.date <= today) return s;
    review.push({ where: `合約 ${no} 第 ${s.no} 堂`, kind: '日期在未來，記為上過一堂、日期留原文', value: s.date });
    return { no: s.no, date: null, raw: s.date };
  };
  const { matched, added } = matchContracts(bundle.contracts ?? [], existing, review);
  const sessions = [];
  const refunded = [];
  const monthly = {};
  const month = (k) => (monthly[k] ??= { have_sessions: 0, add_sessions: 0, have_revenue: 0, add_revenue: 0, have_amount: 0, add_amount: 0 });
  for (const [s, c] of matched) {
    if (!c) continue;
    for (const x of missingSessions(s.contract_no, s.sessions.map((y) => (y.date > today ? { no: y.no, date: null, raw: y.date } : y)), haveSessions.get(c.id) ?? [], review)) {
      sessions.push([c.id, x.no, x.date ?? null, x.raw ?? null]);
      month((x.date ?? '日期不明').slice(0, 7)).add_sessions += 1;
    }
    if (s.status === 'refunded' && c.status === 'active' && c.imported) refunded.push(c.id);
    else if (c.total !== s.total_sessions) review.push({ where: `合約 ${s.contract_no}`, kind: '總堂數跟舊表不同，保留系統的', value: `系統 ${c.total} 堂、舊表 ${s.total_sessions} 堂` });
  }
  const contracts = added.map((s) => {
    const list = s.sessions.map(fix(s.contract_no));
    for (const x of list) month((x.date ?? '日期不明').slice(0, 7)).add_sessions += 1;
    return {
      contract_no: s.contract_no, course_type: s.course_type, purchase_date: s.purchase_date, unit_price: Number(s.unit_price), total_sessions: s.total_sessions,
      status: s.status, note: s.note ?? null, ...coachRef(s.coach),
      students: [...new Set(s.students.map((n) => studentRef(n, `合約 ${s.contract_no}`)))],
      sessions: list.map((x) => [x.no, x.date ?? null, x.raw ?? null]),
    };
  });

  // ---- 營收 ----
  const haveRevenue = snap.revenue.map(([entry_date, item_category, item_name, customer_name, coach, payment_method, amount]) => ({ entry_date, item_category, item_name, customer_name, coach, payment_method, amount }));
  const byNo = new Map();
  for (const s of bundle.contracts ?? []) push(byNo, s.contract_no, s);
  const newRows = missingRevenue(bundle.revenue ?? [], haveRevenue, review).filter((r) => {
    if (r.entry_date <= today) return true;
    review.push({ where: `營收 ${r.entry_date}`, kind: '日期在未來，沒有匯入', value: `${r.item_name}｜${r.amount} 元` });
    return false;
  });
  const revenue = newRows.map((r) => {
    let link = {};
    if (/^\d+$/.test(r.note ?? '')) {
      const hit = byNo.get(r.note.padStart(5, '0')) ?? [];
      if (r.item_category !== 'membership' && hit.length === 1) {
        const c = matched.get(hit[0]);
        if (c) link = { contract_id: c.id };
        else if (added.includes(hit[0])) link = { contract_index: added.indexOf(hit[0]) };
      }
    }
    const linked = 'contract_id' in link || 'contract_index' in link;
    const m = month(r.entry_date.slice(0, 7));
    m.add_revenue += 1; m.add_amount += r.amount;
    return {
      entry_date: r.entry_date, item_category: r.item_category, item_name: r.item_name, customer_name: r.customer_name ?? null, coach_name: r.coach ?? null,
      coach_id: coachId.get(up(r.coach)) ?? null, payment_method: r.payment_method, amount: Number(r.amount), content: linked || !r.note ? null : `備註：${r.note}`, ...link,
    };
  });

  // ---- 會籍：只處理這次新補的會籍收款 ----
  // 比系統裡最近一次會籍收款還新的：接在原到期日後面往後延；
  // 補登更早的（例如之前整個月沒匯入）：那次買的期間如果比系統的到期日晚才更新，不會重複疊加
  const lastPaid = new Map();
  for (const r of haveRevenue) {
    const k = nameKey(txt(r.customer_name).replace(/[（(]UF\d+[)）]$/, ''));
    if (k && r.item_category === 'membership' && membershipMonths(r.item_name) && !(lastPaid.get(k) >= r.entry_date)) lastPaid.set(k, r.entry_date);
  }
  const memberships = new Map(); // 會員 id 或新會員姓名 → { start, until, card }
  for (const r of newRows.filter((x) => x.item_category === 'membership').sort((a, b) => (a.entry_date < b.entry_date ? -1 : 1))) {
    const months = membershipMonths(r.item_name);
    if (!months) continue;
    const where = `會籍 ${r.entry_date}`;
    const name = txt(r.customer_name);
    if (!name) { review.push({ where, kind: '會籍收款沒有姓名，無法延長會籍', value: `${r.item_name}（卡號 ${r.note ?? '未填'}）` }); continue; }
    const ids = studentIds.get(nameKey(name)) ?? [];
    const card = /^\d+$/.test(r.note ?? '') ? r.note : null;
    let ref;
    if (ids.length > 1) {
      const hit = ids.filter((id) => card && Number(membersById.get(id).card) === Number(card));
      if (hit.length !== 1) { review.push({ where, kind: '系統有同名會員，沒有延長會籍', value: `${name}｜${r.item_name}` }); continue; }
      [ref] = hit;
    } else ref = studentRef(name, where);
    const db = membersById.get(ref);
    const now = memberships.get(ref) ?? { start: db?.start ?? null, until: db?.until ?? null, card: db?.card ?? null, before: db?.until ?? null };
    if (!memberships.has(ref) && now.until && now.until >= membershipEnd(r.entry_date, months)) {
      review.push({ where, kind: '系統的會籍已經到更晚，沒有再延長', value: `${name}｜${r.item_name}｜系統到 ${now.until}` });
      continue;
    }
    const active = now.until && now.until >= r.entry_date;
    if (active && lastPaid.get(nameKey(name)) >= r.entry_date) {
      const until = membershipEnd(r.entry_date, months);
      if (until > now.until) memberships.set(ref, { ...now, start: now.start && now.start < r.entry_date ? now.start : r.entry_date, until, card: now.card ?? card });
      continue;
    }
    const start = active ? addDays(now.until, 1) : r.entry_date;
    memberships.set(ref, { ...now, start: active && now.start ? now.start : start, until: membershipEnd(start, months), card: now.card ?? card });
  }

  // ---- 給畫面看的數字 ----
  let lastSession = null;
  for (const [, , date] of snap.sessions) { if (!date) continue; month(date.slice(0, 7)).have_sessions += 1; if (date <= today && (!lastSession || date > lastSession)) lastSession = date; }
  let lastRevenue = null;
  for (const r of haveRevenue) { const m = month(r.entry_date.slice(0, 7)); m.have_revenue += 1; m.have_amount += Number(r.amount); if (!lastRevenue || r.entry_date > lastRevenue) lastRevenue = r.entry_date; }
  const reviewKinds = {};
  for (const r of review) count(reviewKinds, r.kind);

  const plan = {
    marks: snap.marks, students: [...newStudents.values()], venue_coaches: [...newVenue.values()], contracts, sessions, refunded, revenue,
    memberships: [...memberships].map(([ref, m]) => ({ member: ref, start: m.start, until: m.until, card: m.card, before: m.before })),
  };
  return {
    plan,
    report: {
      last_session: lastSession, last_revenue: lastRevenue, monthly: Object.fromEntries(Object.entries(monthly).sort(([a], [b]) => (a < b ? -1 : 1))),
      contracts: contracts.length, sessions: sessions.length + contracts.reduce((n, c) => n + c.sessions.length, 0), students: newStudents.size, venue_coaches: [...newVenue.values()],
      revenue: revenue.length, revenue_sum: revenue.reduce((n, r) => n + cents(r.amount), 0) / 100, refunded: refunded.length, memberships: memberships.size, review, review_kinds: reviewKinds,
    },
  };
}
