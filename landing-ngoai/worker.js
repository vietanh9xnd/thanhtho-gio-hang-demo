/**
 * Cloudflare Worker – nhận đơn từ landing page ngoài và đẩy vào Pancake POS.
 *
 * Cài đặt trong Cloudflare (Workers → worker này → Settings):
 *  Variables and Secrets:
 *   PANCAKE_API_KEY  (Secret)  API key của shop trong Pancake POS
 *   SHOP_ID          (Text)    mã shop – mở https://<worker>/kiem-tra để xem nếu chưa biết
 *   ALLOWED_ORIGINS  (Text)    tên miền landing được phép gửi, cách nhau dấu phẩy
 *   DRAFT_MINUTES    (Text, tuỳ chọn) số phút chờ trước khi tạo đơn nháp, mặc định 15
 *   SOURCE_PARENT    (Text, tuỳ chọn) mã nguồn cha (xem bằng /nguon?don=<mã 1 đơn Webcake>); có thì mỗi đơn
 *                              được gắn nguồn con theo mã trang, ví dụ "TT037-LP" (tự tạo nếu chưa có)
 *   SOURCE_FORMAT    (Text, tuỳ chọn) mẫu tên nguồn con, mặc định "{code}-LP"
 *   DRAFT_TAG        (Text, tuỳ chọn) thẻ gắn cho đơn nháp, mặc định "Draft form"
 *   VARIATIONS       (Text, tuỳ chọn) JSON nối sản phẩm landing → mẫu mã Pancake,
 *                              ví dụ {"TT037|ao":"<variation_id>"}; chưa có thì sản phẩm ghi trong ghi chú
 *  Bindings:  D1 database, tên biến DB   (giữ thông tin khách điền dở trong lúc chờ)
 *  Trigger events: Cron "* * * * *"      (mỗi phút kiểm tra ai đã quá hạn để tạo đơn nháp)
 *
 * Cách chạy:
 *   Khách điền form (SĐT hợp lệ) → POST /nhap: chỉ LƯU vào D1, chưa đụng Pancake.
 *   Khách bấm xác nhận            → POST /dat-hang: tạo đơn thật; phần lưu nháp bị xoá → không có đơn nháp.
 *   Quá DRAFT_MINUTES từ lần sửa cuối mà chưa xác nhận → lịch mỗi phút tạo ĐƠN NHÁP trong Pancake.
 *   Đơn nháp đã tạo thì KHÔNG bao giờ bị sửa. Khách sửa tiếp rồi lại bỏ dở quá hạn → tạo thêm đơn nháp mới.
 *   Khách đặt thật sau khi đã có đơn nháp → tạo đơn thật mới, đơn nháp giữ nguyên (tách riêng, nhân viên tự xử lý).
 *   GET /kiem-tra: kiểm tra API key, SHOP_ID, D1.
 *   GET /kho?sp=TT033,TT018-Q: mẫu mã đang bán (màu/size/giá/variation_id) cho landing.
 *   GET /san-pham?tim=TT033: xem các mẫu mã trong kho POS khớp từ khoá (mã, tên, thuộc tính, giá, tồn).
 *   GET /nguon?don=9754: xem nguồn đơn của shop và của đơn 9754 (để điền SOURCE_PARENT).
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
      if (url.pathname === '/kho' && req.method === 'GET') return reply(await stock(env, url.searchParams.get('sp') || ''));
      if (url.pathname === '/san-pham' && req.method === 'GET') {
        const r = await products(env, url.searchParams.get('tim') || '');
        if (url.searchParams.get('json')) return reply(r);
        return new Response(productsHtml(r, url.searchParams.get('tim') || ''), { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
      }
      if (url.pathname === '/nguon' && req.method === 'GET') return reply(await sources(env, url.searchParams.get('don'), url.searchParams.get('ten')));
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
    price: Math.max(0, Math.min(50000000, parseInt(i.price, 10) || 0)), free: !!i.free, color: str(i.color, 40),
    parts: (Array.isArray(i.parts) ? i.parts : []).slice(0, 5).map(x => str(x, 40)).filter(x => /^[0-9a-f-]{36}$/i.test(x))
  })).filter(i => i.product);
  const sub = items.reduce((s, i) => s + i.price * i.qty, 0);
  const ship = !items.length || sub >= FREE_SHIP_MIN || items.some(i => i.free) ? 0 : SHIP_FEE;
  const sid = str(b.session, 40);
  return {
    name: str(b.full_name, 80), phone, address: str(b.address, 300), note: str(b.note, 500),
    sid: /^[A-Za-z0-9_-]{8,40}$/.test(sid) ? sid : '', page: str(b.page, 200), src: str(b.src, 20).replace(/[^A-Za-z0-9_-]/g, ''), items, sub, ship, total: sub + ship
  };
}
const vnd = n => n.toLocaleString('vi-VN') + 'đ';
function cartText(d) {
  if (!d.items.length) return '(chưa chọn sản phẩm)';
  return d.items.map(i => `• [${i.code}] ${i.product} – ${i.variant}${i.color ? ', ' + i.color : ''}, ${i.size} × ${i.qty} = ${vnd(i.price * i.qty)}`).join('\n') +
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

async function orderBody(env, d, abandoned, note) {
  let map = {};
  try { map = env.VARIATIONS ? JSON.parse(env.VARIATIONS) : {}; } catch (e) {}
  // Mẫu mã thật trong kho POS: landing gửi variation_id (parts) cho mỗi món, Worker kiểm tra lại với POS.
  const ids = [...new Set(d.items.flatMap(i => i.parts))];
  const pv = {};
  if (ids.length) {
    try {
      const q = ids.map(id => 'variation_ids[]=' + encodeURIComponent(id)).join('&');
      const list = await pos(env, 'GET', `/products/variations?${q}&page_size=100`);
      (Array.isArray(list) ? list : []).forEach(v => { if (ids.includes(v.id)) pv[v.id] = v; });
    } catch (e) {}
  }
  const items = []; let allOk = true, discount = 0;
  for (const i of d.items) {
    if (i.parts.length && i.parts.every(id => pv[id])) {
      const sum = i.parts.reduce((s, id) => s + (Number(pv[id].retail_price) || 0), 0);
      i.parts.forEach(id => items.push({ variation_id: id, product_id: pv[id].product_id, quantity: i.qty }));
      // Combo (ví dụ "Cả set" = áo + váy) rẻ hơn mua lẻ → phần chênh thành giảm giá (tối đa 25%)
      const diff = (sum - i.price) * i.qty;
      if (diff > 0 && diff <= sum * i.qty * 0.25) discount += diff;
      continue;
    }
    const vid = map[i.code + '|' + i.varId + '|' + i.size] || map[i.code + '|' + i.varId];
    if (vid) items.push({ variation_id: vid, quantity: i.qty }); else allOk = false;
  }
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
  // Chỉ gửi items khi mọi món đều nối được sang mẫu mã Pancake, tránh đơn thiếu món (thiếu thì chỉ ghi chú).
  if (allOk && items.length) { body.items = items; if (discount) body.total_discount = discount; }
  const src = await orderSource(env, d.src, d.page);
  if (src) { body.order_sources = String(src.parent); body.account = src.account; body.account_name = src.name; }
  if (abandoned) body.is_webcake_abandoned_cart = true;              // giống đơn nháp Webcake
  if (abandoned) { const t = await draftTag(env); if (t) body.tags = [t]; }
  return body;
}

/* ---------- Nguồn đơn: nguồn con (mỗi mã trang 1 nguồn) dưới nguồn cha SOURCE_PARENT ---------- */
const srcCache = {};
// Pancake hiện tên trang ở cột "Nguồn đơn" bằng cách so account của đơn với custom_id của nguồn con
// (nguồn Webcake tạo có custom_id = mã trang Webcake). Vì vậy nguồn mình tạo cũng phải có custom_id.
async function orderSource(env, code, page) {
  if (!env.SOURCE_PARENT || !code) return null;
  const name = (env.SOURCE_FORMAT || '{code}-LP').replace('{code}', code.toUpperCase());
  if (srcCache[name]) return srcCache[name];
  try {
    const list = await pos(env, 'GET', '/order_source');
    let s = (Array.isArray(list) ? list : []).find(x => String(x.parent_id) === String(env.SOURCE_PARENT) && (x.name === name || x.alias_name === name) && x.custom_id);
    if (!s) {
      const link = String(page || '').replace(/\?[^#]*/, '');
      s = await pos(env, 'POST', '/order_source', { order_sources: {
        name, parent_id: Number(env.SOURCE_PARENT) || env.SOURCE_PARENT, custom_id: crypto.randomUUID(), link: link || null } });
    }
    return (srcCache[name] = { parent: env.SOURCE_PARENT, account: String(s.custom_id || s.id), name });
  } catch (e) { return null; }                                   // lỗi nguồn đơn không được chặn đơn
}

/* ---------- Thẻ cho đơn nháp (mặc định thẻ "Draft form" giống Webcake) ---------- */
let tagCache;
async function draftTag(env) {
  const want = env.DRAFT_TAG || 'Draft form';
  if (tagCache !== undefined) return tagCache;
  try {
    const list = await pos(env, 'GET', '/orders/tags');
    const t = (Array.isArray(list) ? list : []).find(x => String(x.name).toLowerCase() === want.toLowerCase());
    tagCache = t ? { id: t.id, name: t.name } : null;
  } catch (e) { tagCache = null; }
  return tagCache;
}

/* ---------- /nguon: xem nguồn đơn của shop + nguồn của 1 đơn có sẵn (để biết SOURCE_PARENT) ---------- */
async function sources(env, orderId, names) {
  if (!env.PANCAKE_API_KEY || !env.SHOP_ID) return { ok: false, error: 'Chưa cài PANCAKE_API_KEY / SHOP_ID' };
  const out = { ok: true, source_parent_dang_cai: env.SOURCE_PARENT || '(chưa cài)' };
  if (orderId && /^\d{1,12}$/.test(orderId)) {
    try {
      const o = await pos(env, 'GET', `/orders/${orderId}`);
      out.don = { id: o.id, order_sources: o.order_sources, order_sources_name: o.order_sources_name, account: o.account, account_name: o.account_name,
        page_id: o.page_id, ads_source: o.ads_source, link: o.link, tags: (o.tags || []).map(t => t.name || t),
        khac: Object.fromEntries(Object.entries(o).filter(([k]) => /source|account|page|webcake|landing|form|utm|marketer|campaign|ad_id|post_id/i.test(k))) };
    } catch (e) { out.don = 'Không đọc được đơn: ' + e.message; }
  }
  try {
    const list = await pos(env, 'GET', '/order_source');
    const arr = Array.isArray(list) ? list : [];
    // ?ten=TT033,TT037-LANDING → in đầy đủ thông tin của tối đa 3 nguồn đó (để so sánh)
    const want = (names || '').split(',').map(x => x.trim()).filter(Boolean).slice(0, 3);
    if (want.length) out.chi_tiet = arr.filter(x => want.includes(x.name) || want.includes(x.alias_name));
    out.nguon = arr.map(x => ({ id: x.id, name: x.alias_name || x.name, parent_id: x.parent_id }));
  } catch (e) { out.nguon = 'Không đọc được danh sách nguồn: ' + e.message; }
  return out;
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

async function saveDraft(env, d) {
  const DB = await db(env);
  if (!DB || !d.sid) return { ok: true, luu: false };          // chưa cài D1 → bỏ qua nháp, đơn thật vẫn chạy
  // Chỉ lưu vào D1, không bao giờ sửa đơn nháp đã có trong Pancake.
  // Đã có đơn nháp mà khách sửa tiếp → bắt đầu chờ lại; bỏ dở quá hạn lần nữa thì tạo thêm 1 đơn nháp MỚI.
  await DB.prepare(`INSERT INTO drafts (sid, data, updated_at, state) VALUES (?, ?, ?, 'pending')
    ON CONFLICT(sid) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at,
      state = CASE WHEN drafts.state = 'creating' THEN 'creating' ELSE 'pending' END,
      pancake_id = CASE WHEN drafts.state = 'creating' THEN drafts.pancake_id ELSE NULL END`).bind(d.sid, JSON.stringify(d), Date.now()).run();
  return { ok: true, luu: true };
}

async function createDueDrafts(env) {
  const DB = await db(env);
  if (!DB || !env.PANCAKE_API_KEY || !env.SHOP_ID) return;
  const now = Date.now();
  // phần "creating" bị kẹt (lỗi giữa chừng) quá 10 phút thì cho thử lại
  await DB.prepare("UPDATE drafts SET state = 'pending' WHERE state = 'creating' AND updated_at < ?").bind(now - (minutes(env) + 10) * 60000).run();
  const due = await DB.prepare("SELECT sid, data, updated_at FROM drafts WHERE state = 'pending' AND updated_at < ? LIMIT 20").bind(now - minutes(env) * 60000).all();
  for (const r of due.results || []) {
    const claim = await DB.prepare("UPDATE drafts SET state = 'creating' WHERE sid = ? AND state = 'pending'").bind(r.sid).run();
    if (!claim.meta || claim.meta.changes !== 1) continue;      // khách vừa đặt thật / đã có lượt khác xử lý
    try {
      const d = JSON.parse(r.data);
      const o = await pos(env, 'POST', '/orders', await orderBody(env, d, true, draftNote(d)));
      // nếu khách vừa đặt thật đúng lúc này thì dòng chờ đã bị xoá → câu lệnh không đổi gì, đơn nháp để nhân viên tự xử lý
      const st = await DB.prepare("UPDATE drafts SET state = 'created', pancake_id = ? WHERE sid = ? AND state = 'creating' AND updated_at = ?").bind(String(o.id), r.sid, r.updated_at).run();
      // khách sửa thêm đúng lúc đang tạo nháp → phần sửa mới bắt đầu chờ lại (có thể thành 1 đơn nháp mới)
      if (!st.meta || st.meta.changes !== 1) await DB.prepare("UPDATE drafts SET state = 'pending', pancake_id = NULL WHERE sid = ? AND state = 'creating'").bind(r.sid).run();
    } catch (e) {
      await DB.prepare("UPDATE drafts SET state = 'pending' WHERE sid = ? AND state = 'creating'").bind(r.sid).run();
    }
  }
  // dọn: đơn nháp đã tạo quá 30 ngày
  await DB.prepare("DELETE FROM drafts WHERE state = 'created' AND updated_at < ?").bind(now - 30 * 86400000).run();
}

async function placeOrder(env, d) {
  // Đơn thật luôn là đơn mới, tách riêng với đơn nháp (nhân viên tự đối chiếu).
  // Xoá phần chờ của khách: chưa quá hạn thì sẽ KHÔNG có đơn nháp; đã có đơn nháp thì giữ nguyên đơn đó.
  const DB = await db(env);
  if (DB && d.sid) await DB.prepare('DELETE FROM drafts WHERE sid = ?').bind(d.sid).run();
  const note = `${cartText(d)}${d.note ? '\nKhách ghi chú: ' + d.note : ''}${d.page ? '\nTừ trang: ' + d.page : ''}`;
  const o = await pos(env, 'POST', '/orders', await orderBody(env, d, false, note));
  return { ok: true, order_id: String(o.id), total: d.total };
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

/* ---------- /san-pham: tra mẫu mã trong kho Pancake POS ---------- */
async function products(env, q) {
  if (!env.PANCAKE_API_KEY || !env.SHOP_ID) return { ok: false, error: 'Chưa cài PANCAKE_API_KEY / SHOP_ID' };
  q = str(q, 60);
  if (!q) return { ok: false, error: 'Thêm ?tim=<mã hoặc tên sản phẩm>, ví dụ ?tim=TT033' };
  const list = await pos(env, 'GET', `/products/variations?search=${encodeURIComponent(q)}&page_size=100`);
  const rows = (Array.isArray(list) ? list : []).map(v => ({
    variation_id: v.id,
    ma_mau_ma: v.display_id || '',
    ma_sp: v.product && v.product.display_id || '',
    ten_sp: v.product && v.product.name || '',
    thuoc_tinh: (v.fields || []).map(f => `${f.name}: ${f.value}`).join(' · '),
    gia: v.retail_price, ton: v.remain_quantity,
    ma_vach: v.barcode || '', an: !!(v.is_hidden || v.is_locked)
  }));
  return { ok: true, tu_khoa: q, so_mau_ma: rows.length, mau_ma: rows };
}
function productsHtml(r, q) {
  const e = x => String(x == null ? '' : x).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const body = !r.ok ? `<p style="color:#b00020">${e(r.error)}</p>` : !r.mau_ma.length ? '<p>Không tìm thấy mẫu mã nào.</p>' :
    `<p>${r.so_mau_ma} mẫu mã khớp “${e(q)}”</p><table><tr><th>#</th><th>Sản phẩm</th><th>Mã SP</th><th>Mã mẫu mã</th><th>Thuộc tính</th><th>Giá bán</th><th>Tồn</th><th>Mã vạch</th><th>variation_id</th></tr>` +
    r.mau_ma.map((v, i) => `<tr${v.an ? ' class="off"' : ''}><td>${i + 1}</td><td>${e(v.ten_sp)}</td><td>${e(v.ma_sp)}</td><td>${e(v.ma_mau_ma)}</td><td>${e(v.thuoc_tinh)}</td><td class="n">${e((v.gia || 0).toLocaleString('vi-VN'))}</td><td class="n">${e(v.ton)}</td><td>${e(v.ma_vach)}</td><td class="id">${e(v.variation_id)}</td></tr>`).join('') + '</table>';
  return `<!doctype html><html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Kho POS – ${e(q)}</title>
<style>body{font:14px system-ui,sans-serif;margin:16px;color:#222}table{border-collapse:collapse;width:100%}th,td{border:1px solid #ddd;padding:6px 8px;text-align:left;vertical-align:top}th{background:#f5f5f5}.n{text-align:right}.id{font:11px monospace;color:#777}.off{opacity:.45}form{margin-bottom:12px}input{padding:6px;font-size:14px}</style></head>
<body><h2>Mẫu mã trong kho Pancake POS</h2><form><input name="tim" value="${e(q)}" placeholder="Mã hoặc tên SP"> <button>Tìm</button></form>${body}</body></html>`;
}

/* ---------- /kho?sp=TT033,TT018-Q: mẫu mã đang bán của từng mã SP (landing dùng để hiện màu/size và lấy variation_id) ---------- */
const stockCache = {};
async function stock(env, sps) {
  if (!env.PANCAKE_API_KEY || !env.SHOP_ID) return { ok: false, error: 'Chưa cài PANCAKE_API_KEY / SHOP_ID' };
  const out = {};
  for (const sp of sps.split(',').map(x => str(x, 30).toUpperCase()).filter(Boolean).slice(0, 6)) {
    const c = stockCache[sp];
    if (c && Date.now() - c.at < 5 * 60000) { out[sp] = c.data; continue; }
    const list = await pos(env, 'GET', `/products/variations?search=${encodeURIComponent(sp)}&page_size=100`);
    const data = (Array.isArray(list) ? list : [])
      .filter(v => v.product && String(v.product.display_id || '').toUpperCase() === sp && !v.is_hidden && !v.is_locked)
      .map(v => ({ id: v.id, gia: v.retail_price, ton: v.remain_quantity,
        attrs: Object.fromEntries((v.fields || []).map(f => [String(f.name).trim().toUpperCase(), String(f.value).trim()])) }));
    stockCache[sp] = { at: Date.now(), data };
    out[sp] = data;
  }
  return { ok: true, sp: out };
}
