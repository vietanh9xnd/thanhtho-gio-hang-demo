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
 *   ADMIN_TOKEN      (Secret) mật khẩu cho các trang tra cứu /kiem-tra, /san-pham, /nguon (thêm ?key=<mật khẩu>).
 *                              Chưa cài thì các trang này bị tắt.
 *   CATALOG_URL      (Text, tuỳ chọn) link landing để Worker đọc bảng giá (khối <script id="san-pham">),
 *                              mặc định là landing trên GitHub Pages
 *   RATE_ORDERS      (Text, tuỳ chọn) số đơn thật tối đa mỗi IP mỗi giờ, mặc định 10
 *   RATE_SESSIONS    (Text, tuỳ chọn) số khách điền dở (phiên) tối đa mỗi IP mỗi giờ, mặc định 10
 *   EDIT_SECRET      (Secret, tuỳ chọn) khoá ký "mã sửa đơn"; chưa cài thì dùng PANCAKE_API_KEY
 *  Bindings:  D1 database, tên biến DB   (giữ thông tin khách điền dở trong lúc chờ)
 *  Trigger events: Cron "* * * * *"      (mỗi phút kiểm tra ai đã quá hạn để tạo đơn nháp)
 *
 * Cách chạy:
 *   Khách điền form (SĐT hợp lệ) → POST /nhap: chỉ LƯU vào D1, chưa đụng Pancake.
 *   Khách bấm xác nhận            → POST /dat-hang: tạo đơn thật; phần lưu nháp bị xoá → không có đơn nháp.
 *   Quá DRAFT_MINUTES từ lần sửa cuối mà chưa xác nhận → lịch mỗi phút tạo ĐƠN NHÁP trong Pancake.
 *   Đơn nháp đã tạo thì KHÔNG bao giờ bị sửa. Khách sửa tiếp rồi lại bỏ dở quá hạn → tạo thêm đơn nháp mới.
 *   Khách đặt thật sau khi đã có đơn nháp → tạo đơn thật mới, đơn nháp giữ nguyên (tách riêng, nhân viên tự xử lý).
 *   Đặt xong, Worker trả kèm "mã sửa" (ký bằng EDIT_SECRET, chưa cài thì dùng PANCAKE_API_KEY).
 *   POST /sua-don (trong 5 phút sau khi đặt, đơn còn trạng thái Mới): khách sửa thông tin + sản phẩm → cập nhật đúng đơn đó,
 *   tính lại tiền theo bảng giá; đọc lại đơn để kiểm tra, sản phẩm không khớp thì ghi cảnh báo vào ghi chú cho nhân viên.
 *   GET /kho?sp=TT033,TT018-Q: mẫu mã đang bán (màu/size/variation_id) cho landing – chỉ mã có trong bảng giá.
 *   Trang tra cứu (cần ?key=<ADMIN_TOKEN>):
 *   GET /kiem-tra?key=…: kiểm tra API key, SHOP_ID, D1, bảng giá.
 *   GET /san-pham?tim=TT033&key=…: xem các mẫu mã trong kho POS khớp từ khoá (mã, tên, thuộc tính, giá, tồn).
 *   GET /nguon?don=9754&key=…: xem nguồn đơn của shop và của đơn 9754 (để điền SOURCE_PARENT).
 *
 * An toàn:
 *   - Giá, tên, miễn ship luôn lấy từ bảng giá của landing (CATALOG_URL), KHÔNG tin giá trình duyệt gửi lên.
 *   - Mẫu mã POS khách chọn phải đúng mã SP đã nối trong "pos" của phân loại đó.
 *   - Mỗi IP chỉ được gửi số đơn / số phiên giới hạn mỗi giờ (cần D1).
 */

const API = 'https://pos.pages.fm/api/v1';
const CATALOG_DEFAULT = 'https://vietanh9xnd.github.io/thanhtho-gio-hang-demo/landing-ngoai/';
const FREE_SHIP_MIN = 800000, SHIP_FEE = 20000;
const PHONE_RE = /^0(3[2-9]|5[25689]|7[06-9]|8[1-9]|9[0-46-9])\d{7}$/;
const TAG_DRAFT = '[ĐƠN NHÁP – KHÁCH CHƯA BẤM ĐẶT HÀNG]';
const EDIT_MS = 5 * 60000, EDIT_GRACE = 60000;                    // khách sửa đơn trong 5 phút (+1 phút bù lệch giờ máy)

export default {
  async fetch(req, env, ctx) {
    const later = p => { if (ctx && ctx.waitUntil) ctx.waitUntil(p); };   // việc chạy nền sau khi đã trả lời khách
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
      if (url.pathname === '/kho' && req.method === 'GET') return reply(await stock(env, url.searchParams.get('sp') || ''));
      if (['/kiem-tra', '/san-pham', '/nguon', '/don', '/thu-giam'].includes(url.pathname)) {
        if (!env.ADMIN_TOKEN) return reply({ ok: false, error: 'Trang tra cứu đang tắt. Cài biến ADMIN_TOKEN (Secret) rồi mở lại với ?key=<mật khẩu>' }, 403);
        if (!sameText(url.searchParams.get('key') || '', env.ADMIN_TOKEN)) return reply({ ok: false, error: 'Sai hoặc thiếu ?key=' }, 403);
      }
      if (url.pathname === '/kiem-tra' && req.method === 'GET') return reply(await check(env));
      if (url.pathname === '/san-pham' && req.method === 'GET') {
        const r = await products(env, url.searchParams.get('tim') || '');
        if (url.searchParams.get('json')) return reply(r);
        return new Response(productsHtml(r, url.searchParams.get('tim') || ''), { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
      }
      if (url.pathname === '/nguon' && req.method === 'GET') return reply(await sources(env, url.searchParams.get('don'), url.searchParams.get('ten')));
      if (url.pathname === '/thu-giam' && req.method === 'GET') return reply(await probeDiscount(env, url.searchParams.get('id'), url.searchParams.get('tien')));
      if (url.pathname === '/don' && req.method === 'GET') return reply(await orderMoney(env, url.searchParams.get('id')));
      if (req.method !== 'POST' || !['/nhap', '/dat-hang', '/sua-don'].includes(url.pathname)) return reply({ ok: false, error: 'Không có đường dẫn này' }, 404);
      if (!okOrigin) return reply({ ok: false, error: 'Tên miền chưa được phép (ALLOWED_ORIGINS)' }, 403);
      if (!env.PANCAKE_API_KEY || !env.SHOP_ID) return reply({ ok: false, error: 'Worker chưa cài PANCAKE_API_KEY / SHOP_ID' }, 500);

      const raw = await req.json().catch(() => null);
      const d = clean(raw);
      if (!d) return reply({ ok: false, error: 'Dữ liệu không hợp lệ' }, 400);
      if (!PHONE_RE.test(d.phone)) return reply({ ok: false, error: 'Số điện thoại không hợp lệ' }, 400);
      const bad = await applyCatalog(env, d);
      if (bad) return reply({ ok: false, error: bad }, 400);

      const ip = req.headers.get('CF-Connecting-IP') || '';
      if (url.pathname === '/nhap') {
        if (!(await allow(env, ip, 'phien', d.sid, limit(env.RATE_SESSIONS))))
          return reply({ ok: true, luu: false });                       // quá giới hạn: lặng lẽ bỏ qua nháp
        return reply(await saveDraft(env, d));
      }
      if (!d.name || d.name.length < 2 || !d.address || d.address.length < 5 || !d.items.length)
        return reply({ ok: false, error: 'Thiếu họ tên, địa chỉ hoặc sản phẩm' }, 400);
      if (url.pathname === '/sua-don') {
        if (!(await allow(env, ip, 'sua', crypto.randomUUID(), limit(env.RATE_ORDERS) * 3)))
          return reply({ ok: false, error: 'Bạn đã sửa đơn nhiều lần. Vui lòng nhắn tin cho shop để được hỗ trợ' }, 429);
        return reply(await editOrder(env, d, raw, later));
      }
      if (!(await allow(env, ip, 'don', crypto.randomUUID(), limit(env.RATE_ORDERS))))
        return reply({ ok: false, error: 'Bạn đã đặt nhiều đơn trong 1 giờ. Vui lòng nhắn tin cho shop để được hỗ trợ' }, 429);
      return reply(await placeOrder(env, d, later));
    } catch (e) {
      return reply({ ok: false, error: String(e && e.message || e) }, 502);
    }
  },

  // Lịch chạy mỗi phút (Cron Trigger)
  async scheduled(event, env, ctx) {
    ctx.waitUntil(Promise.all([createDueDrafts(env).catch(() => {}), processMoves(env).catch(() => {})]));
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
  })).filter(i => i.code);
  const sid = str(b.session, 40);
  return {
    name: str(b.full_name, 80), phone, address: str(b.address, 300), note: str(b.note, 500),
    sid: /^[A-Za-z0-9_-]{8,40}$/.test(sid) ? sid : '', page: str(b.page, 200), src: str(b.src, 20).replace(/[^A-Za-z0-9_-]/g, '').toUpperCase(),
    items, sub: 0, ship: 0, total: 0
  };
}
function totalsOf(d, cat) {
  d.sub = d.items.reduce((s, i) => s + i.price * i.qty, 0);
  // Mua lẻ áo + váy cùng mã (kể cả khác size/màu) → tính giá "Cả set" (giống landing)
  d.combo = 0; d.comboN = 0;
  if (cat) for (const code of new Set(d.items.map(i => i.code))) {
    const vs = cat[code] && cat[code].vars || [], f = id => vs.find(v => v.id === id);
    const ao = f('ao'), vay = f('vay'), set = f('set');
    if (!ao || !vay || !set || !(set.p < ao.p + vay.p)) continue;
    const q = id => d.items.filter(i => i.code === code && i.varId === id).reduce((s, i) => s + i.qty, 0);
    const n = Math.min(q('ao'), q('vay'));
    d.combo += n * (ao.p + vay.p - set.p); d.comboN += n;
  }
  const after = d.sub - d.combo;
  d.ship = !d.items.length || after >= FREE_SHIP_MIN || d.items.some(i => i.free) || d.comboN > 0 ? 0 : SHIP_FEE;
  d.total = after + d.ship;
}

/* ---------- Bảng giá: đọc từ khối <script id="san-pham"> của landing (nguồn duy nhất, chủ shop sửa trên GitHub) ---------- */
let catalogCache = null;
async function catalog(env) {
  if (catalogCache && Date.now() - catalogCache.at < 5 * 60000) return catalogCache.data;
  try {
    const r = await fetch(env.CATALOG_URL || CATALOG_DEFAULT, { cf: { cacheTtl: 60 } });
    const html = await r.text();
    const m = r.ok && html.match(/<script[^>]*id=["']san-pham["'][^>]*>([\s\S]*?)<\/script>/i);
    const data = m && JSON.parse(m[1]);
    if (data && typeof data === 'object' && Object.keys(data).length) { catalogCache = { at: Date.now(), data }; return data; }
  } catch (e) {}
  return catalogCache ? catalogCache.data : null;                   // lỗi mạng: dùng bản cũ nếu có
}
// Thay tên / giá / miễn ship bằng dữ liệu trong bảng giá. Trả về câu báo lỗi nếu có món không hợp lệ.
async function applyCatalog(env, d) {
  const cat = await catalog(env);
  if (!cat) {                                                         // không đọc được bảng giá: vẫn nhận đơn nhưng đánh dấu
    d.unverified = true;
    d.items.forEach(i => { i.parts = []; i.product = i.product || i.code; });
    totalsOf(d);
    return '';
  }
  for (const i of d.items) {
    const p = cat[i.code], v = p && (p.vars || []).find(x => x.id === i.varId);
    if (!v) return 'Sản phẩm ' + i.code + ' không còn bán. Bạn tải lại trang giúp shop nhé';
    i.product = str(p.name, 120); i.variant = str(v.n, 80);
    i.price = Math.max(0, parseInt(v.p, 10) || 0); i.free = !!v.free;
    i.pos = (p.pos && p.pos[i.varId] || []).map(x => String(x).toUpperCase());
    if (i.parts.length !== i.pos.length) i.parts = [];                // phải đủ đúng số món đã nối
  }
  if (d.src && !cat[d.src]) d.src = '';                               // nguồn đơn chỉ theo mã có thật
  totalsOf(d, cat);
  return '';
}

/* ---------- Giới hạn mỗi IP (bảng hits trong D1) ---------- */
const limit = v => Math.max(1, parseInt(v, 10) || 10);
async function allow(env, ip, kind, key, max) {
  const DB = await db(env);
  if (!DB || !ip) return true;
  const since = Date.now() - 3600000;
  const seen = await DB.prepare('SELECT 1 FROM hits WHERE ip = ? AND kind = ? AND k = ? AND at > ?').bind(ip, kind, key, since).first();
  if (seen) return true;                                              // cùng phiên gửi lại: không tính thêm
  const c = await DB.prepare('SELECT COUNT(*) n FROM hits WHERE ip = ? AND kind = ? AND at > ?').bind(ip, kind, since).first();
  if (c && c.n >= max) return false;
  await DB.prepare('INSERT INTO hits (ip, kind, k, at) VALUES (?, ?, ?, ?)').bind(ip, kind, key, Date.now()).run();
  return true;
}
function sameText(a, b) {
  a = String(a); b = String(b);
  let x = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) x |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return x === 0;
}
const vnd = n => n.toLocaleString('vi-VN') + 'đ';
// Tên dòng giống giỏ hàng: áo / váy lẻ → tên phân loại; Cả set → tên SP; loại khác → tên SP – phân loại
const lineName = i => i.varId === 'ao' || i.varId === 'vay' ? i.variant : i.varId === 'set' ? i.product : i.product + ' – ' + i.variant;
function cartText(d) {
  if (!d.items.length) return '(chưa chọn sản phẩm)';
  return d.items.map(i => `• ${lineName(i)}${i.color ? ' · ' + i.color : ''} · Size ${i.size} × ${i.qty} = ${vnd(i.price * i.qty)}` +
    ` (Mã SP: ${i.skus && i.skus.length ? i.skus.join(' + ') : i.code})`).join('\n') +
    `\nTạm tính: ${vnd(d.sub)}${d.combo ? ` · Giảm giá: -${vnd(d.combo)}` : ''} · Ship: ${d.ship ? vnd(d.ship) : 'miễn phí'} · Tổng COD: ${vnd(d.total)}`;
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
    // mỗi mẫu mã phải thuộc đúng mã SP POS đã nối cho phân loại này (theo thứ tự), còn bán
    const okParts = i.parts.length && i.parts.every((id, k) => pv[id] && !pv[id].is_hidden && !pv[id].is_locked &&
      String(pv[id].product && pv[id].product.display_id || '').toUpperCase() === (i.pos || [])[k]);
    if (okParts) {
      i.skus = i.parts.map(id => pv[id].display_id || '').filter(Boolean);
      const sum = i.parts.reduce((s, id) => s + (Number(pv[id].retail_price) || 0), 0);
      i.parts.forEach(id => items.push({ variation_id: id, product_id: pv[id].product_id, quantity: i.qty, _price: Number(pv[id].retail_price) || 0 }));
      // Combo (ví dụ "Cả set" = áo + váy) rẻ hơn mua lẻ → phần chênh thành giảm giá (tối đa 25%)
      const diff = (sum - i.price) * i.qty;
      if (diff > 0 && diff <= sum * i.qty * 0.25) discount += diff;
      continue;
    }
    const vid = map[i.code + '|' + i.varId + '|' + i.size] || map[i.code + '|' + i.varId];
    if (vid) items.push({ variation_id: vid, quantity: i.qty, _price: i.price }); else allOk = false;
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
    note: typeof note === 'function' ? note(d) : note             // ghi chú tạo sau khi đã có mã mẫu mã POS
  };
  // Chỉ gửi items khi mọi món đều nối được sang mẫu mã Pancake, tránh đơn thiếu món (thiếu thì chỉ ghi chú).
  discount += d.combo || 0;                                           // giảm giá set áo + váy mua lẻ
  // Giảm giá đặt ở ô "Giảm giá" của đơn – xem createOrder()
  if (allOk && items.length) {
    body.items = items.map(({ _price, ...it }) => it);
    if (discount > 0) Object.defineProperty(body, '_disc', { value: { want: discount, items }, enumerable: false });
  }
  const src = await orderSource(env, d.src, d.page);
  if (src) { body.order_sources = String(src.parent); body.account = src.account; body.account_name = src.name; }
  if (abandoned) body.is_webcake_abandoned_cart = true;              // giống đơn nháp Webcake
  if (abandoned) { const t = await draftTag(env); if (t) body.tags = [t]; }
  return body;
}

/* ---------- /don?id=9854: xem các trường tiền của 1 đơn (để biết ô "Giảm giá" lưu ở trường nào) ---------- */
async function orderMoney(env, id) {
  if (!/^\d{1,12}$/.test(id || '')) return { ok: false, error: 'Thêm ?id=<mã đơn>' };
  const o = await pos(env, 'GET', `/orders/${id}`);
  const money = /disc|total|price|money|surcharge|fee|cod|promo|voucher|coupon|amount|paid|prepaid|transfer|deduct|reduce|sale/i;
  const pick = x => Object.fromEntries(Object.entries(x || {}).filter(([k, v]) => money.test(k) && (v === null || typeof v !== 'object')));
  let chuyen = null;
  try { const DB = await db(env); const r = DB && await DB.prepare('SELECT state, tries, log FROM disc_moves WHERE id = ?').bind(String(id)).first();
    if (r) chuyen = { trang_thai: r.state, so_lan: r.tries, nhat_ky: JSON.parse(r.log || '[]') }; } catch (e) {}
  return { ok: true, id: o.id, chuyen_giam_gia: chuyen, don: pick(o), san_pham: (o.items || []).map(it => ({ ma: it.variation_info && it.variation_info.display_id, ...pick(it) })) };
}

/* ---------- /thu-giam?id=9854&tien=30000: thử các kiểu đặt ô "Giảm giá" trên 1 đơn TEST, báo kiểu nào POS nhận ---------- */
async function probeDiscount(env, id, tien) {
  if (!/^\d{1,12}$/.test(id || '')) return { ok: false, error: 'Thêm ?id=<mã đơn TEST>&tien=30000' };
  const want = Math.max(1000, Math.min(500000, parseInt(tien, 10) || 30000));
  const o = await pos(env, 'GET', `/orders/${id}`);
  if (!/TEST/i.test(o.bill_full_name || '')) return { ok: false, error: 'Chỉ thử trên đơn có tên khách chứa TEST' };
  const items = (o.items || []).map(it => ({ variation_id: it.variation_id, product_id: it.product_id, quantity: it.quantity, discount_each_product: 0 }));
  const r = await tryDiscount(env, id, want, items);
  return { ok: true, id, tien: want, truoc: Number(o.total_discount) || 0, cach_chay_duoc: r.way || 'KHÔNG kiểu nào', thu: r.log };
}

/* ---------- Tạo đơn + đặt ô "Giảm giá" của đơn ----------
   Tài liệu POS có 2 trường giảm giá cấp đơn (discount, total_discount) nhưng không nói ô "Giảm giá" dùng trường nào,
   và total_discount gửi lúc tạo đơn bị bỏ qua. Nên Worker thử lần lượt, đọc lại đơn để kiểm tra, rồi nhớ cách đã chạy:
     1. tạo đơn kèm discount            2. PUT total_discount            3. PUT discount
     4. (đường lui) giảm vào từng sản phẩm – cột "Khuyến mãi" – để tiền cần thu vẫn đúng */
const WAYS = {                                                        // các kiểu PUT đặt ô "Giảm giá" (trường total_discount của đơn)
  total: (want) => ({ total_discount: want }),
  total_items: (want, items) => ({ total_discount: want, items }),
  total_shop: (want, items, env) => ({ shop_id: Number(env.SHOP_ID), total_discount: want, is_discount_percent: false })
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
// Thử lần lượt các kiểu, đọc lại đơn (2 lần, phòng POS cập nhật chậm) để biết kiểu nào POS nhận
async function tryDiscount(env, id, want, items, only) {
  const log = [];
  const read = async () => Number((await pos(env, 'GET', `/orders/${id}`)).total_discount) || 0;
  for (const [way, make] of Object.entries(WAYS)) {
    if (only && only !== way) continue;
    try {
      await pos(env, 'PUT', `/orders/${id}`, make(want, items, env));
      let v = await read();
      if (v !== want) { await sleep(800); v = await read(); }
      log.push({ cach: way, total_discount_sau: v });
      if (v === want) return { way, log };
    } catch (e) { log.push({ cach: way, loi: e.message }); }
  }
  return { way: null, log };
}
// Tạo đơn: giảm giá chia vào từng món trước (cột "Khuyến mãi") → tiền cần thu đúng ngay từ đầu,
// rồi hẹn chuyển sang ô "Giảm giá" của đơn (queueMove).
async function createOrder(env, body, later) {
  const disc = body._disc;
  if (!disc) return pos(env, 'POST', '/orders', body);
  body.items = spread(disc.items, disc.want);
  // gửi kèm total_discount lúc tạo dù POS bỏ qua: thử thật 01/12, đơn tạo CÓ trường này (#9900) về sau PUT ô Giảm giá được,
  // đơn tạo KHÔNG có (#9906) thì PUT kiểu nào cũng bị bỏ qua. Nếu POS lại nhận cả 2 (giảm gấp đôi) thì moveOnce sửa ngay sau 4 giây.
  body.total_discount = disc.want;
  const o = await pos(env, 'POST', '/orders', body);
  await queueMove(env, o.id, disc, later);
  return o;
}
/* ---------- Chuyển giảm giá từ "Khuyến mãi" từng món sang ô "Giảm giá" (total_discount) của đơn ----------
   Thử thật 01/12: ngay sau khi tạo/sửa đơn POS bỏ qua total_discount (#9899–#9901, kể cả thử lại trong 20 giây),
   vài phút sau thì nhận (/thu-giam #9900). Nên: hẹn trong bảng D1 disc_moves, thử 1 lần sau 4 giây rồi lịch chạy mỗi phút
   thử tiếp (tối đa MOVE_TRIES lần, xen kẽ 2 kiểu PUT), ghi lại từng lần thử – xem bằng /don?id=.
   Không được thì giảm giá vẫn ở "Khuyến mãi", tiền cần thu vẫn đúng. Đơn đổi món / nhân viên đã xử lý thì dừng. */
const MOVE_TRIES = 12;
const keyOf = list => (list || []).map(it => it.variation_id + 'x' + (Number(it.quantity) || 0)).sort().join(',');
async function moveOnce(env, id, disc, k) {
  const want = disc.want, plain = disc.items.map(({ _price, ...it }) => ({ ...it, discount_each_product: 0 }));
  const read = async () => {
    const o = await pos(env, 'GET', `/orders/${id}`);
    return { same: keyOf(o.items) === keyOf(disc.items), status: Number(o.status), box: Number(o.total_discount) || 0,
      items: (o.items || []).reduce((s, it) => s + (Number(it.discount_each_product) || 0) * (Number(it.quantity) || 0), 0) };
  };
  const put = body => pos(env, 'PUT', `/orders/${id}`, body).then(() => '', e => e.message);
  let st = await read();
  if (!st.same) return { kq: 'dung', ly_do: 'đơn đã đổi món' };
  if (![0, 17].includes(st.status)) return { kq: 'dung', ly_do: 'trạng thái đơn ' + st.status };
  if (st.box === want && st.items === 0) return { kq: 'xong', ly_do: 'đã đúng sẵn' };
  const way = k % 2 ? 'total' : 'total_items';
  const r = { cach: way, loi: await put(way === 'total' ? { total_discount: want } : { total_discount: want, items: plain }) || undefined };
  await sleep(1500);
  st = await read(); r.o_giam_gia = st.box; r.km_mon = st.items;
  if (st.box === want && st.items > 0) {                              // ô đã nhận, món còn khuyến mãi → xoá khuyến mãi món
    await put({ total_discount: want, items: plain });
    await sleep(1500);
    st = await read(); r.sau_xoa_km = [st.box, st.items];
  }
  if (st.box === want && st.items === 0) return { kq: 'xong', ...r };
  if (st.box + st.items !== want) { await put({ items: spread(disc.items, want), total_discount: 0 }); r.tra_ve_mon = true; }
  return { kq: 'thu_lai', ...r };
}
async function runMove(env, DB, row) {
  let res;
  try { res = await moveOnce(env, row.id, JSON.parse(row.data), row.tries); } catch (e) { res = { kq: 'loi', loi: e.message }; }
  const log = JSON.parse(row.log || '[]'); log.push({ luc: vnTime(Date.now()), ...res });
  const tries = row.tries + 1;
  const state = res.kq === 'xong' ? 'done' : res.kq === 'dung' ? 'stopped' : tries >= MOVE_TRIES ? 'failed' : 'pending';
  // AND data = ?: khách vừa sửa đơn (hẹn mới thay hẹn cũ) thì lượt cũ không ghi đè
  await DB.prepare('UPDATE disc_moves SET tries = ?, state = ?, log = ? WHERE id = ? AND data = ?')
    .bind(tries, state, JSON.stringify(log.slice(-20)), row.id, row.data).run();
}
async function queueMove(env, id, disc, later) {
  const DB = await db(env).catch(() => null);
  const data = JSON.stringify({ want: disc.want, items: disc.items });
  if (DB) await DB.prepare(`INSERT INTO disc_moves (id, data, at, tries, state, log) VALUES (?, ?, ?, 0, 'pending', '[]')
    ON CONFLICT(id) DO UPDATE SET data = excluded.data, at = excluded.at, tries = 0, state = 'pending', log = '[]'`).bind(String(id), data, Date.now()).run();
  const job = (async () => {
    await sleep(4000);
    if (!DB) { for (let k = 0; k < 2; k++) if ((await moveOnce(env, String(id), JSON.parse(data), k)).kq !== 'thu_lai') return; return; }
    const row = await DB.prepare('SELECT * FROM disc_moves WHERE id = ?').bind(String(id)).first();
    if (row && row.state === 'pending' && row.data === data) await runMove(env, DB, row);
  })().catch(() => {});
  if (later) later(job); else await job;
}
async function processMoves(env) {
  const DB = await db(env);
  if (!DB || !env.PANCAKE_API_KEY) return;
  const rows = (await DB.prepare("SELECT * FROM disc_moves WHERE state = 'pending' AND at < ? LIMIT 10").bind(Date.now() - 20000).all()).results || [];
  for (const row of rows) await runMove(env, DB, row);
  await DB.prepare('DELETE FROM disc_moves WHERE at < ?').bind(Date.now() - 7 * 86400000).run();
}
// chia giảm giá vào từng sản phẩm (discount_each_product = giảm mỗi cái); dòng số lượng nhỏ trước cho số tròn
function spread(items, want) {
  let left = want;
  const out = items.map(({ _price, ...it }) => ({ ...it }));
  const order = items.map((it, k) => k).sort((a, b) => items[a].quantity - items[b].quantity || items[b]._price - items[a]._price);
  for (const k of order) {
    if (left <= 0) break;
    const each = Math.min(items[k]._price, Math.floor(left / items[k].quantity));
    if (each > 0) { out[k].discount_each_product = each; out[k].is_discount_percent = false; left -= each * items[k].quantity; }
  }
  return out;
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
const WARN = d => d.unverified ? '⚠ CHƯA KIỂM TRA ĐƯỢC GIÁ (Worker không đọc được bảng giá) – nhân viên đối chiếu giá trước khi gửi\n' : '';
const draftNote = d => `${TAG_DRAFT}\n${WARN(d)}${cartText(d)}${d.note ? '\nKhách ghi chú: ' + d.note : ''}${d.page ? '\nTừ trang: ' + d.page : ''}`;

/* ---------- D1: giữ thông tin khách điền dở ---------- */
let tableReady = false;
async function db(env) {
  if (!env.DB) return null;
  if (!tableReady) {
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS drafts (sid TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at INTEGER NOT NULL, state TEXT NOT NULL, pancake_id TEXT)').run();
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS hits (ip TEXT NOT NULL, kind TEXT NOT NULL, k TEXT NOT NULL, at INTEGER NOT NULL)').run();
    await env.DB.prepare('CREATE INDEX IF NOT EXISTS hits_ip ON hits (ip, kind, at)').run();
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS disc_moves (id TEXT PRIMARY KEY, data TEXT NOT NULL, at INTEGER NOT NULL, tries INTEGER NOT NULL, state TEXT NOT NULL, log TEXT)').run();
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
      const o = await createOrder(env, await orderBody(env, d, true, draftNote));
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
  await DB.prepare('DELETE FROM hits WHERE at < ?').bind(now - 2 * 3600000).run();
}

async function placeOrder(env, d, later) {
  // Đơn thật luôn là đơn mới, tách riêng với đơn nháp (nhân viên tự đối chiếu).
  // Xoá phần chờ của khách: chưa quá hạn thì sẽ KHÔNG có đơn nháp; đã có đơn nháp thì giữ nguyên đơn đó.
  const DB = await db(env);
  if (DB && d.sid) await DB.prepare('DELETE FROM drafts WHERE sid = ?').bind(d.sid).run();
  const note = () => `${WARN(d)}${cartText(d)}${d.note ? '\nKhách ghi chú: ' + d.note : ''}${d.page ? '\nTừ trang: ' + d.page : ''}`;
  const o = await createOrder(env, await orderBody(env, d, false, note), later);
  const ts = Date.now();
  return { ok: true, order_id: String(o.id), total: d.total, ts, sua: await signEdit(env, o.id, ts) };
}

/* ---------- Sửa đơn trong 5 phút sau khi đặt ---------- */
// "mã sửa" = HMAC(mã đơn | giờ đặt): chỉ máy đã đặt đơn mới có, không đoán được, hết hạn sau 5 phút
async function signEdit(env, id, ts) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(String(env.EDIT_SECRET || env.PANCAKE_API_KEY || '')),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`sua|${id}|${ts}`));
  return btoa(String.fromCharCode(...new Uint8Array(sig))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
const vnTime = t => new Date(t + 7 * 3600000).toISOString().slice(11, 16);
async function editOrder(env, d, raw, later) {
  const id = String(raw && raw.order_id || ''), ts = Number(raw && raw.ts) || 0, sig = String(raw && raw.sua || '');
  if (!/^\d{1,12}$/.test(id) || !ts || !sig) return { ok: false, error: 'Thiếu thông tin đơn cần sửa' };
  if (!sameText(sig, await signEdit(env, id, ts))) return { ok: false, error: 'Không sửa được đơn này. Bạn nhắn tin cho shop giúp nhé' };
  if (Date.now() - ts > EDIT_MS + EDIT_GRACE) return { ok: false, het_han: true, error: 'Đã quá 5 phút sau khi đặt. Bạn nhắn tin cho shop để sửa đơn nhé' };
  if (!d.name || d.name.length < 2 || !d.address || d.address.length < 5 || !d.items.length)
    return { ok: false, error: 'Thiếu họ tên, địa chỉ hoặc sản phẩm' };
  const old = await pos(env, 'GET', `/orders/${id}`);
  if (![0, 17].includes(Number(old.status)))                          // nhân viên đã xác nhận / xử lý → không cho khách tự sửa
    return { ok: false, het_han: true, error: 'Shop đã xác nhận đơn rồi. Bạn nhắn tin cho shop để sửa đơn nhé' };

  const note = () => `✏ KHÁCH ĐÃ SỬA ĐƠN lúc ${vnTime(Date.now())} (thông tin + sản phẩm bên dưới là bản mới nhất)\n` +
    `${WARN(d)}${cartText(d)}${d.note ? '\nKhách ghi chú: ' + d.note : ''}${d.page ? '\nTừ trang: ' + d.page : ''}`;
  const body = await orderBody(env, d, false, note);
  ['is_abandoned_order', 'status', 'order_sources', 'account', 'account_name', 'tags', 'is_webcake_abandoned_cart'].forEach(k => delete body[k]);
  if (!body.items) return { ok: false, error: 'Chưa sửa được sản phẩm (shop chưa nối mẫu mã). Bạn nhắn tin cho shop giúp nhé' };
  // thay sản phẩm + thông tin; giảm giá chia vào từng món trước (tiền đúng ngay), chuyển sang ô "Giảm giá" chạy nền
  const disc = body._disc;
  body.items = disc ? spread(disc.items, disc.want) : body.items.map(it => ({ ...it, discount_each_product: 0 }));
  body.total_discount = disc ? disc.want : 0;                        // xem ghi chú ở createOrder
  await pos(env, 'PUT', `/orders/${id}`, body);

  // đọc lại: sản phẩm phải khớp (tài liệu POS không nói PUT items thay hết hay cộng thêm)
  await sleep(1000);
  const now = await pos(env, 'GET', `/orders/${id}`);
  const count = list => (list || []).reduce((m, it) => (m[it.variation_id] = (m[it.variation_id] || 0) + (Number(it.quantity) || 0), m), {});
  const a = count(body.items), b = count(now.items);
  const itemsOk = Object.keys(a).length === Object.keys(b).length && Object.keys(a).every(k => a[k] === b[k]);
  if (!itemsOk) {
    await pos(env, 'PUT', `/orders/${id}`, { note: '⚠ KHÁCH SỬA ĐƠN NHƯNG SẢN PHẨM TRONG ĐƠN CHƯA KHỚP – nhân viên sửa lại theo danh sách dưới\n' + note() }).catch(() => {});
  } else if (disc) {
    await queueMove(env, id, disc, later);
  }
  return { ok: true, order_id: id, total: d.total, kiem_tra: itemsOk ? 'khop' : 'nhan_vien_xem_lai' };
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
  const cat = await catalog(env);
  return { ok: true, ket_qua: 'API key và SHOP_ID đều đúng', d1, cho_don_nhap: minutes(env) + ' phút',
    bang_gia: cat ? 'Đọc được ' + Object.keys(cat).length + ' sản phẩm: ' + Object.keys(cat).join(', ') : 'KHÔNG đọc được bảng giá từ ' + (env.CATALOG_URL || CATALOG_DEFAULT) };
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
  // chỉ trả mã SP đã nối trong bảng giá (không cho dò cả kho), không trả số tồn
  const cat = await catalog(env) || {};
  const linked = new Set(Object.values(cat).flatMap(p => Object.values(p.pos || {}).flat()).map(x => String(x).toUpperCase()));
  for (const sp of sps.split(',').map(x => str(x, 30).toUpperCase()).filter(x => linked.has(x)).slice(0, 6)) {
    const c = stockCache[sp];
    if (c && Date.now() - c.at < 5 * 60000) { out[sp] = c.data; continue; }
    const list = await pos(env, 'GET', `/products/variations?search=${encodeURIComponent(sp)}&page_size=100`);
    const data = (Array.isArray(list) ? list : [])
      .filter(v => v.product && String(v.product.display_id || '').toUpperCase() === sp && !v.is_hidden && !v.is_locked)
      .map(v => ({ id: v.id, ma: v.display_id || '', gia: v.retail_price,
        attrs: Object.fromEntries((v.fields || []).map(f => [String(f.name).trim().toUpperCase(), String(f.value).trim()])) }));
    stockCache[sp] = { at: Date.now(), data };
    out[sp] = data;
  }
  return { ok: true, sp: out };
}
