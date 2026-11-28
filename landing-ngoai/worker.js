/**
 * Cloudflare Worker – nhận đơn từ landing page ngoài và đẩy vào Pancake POS.
 *
 * Cài đặt trong Cloudflare (Workers → worker này → Settings):
 *  Variables and Secrets:
 *   PANCAKE_API_KEY  (Secret)  API key của shop trong Pancake POS
 *   SHOP_ID          (Text)    mã shop – mở https://<worker>/kiem-tra để xem nếu chưa biết
 *   ALLOWED_ORIGINS  (Text)    tên miền landing được phép gửi, cách nhau dấu phẩy
 *   DRAFT_MINUTES    (Text, tuỳ chọn) số phút chờ trước khi tạo đơn nháp, mặc định 15
 *   VARIATIONS       (Text, tuỳ chọn) JSON nối sản phẩm landing → mẫu mã Pancake,
 *                              ví dụ {"TT037|ao":"<variation_id>"}; chưa có thì sản phẩm ghi trong ghi chú
 *  Bindings:  D1 database, tên biến DB   (giữ thông tin khách điền dở trong lúc chờ)
 *  Trigger events: Cron "* * * * *"      (mỗi phút kiểm tra ai đã quá hạn để tạo đơn nháp)
 *
 * Cách chạy:
 *   Khách điền form (SĐT hợp lệ) → POST /nhap: chỉ LƯU vào D1, chưa đụng Pancake.
 *   Khách bấm xác nhận            → POST /dat-hang: tạo đơn thật; phần lưu nháp bị xoá → không có đơn nháp.
 *   Quá DRAFT_MINUTES từ lần sửa cuối mà chưa xác nhận → lịch mỗi phút tạo ĐƠN NHÁP trong Pancake.
 *   Sau đó khách sửa tiếp → cập nhật đơn nháp đó; nhân viên đã xử lý đơn nháp → chờ lại 15 phút rồi tạo nháp mới.
 *   Khách đặt thật sau khi đã có đơn nháp → đơn nháp được ghi chú "KHÁCH ĐÃ ĐẶT THẬT: ĐƠN #…".
 *   GET /kiem-tra: kiểm tra API key, SHOP_ID, D1.
 */

const API = 'https://pos.pages.fm/api/v1';
const FREE_SHIP_MIN = 800000, SHIP_FEE = 20000;
const PHONE_RE = /^0(3[2-9]|5[25689]|7[06-9]|8[1-9]|9[0-46-9])\d{7}$/;
const TAG_DRAFT = '[ĐƠN NHÁP – KHÁCH CHƯA BẤM ĐẶT HÀNG]';

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const origin = req.headers.get('Origin') || '';
    const allowed = (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
    const okOrigin = !allowed.length || allowed.includes(origin);
    const cors = {
      'Access-Control-Allow-Origin': okOrigin && origin ? origin : (allowed[0] || '*'),
      'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Vary': 'Origin'
    };
    const reply = (obj, status = 200) => new Response(JSON.stringify(obj), {
      status, headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8' }
    });

    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    try {
      if (url.pathname === '/kiem-tra' && req.method === 'GET') return reply(await check(env));
      if (req.method !== 'POST' || !['/nhap', '/dat-hang'].includes(url.pathname)) return reply({ ok: false, error: 'Không có đường dẫn này' }, 404);
      if (!okOrigin) return reply({ ok: false, error: 'Tên miền chưa được phép (ALLOWED_ORIGINS)' }, 403);
      if (!env.PANCAKE_API_KEY || !env.SHOP_ID) return reply({ ok: false, error: 'Worker chưa cài PANCAKE_API_KEY / SHOP_ID' }, 500);

      const d = clean(await req.json().catch(() => null));
      if (!d) return reply({ ok: false, error: 'Dữ liệu không hợp lệ' }, 400);
      if (!PHONE_RE.test(d.phone)) return reply({ ok: false, error: 'Số điện thoại không hợp lệ' }, 400);

      if (url.pathname === '/nhap') return reply(await saveDraft(env, d));
      if (!d.name || d.name.length < 2 || !d.address || d.address.length < 5 || !d.items.length)
        return reply({ ok: false, error: 'Thiếu họ tên, địa chỉ hoặc sản phẩm' }, 400);
      return reply(await placeOrder(env, d));
    } catch (e) {
      return reply({ ok: false, error: String(e && e.message || e) }, 502);
    }
  },

  // Lịch chạy mỗi phút (Cron Trigger)
  async scheduled(event, env, ctx) {
    ctx.waitUntil(createDueDrafts(env));
  }
};

/* ---------- dữ liệu từ landing: cắt gọn, tính lại tiền ---------- */
function str(v, max) { return String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max); }
function clean(b) {
  if (!b || typeof b !== 'object') return null;
  let phone = str(b.phone_number, 20).replace(/[\s.\-]/g, '').replace(/^\+?84/, '0');
  const items = (Array.isArray(b.items) ? b.items : []).slice(0, 30).map(i => ({
    code: str(i.code, 20), varId: str(i.varId, 30), product: str(i.product, 120), variant: str(i.variant, 80),
    size: str(i.size, 40), qty: Math.max(1, Math.min(10, parseInt(i.qty, 10) || 1)),
    price: Math.max(0, Math.min(50000000, parseInt(i.price, 10) || 0)), free: !!i.free
  })).filter(i => i.product);
  const sub = items.reduce((s, i) => s + i.price * i.qty, 0);
  const ship = !items.length || sub >= FREE_SHIP_MIN || items.some(i => i.free) ? 0 : SHIP_FEE;
  const sid = str(b.session, 40);
  return {
    name: str(b.full_name, 80), phone, address: str(b.address, 300), note: str(b.note, 500),
    sid: /^[A-Za-z0-9_-]{8,40}$/.test(sid) ? sid : '', page: str(b.page, 200), items, sub, ship, total: sub + ship
  };
}
const vnd = n => n.toLocaleString('vi-VN') + 'đ';
function cartText(d) {
  if (!d.items.length) return '(chưa chọn sản phẩm)';
  return d.items.map(i => `• [${i.code}] ${i.product} – ${i.variant}, ${i.size} × ${i.qty} = ${vnd(i.price * i.qty)}`).join('\n') +
    `\nTạm tính: ${vnd(d.sub)} · Ship: ${d.ship ? vnd(d.ship) : 'miễn phí'} · Tổng COD: ${vnd(d.total)}`;
}

/* ---------- gọi Pancake POS ---------- */
async function pos(env, method, path, body) {
  const sep = path.includes('?') ? '&' : '?';
  const r = await fetch(`${API}/shops/${env.SHOP_ID}${path}${sep}api_key=${encodeURIComponent(env.PANCAKE_API_KEY)}`, {
    method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.success === false) {
    const err = new Error('Pancake: ' + (j.message || ('HTTP ' + r.status)));
    err.status = r.status; throw err;
  }
  return j.data || j;
}

function orderBody(env, d, abandoned, note) {
  let map = {};
  try { map = env.VARIATIONS ? JSON.parse(env.VARIATIONS) : {}; } catch (e) {}
  const items = d.items.map(i => {
    const vid = map[i.code + '|' + i.varId + '|' + i.size] || map[i.code + '|' + i.varId];
    return vid ? { variation_id: vid, quantity: i.qty } : null;
  }).filter(Boolean);
  const body = {
    shop_id: Number(env.SHOP_ID),
    is_abandoned_order: abandoned,
    status: 0,
    bill_full_name: d.name || 'Khách (chưa nhập tên)',
    bill_phone_number: d.phone,
    shipping_address: { full_name: d.name, phone_number: d.phone, address: d.address, full_address: d.address },
    shipping_fee: d.ship,
    is_free_shipping: d.ship === 0,
    note
  };
  // Chỉ gửi items khi đã nối đủ mọi sản phẩm sang mẫu mã Pancake, tránh đơn thiếu món.
  if (items.length && items.length === d.items.length) body.items = items;
  return body;
}
const draftNote = d => `${TAG_DRAFT}\n${cartText(d)}${d.note ? '\nKhách ghi chú: ' + d.note : ''}${d.page ? '\nTừ trang: ' + d.page : ''}`;

/* ---------- D1: giữ thông tin khách điền dở ---------- */
let tableReady = false;
async function db(env) {
  if (!env.DB) return null;
  if (!tableReady) {
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS drafts (sid TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at INTEGER NOT NULL, state TEXT NOT NULL, pancake_id TEXT)').run();
    tableReady = true;
  }
  return env.DB;
}
const minutes = env => Math.max(1, parseInt(env.DRAFT_MINUTES, 10) || 15);

// Đơn nháp trong Pancake còn nguyên (Mới + ghi chú nháp) thì mới được sửa / ghi chú tiếp
async function draftStillOpen(env, id) {
  try {
    const o = await pos(env, 'GET', `/orders/${encodeURIComponent(id)}`);
    return o && Number(o.status) === 0 && String(o.note || '').startsWith(TAG_DRAFT) ? o : null;
  } catch (e) { if (e.status && e.status >= 500) throw e; return null; }
}

async function saveDraft(env, d) {
  const DB = await db(env);
  if (!DB || !d.sid) return { ok: true, luu: false };          // chưa cài D1 → bỏ qua nháp, đơn thật vẫn chạy
  const now = Date.now(), data = JSON.stringify(d);
  const row = await DB.prepare('SELECT state, pancake_id FROM drafts WHERE sid = ?').bind(d.sid).first();
  if (row && row.state === 'created' && row.pancake_id) {
    // Đã có đơn nháp trong Pancake → cập nhật luôn nếu nhân viên chưa xử lý
    if (await draftStillOpen(env, row.pancake_id)) {
      await pos(env, 'PUT', `/orders/${encodeURIComponent(row.pancake_id)}`, orderBody(env, d, true, draftNote(d)));
      await DB.prepare('UPDATE drafts SET data = ?, updated_at = ? WHERE sid = ?').bind(data, now, d.sid).run();
      return { ok: true, luu: true, cap_nhat_don_nhap: row.pancake_id };
    }
    // Nhân viên đã xử lý / huỷ → chờ lại từ đầu để có thể tạo đơn nháp mới
    await DB.prepare("UPDATE drafts SET data = ?, updated_at = ?, state = 'pending', pancake_id = NULL WHERE sid = ?").bind(data, now, d.sid).run();
    return { ok: true, luu: true };
  }
  await DB.prepare(`INSERT INTO drafts (sid, data, updated_at, state) VALUES (?, ?, ?, 'pending')
    ON CONFLICT(sid) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at,
      state = CASE WHEN drafts.state IN ('creating', 'ordered') THEN drafts.state ELSE 'pending' END`).bind(d.sid, data, now).run();
  return { ok: true, luu: true };
}

async function createDueDrafts(env) {
  const DB = await db(env);
  if (!DB || !env.PANCAKE_API_KEY || !env.SHOP_ID) return;
  const now = Date.now();
  // phần "creating" bị kẹt (lỗi giữa chừng) quá 10 phút thì cho thử lại
  await DB.prepare("UPDATE drafts SET state = 'pending' WHERE state = 'creating' AND updated_at < ?").bind(now - (minutes(env) + 10) * 60000).run();
  const due = await DB.prepare("SELECT sid, data FROM drafts WHERE state = 'pending' AND updated_at < ? LIMIT 20").bind(now - minutes(env) * 60000).all();
  for (const r of due.results || []) {
    const claim = await DB.prepare("UPDATE drafts SET state = 'creating' WHERE sid = ? AND state = 'pending'").bind(r.sid).run();
    if (!claim.meta || claim.meta.changes !== 1) continue;      // khách vừa đặt thật / đã có lượt khác xử lý
    try {
      const d = JSON.parse(r.data);
      const o = await pos(env, 'POST', '/orders', orderBody(env, d, true, draftNote(d)));
      const st = await DB.prepare("UPDATE drafts SET state = 'created', pancake_id = ? WHERE sid = ? AND state = 'creating'").bind(String(o.id), r.sid).run();
      if (!st.meta || st.meta.changes !== 1) {
        // khách đặt thật đúng lúc đang tạo nháp → ghi chú ngay vào đơn nháp vừa tạo
        const row = await DB.prepare('SELECT pancake_id FROM drafts WHERE sid = ?').bind(r.sid).first();
        await markOrdered(env, String(o.id), row && row.pancake_id);
        await DB.prepare('DELETE FROM drafts WHERE sid = ?').bind(r.sid).run();
      }
    } catch (e) {
      await DB.prepare("UPDATE drafts SET state = 'pending' WHERE sid = ? AND state = 'creating'").bind(r.sid).run();
    }
  }
  // dọn: đơn nháp đã tạo quá 30 ngày
  await DB.prepare("DELETE FROM drafts WHERE (state = 'created' AND updated_at < ?) OR (state = 'ordered' AND updated_at < ?)").bind(now - 30 * 86400000, now - 86400000).run();
}

async function markOrdered(env, draftId, realId) {
  try {
    const old = await pos(env, 'GET', `/orders/${encodeURIComponent(draftId)}`);
    await pos(env, 'PUT', `/orders/${encodeURIComponent(draftId)}`,
      { note: `>>> KHÁCH ĐÃ ĐẶT THẬT${realId ? ': ĐƠN #' + realId : ''} <<<\n` + String(old.note || '') });
  } catch (e) {}
}

async function placeOrder(env, d) {
  const DB = await db(env);
  let row = null;
  if (DB && d.sid) {
    // Khách xác nhận trước hạn → xoá phần chờ, KHÔNG tạo đơn nháp
    await DB.prepare("DELETE FROM drafts WHERE sid = ? AND state = 'pending'").bind(d.sid).run();
    row = await DB.prepare('SELECT state, pancake_id FROM drafts WHERE sid = ?').bind(d.sid).first();
    if (row && row.state === 'creating') {
      // lịch đang tạo đơn nháp đúng lúc này → báo cho nó biết để tự ghi chú
      await DB.prepare("UPDATE drafts SET state = 'ordered' WHERE sid = ? AND state = 'creating'").bind(d.sid).run();
    }
  }
  const draftId = row && row.state === 'created' ? row.pancake_id : '';
  const note = `${cartText(d)}${d.note ? '\nKhách ghi chú: ' + d.note : ''}${draftId ? '\n(Khách có đơn nháp trước: #' + draftId + ')' : ''}${d.page ? '\nTừ trang: ' + d.page : ''}`;
  const o = await pos(env, 'POST', '/orders', orderBody(env, d, false, note));
  const id = String(o.id);
  if (DB && d.sid) {
    if (draftId) {
      await markOrdered(env, draftId, id);
      await DB.prepare('DELETE FROM drafts WHERE sid = ?').bind(d.sid).run();
    } else if (row && row.state === 'creating') {
      await DB.prepare("UPDATE drafts SET pancake_id = ? WHERE sid = ? AND state = 'ordered'").bind(id, d.sid).run();
    }
  }
  return { ok: true, order_id: id, total: d.total };
}

async function check(env) {
  if (!env.PANCAKE_API_KEY) return { ok: false, error: 'Chưa cài PANCAKE_API_KEY' };
  const r = await fetch(`${API}/shops?api_key=${encodeURIComponent(env.PANCAKE_API_KEY)}`);
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.success === false) return { ok: false, error: 'API key sai hoặc bị chặn: ' + (j.message || r.status) };
  const shops = (j.shops || j.data || []).map(s => ({ id: s.id, name: s.name }));
  if (!shops.some(s => String(s.id) === String(env.SHOP_ID)))
    return { ok: false, ket_qua: 'SHOP_ID chưa cài hoặc sai – chọn id bên dưới', shop_id_dang_cai: env.SHOP_ID || '(chưa cài)', shops };
  let d1 = 'CHƯA nối D1 (biến DB) – đơn thật vẫn chạy nhưng chưa có đơn nháp';
  try {
    const DB = await db(env);
    if (DB) {
      const c = await DB.prepare("SELECT state, COUNT(*) n FROM drafts GROUP BY state").all();
      d1 = 'D1 đã nối · ' + ((c.results || []).map(x => x.state + ': ' + x.n).join(', ') || 'chưa có khách điền dở');
    }
  } catch (e) { d1 = 'D1 lỗi: ' + e.message; }
  return { ok: true, ket_qua: 'API key và SHOP_ID đều đúng', d1, cho_don_nhap: minutes(env) + ' phút' };
}
