/**
 * Cloudflare Worker – nhận đơn từ landing page ngoài và đẩy vào Pancake POS.
 *
 * Cài đặt trong Cloudflare (Workers → worker này → Settings → Variables and Secrets):
 *   PANCAKE_API_KEY  (Secret)   API key của shop trong Pancake POS (Cấu hình → Ứng dụng → Webhook/API → API Key)
 *   SHOP_ID          (Text)     mã shop – mở https://<worker>/kiem-tra để xem nếu chưa biết
 *   ALLOWED_ORIGINS  (Text)     các tên miền landing được phép gửi, cách nhau dấu phẩy,
 *                               ví dụ: https://vietanh9xnd.github.io,https://www.thanhthoclothing.top
 *   VARIATIONS       (Text, tuỳ chọn) JSON nối sản phẩm landing → mẫu mã Pancake, ví dụ
 *                               {"TT037|ao":"<variation_id>","TT037|set":"<variation_id>"}
 *                               Chưa có thì đơn vẫn tạo, sản phẩm ghi trong phần ghi chú.
 *
 * Đường dẫn:
 *   POST /nhap     lưu / cập nhật đơn nháp (khách chưa bấm xác nhận)
 *   POST /dat-hang tạo đơn thật (luôn là đơn mới), ghi chú chéo với đơn nháp nếu có
 *   GET  /kiem-tra kiểm tra API key + SHOP_ID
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
  }
};

/* ---------- dữ liệu từ landing: cắt gọn, tính lại tiền ---------- */
function str(v, max) { return String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max); }
function clean(b) {
  if (!b || typeof b !== 'object') return null;
  let phone = str(b.phone_number, 20).replace(/[\s.\-]/g, '');
  phone = phone.replace(/^\+?84/, '0');
  const items = (Array.isArray(b.items) ? b.items : []).slice(0, 30).map(i => ({
    code: str(i.code, 20), varId: str(i.varId, 30), product: str(i.product, 120), variant: str(i.variant, 80),
    size: str(i.size, 40), qty: Math.max(1, Math.min(10, parseInt(i.qty, 10) || 1)),
    price: Math.max(0, Math.min(50000000, parseInt(i.price, 10) || 0)), free: !!i.free
  })).filter(i => i.product);
  const sub = items.reduce((s, i) => s + i.price * i.qty, 0);
  const ship = !items.length || sub >= FREE_SHIP_MIN || items.some(i => i.free) ? 0 : SHIP_FEE;
  return {
    name: str(b.full_name, 80), phone, address: str(b.address, 300), note: str(b.note, 500),
    draftId: str(b.draft_id, 40), page: str(b.page, 200), items, sub, ship, total: sub + ship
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

async function saveDraft(env, d) {
  const note = `${TAG_DRAFT}\n${cartText(d)}${d.note ? '\nKhách ghi chú: ' + d.note : ''}${d.page ? '\nTừ trang: ' + d.page : ''}`;
  const body = orderBody(env, d, true, note);
  if (d.draftId) {
    try {
      const o = await pos(env, 'GET', `/orders/${encodeURIComponent(d.draftId)}`);
      // Đơn nháp còn nguyên (trạng thái Mới, chưa ai đổi) thì cập nhật; nhân viên đã xử lý / huỷ thì tạo nháp mới.
      if (o && Number(o.status) === 0 && String(o.note || '').startsWith(TAG_DRAFT)) {
        await pos(env, 'PUT', `/orders/${encodeURIComponent(d.draftId)}`, body);
        return { ok: true, draft_id: d.draftId, updated: true };
      }
    } catch (e) { if (e.status && e.status >= 500) throw e; }
  }
  const o = await pos(env, 'POST', '/orders', body);
  return { ok: true, draft_id: String(o.id), updated: false };
}

async function placeOrder(env, d) {
  const note = `${cartText(d)}${d.note ? '\nKhách ghi chú: ' + d.note : ''}${d.draftId ? '\n(Khách có đơn nháp trước: #' + d.draftId + ')' : ''}${d.page ? '\nTừ trang: ' + d.page : ''}`;
  const o = await pos(env, 'POST', '/orders', orderBody(env, d, false, note));
  const id = String(o.id);
  if (d.draftId) {
    // Ghi chú vào đơn nháp để nhân viên không gọi lại; lỗi ở bước này không ảnh hưởng đơn thật.
    try {
      const old = await pos(env, 'GET', `/orders/${encodeURIComponent(d.draftId)}`);
      await pos(env, 'PUT', `/orders/${encodeURIComponent(d.draftId)}`,
        { note: `>>> KHÁCH ĐÃ ĐẶT THẬT: ĐƠN #${id} <<<\n` + String(old.note || '') });
    } catch (e) {}
  }
  return { ok: true, order_id: id, total: d.total };
}

async function check(env) {
  if (!env.PANCAKE_API_KEY) return { ok: false, error: 'Chưa cài PANCAKE_API_KEY' };
  const r = await fetch(`${API}/shops?api_key=${encodeURIComponent(env.PANCAKE_API_KEY)}`);
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.success === false) return { ok: false, error: 'API key sai hoặc bị chặn: ' + (j.message || r.status) };
  const shops = (j.shops || j.data || []).map(s => ({ id: s.id, name: s.name }));
  const match = shops.some(s => String(s.id) === String(env.SHOP_ID));
  // Chỉ liệt kê shop khi SHOP_ID chưa đúng (để người cài tìm mã); cài xong thì không lộ danh sách ra ngoài.
  return match ? { ok: true, shop_id: env.SHOP_ID, ket_qua: 'API key và SHOP_ID đều đúng' }
    : { ok: false, ket_qua: 'SHOP_ID chưa cài hoặc sai – chọn id bên dưới', shop_id_dang_cai: env.SHOP_ID || '(chưa cài)', shops };
}
