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
 *   SOURCE_FORMAT    (Text, tuỳ chọn) mẫu tên nguồn con, mặc định "{code}-{kenh}" – {kenh} = FB (Facebook/Instagram),
 *                              TT (TikTok), LP (không rõ) → ví dụ TT033-FB, TT033-TT, TT033-LP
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
 *   BILL_TAG         (Text, tuỳ chọn) tên thẻ POS gắn cho đơn tự ghép theo biên lai, mặc định "Kiểm tra biên lai" (tạo thẻ sẵn trong POS)
 *   SEPAY_KEY        (Secret, tuỳ chọn) API key đặt trong webhook SePay (kiểu xác thực "API Key") → bật xác nhận chuyển khoản tự động
 *   FB_CAPI_TOKEN    (Secret, tuỳ chọn) mã truy cập Conversions API (Events Manager → pixel → Cài đặt → Tạo mã truy cập).
 *                              1 mã dùng cho mọi pixel, hoặc JSON {"<pixel id>":"<mã>", …} nếu mỗi pixel 1 mã. Chưa cài thì tắt CAPI.
 *   FB_PIXELS        (Text, tuỳ chọn) danh sách pixel id cách nhau dấu phẩy, mặc định 5 pixel trong landing
 *   FB_TEST_CODE     (Text, tuỳ chọn) mã thử ở tab "Test Events" (TEST…) – chỉ cài lúc thử, thử xong XOÁ
 *   TT_TOKEN         (Secret, tuỳ chọn) mã truy cập TikTok Events API (TikTok Events Manager → pixel → Settings →
 *                              Events API → Generate Access Token). Chưa cài thì tắt gửi TikTok từ máy chủ.
 *   TT_PIXELS        (Text, tuỳ chọn) pixel TikTok nhận sự kiện máy chủ, cách nhau dấu phẩy, mặc định CI6R323C77UBJAEBQABG
 *   TT_TEST_CODE     (Text, tuỳ chọn) mã thử ở tab "Test events" của TikTok (TEST…) – chỉ cài lúc thử, thử xong XOÁ
 *  Bindings:  D1 database, tên biến DB  (giữ thông tin khách điền dở trong lúc chờ)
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
 *   CHUYỂN KHOẢN TRƯỚC (bật/tắt + số TK + mức giảm ở khối <script id="thanh-toan"> của landing):
 *   khách chọn "Chuyển khoản trước" → đơn được giảm (cột Khuyến mãi), ghi chú "CHỜ CHUYỂN KHOẢN", landing hiện mã VietQR
 *   nội dung "TTD<mã đơn>". POST /sepay (webhook SePay, header "Authorization: Apikey <SEPAY_KEY>"): tiền vào có "TTD<mã>"
 *   → cộng vào đơn, đủ tiền thì ghi "ĐÃ NHẬN CHUYỂN KHOẢN" lên đầu ghi chú + ô Tiền chuyển khoản (transfer_money) của đơn POS.
 *   GET /tt?id=&ts=&sua=: landing hỏi đơn đã nhận tiền chưa (cần "mã sửa" của máy đã đặt).
 *   POST /bien-lai: khách ghi sai nội dung → gửi ảnh biên lai + số tiền; có đúng 1 khoản tiền vào chưa khớp đơn nào cùng số tiền
 *   → tự ghép (ghi chú "TỰ GHÉP THEO BIÊN LAI"); chưa có thì ghi chú POS kèm link xem ảnh, tiền về sau đúng số tiền → webhook tự ghép.
 *   GET /bien-lai?id=&s=: xem ảnh biên lai + các khoản tiền chưa khớp (link ký sẵn trong ghi chú POS).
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

    // Worker gắn thêm vào tên miền riêng: www.thanhthoclothing.top/api/* → bỏ "/api", xử lý như địa chỉ workers.dev
    if (url.pathname.startsWith('/api/')) url.pathname = url.pathname.slice(4);

    try {
      if (url.pathname === '/kho' && req.method === 'GET') return reply(await stock(env, url.searchParams.get('sp') || ''));
      if (url.pathname === '/sepay' && req.method === 'POST') { const { status, ...r } = await sepayHook(env, req); return reply(r, status || 200); }
      if (url.pathname === '/tt' && req.method === 'GET') return reply(await payStatus(env, url.searchParams));
      if (url.pathname === '/bien-lai' && req.method === 'GET') return receiptPage(env, url.searchParams);
      if (url.pathname === '/bien-lai' && req.method === 'POST') {
        if (!okOrigin) return reply({ ok: false, error: 'Tên miền chưa được phép (ALLOWED_ORIGINS)' }, 403);
        const ip = req.headers.get('CF-Connecting-IP') || '';
        if (!(await allow(env, ip, 'bienlai', crypto.randomUUID(), 10))) return reply({ ok: false, error: 'Bạn gửi nhiều lần quá. Vui lòng nhắn tin cho shop' }, 429);
        return reply(await receipt(env, await req.json().catch(() => null)));   // link xem ảnh luôn dùng địa chỉ workers.dev
      }
      // Sự kiện quảng cáo từ landing (PageView, ViewContent, AddToCart, InitiateCheckout) → Facebook Conversions API
      if (url.pathname === '/su-kien' && req.method === 'POST') {
        if (!okOrigin) return reply({ ok: false }, 403);
        const b = await req.json().catch(() => null);
        if (b && CAPI_BROWSER_EVENTS.includes(b.ev)) {
          ctx.waitUntil(capiSend(env, req, b, null).catch(() => {}));
          // TikTok: ttq.page() không nhận mã sự kiện → bỏ PageView để khỏi đếm 2 lần
          if (b.ev !== 'PageView') ctx.waitUntil(ttSend(env, req, b, null).catch(() => {}));
        }
        return reply({ ok: true });
      }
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
        if (d.ck) { d.total += d.ck; d.ck = 0; d.tt = 'cod'; }           // đơn nháp: chưa chuyển khoản → giá COD
        return reply(await saveDraft(env, d));
      }
      if (!d.name || d.name.length < 2 || !d.address || d.address.length < 5 || !d.items.length)
        return reply({ ok: false, error: 'Thiếu họ tên, địa chỉ hoặc sản phẩm' }, 400);
      if (url.pathname === '/sua-don') {
        if (!(await allow(env, ip, 'sua', crypto.randomUUID(), limit(env.RATE_ORDERS) * 3)))
          return reply({ ok: false, error: 'Bạn đã sửa đơn nhiều lần. Vui lòng nhắn tin cho shop để được hỗ trợ' }, 429);
        return reply(await editOrder(env, d, raw));
      }
      if (!(await allow(env, ip, 'don', crypto.randomUUID(), limit(env.RATE_ORDERS))))
        return reply({ ok: false, error: 'Bạn đã đặt nhiều đơn trong 1 giờ. Vui lòng nhắn tin cho shop để được hỗ trợ' }, 429);
      const r = await placeOrder(env, d);
      // đặt xong → gửi CompleteRegistration (giá trị = tổng đơn thật, cùng mã sự kiện "dh<mã>" với pixel trình duyệt → không đếm trùng)
      if (r && r.ok) {
        const ev = { ev: 'CompleteRegistration', id: 'dh' + r.order_id, value: r.total, url: d.page, fbp: raw.fbp, fbc: raw.fbc,
          ttp: raw.ttp, ttclid: raw.ttclid, items: d.items.map(i => ({ id: i.code, qty: i.qty, price: i.price })) };
        ctx.waitUntil(capiSend(env, req, ev, d).catch(() => {}));
        ctx.waitUntil(ttSend(env, req, ev, d).catch(() => {}));
      }
      return reply(r);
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
  })).filter(i => i.code);
  const sid = str(b.session, 40);
  return {
    name: str(b.full_name, 80), phone, address: str(b.address, 300), note: str(b.note, 500),
    sid: /^[A-Za-z0-9_-]{8,40}$/.test(sid) ? sid : '', page: str(b.page, 200), src: str(b.src, 20).replace(/[^A-Za-z0-9_-]/g, '').toUpperCase(),
    kenh: ['FB', 'TT'].includes(String(b.kenh || '').toUpperCase()) ? String(b.kenh).toUpperCase() : '',
    items, sub: 0, ship: 0, total: 0, tt: b.tt === 'ck' ? 'ck' : 'cod', ck: 0
  };
}
function totalsOf(d, cat) {
  d.sub = d.items.reduce((s, i) => s + i.price * i.qty, 0);
  // Mua lẻ áo + váy cùng mã (kể cả khác size/màu) → tính giá "Cả set" (giống landing)
  d.combo = 0; d.comboN = 0;
  if (cat) for (const code of new Set(d.items.map(i => i.code))) {
    const vs = cat[code] && cat[code].vars || [], f = id => vs.find(v => v.id === id);
    const ao = f('ao'), vay = f('vay'), set = f('set'), m2 = parseInt(cat[code] && cat[code].mua2, 10);
    const q = id => d.items.filter(i => i.code === code && i.varId === id).reduce((s, i) => s + i.qty, 0);
    // "mua2" trong bảng giá: giá mỗi 2 set (khác size/màu vẫn tính) + miễn ship (giống landing)
    if (m2 && set && !ao && m2 < 2 * set.p) {
      const n = Math.floor(q('set') / 2);
      d.combo += n * (2 * set.p - m2); d.comboN += n; continue;
    }
    if (!ao || !vay || !set || !(set.p < ao.p + vay.p)) continue;
    const n = Math.min(q('ao'), q('vay'));
    d.combo += n * (ao.p + vay.p - set.p); d.comboN += n;
  }
  const after = d.sub - d.combo;
  d.ship = !d.items.length || after >= FREE_SHIP_MIN || d.items.some(i => i.free) || d.comboN > 0 ? 0 : SHIP_FEE;
  d.total = after + d.ship;
}

/* ---------- Bảng giá: đọc từ khối <script id="san-pham"> của landing (nguồn duy nhất, chủ shop sửa trên GitHub) ---------- */
let catalogCache = null, payCache = null;
// chuyển khoản trước đang bật? (bật + đủ ngân hàng, số TK); trả mức giảm (đồng)
const ckOn = () => !!(payCache && payCache.bat && payCache.ngan_hang && payCache.so_tk);
// mức giảm do chủ shop đặt trên landing (không giới hạn trần; khi tính đơn luôn ≤ tổng tiền)
const ckGiam = () => Math.max(0, parseInt(payCache && payCache.giam, 10) || 0);
const ckCode = id => 'TTD' + id;                                      // nội dung chuyển khoản của đơn
async function catalog(env) {
  if (catalogCache && Date.now() - catalogCache.at < 5 * 60000) return catalogCache.data;
  try {
    const r = await fetch(env.CATALOG_URL || CATALOG_DEFAULT, { cf: { cacheTtl: 60 } });
    const html = await r.text();
    const m = r.ok && html.match(/<script[^>]*id=["']san-pham["'][^>]*>([\s\S]*?)<\/script>/i);
    const data = m && JSON.parse(m[1]);
    if (data && typeof data === 'object' && Object.keys(data).length) {
      // cấu hình chuyển khoản (khối <script id="thanh-toan">); lỗi/thiếu → tắt chuyển khoản
      let pay = null;
      try { const t = html.match(/<script[^>]*id=["']thanh-toan["'][^>]*>([\s\S]*?)<\/script>/i); pay = t && JSON.parse(t[1]); } catch (e) {}
      payCache = pay && typeof pay === 'object' ? pay : null;
      catalogCache = { at: Date.now(), data }; return data;
    }
  } catch (e) {}
  return catalogCache ? catalogCache.data : null;                   // lỗi mạng: dùng bản cũ nếu có
}
// Thay tên / giá / miễn ship bằng dữ liệu trong bảng giá. Trả về câu báo lỗi nếu có món không hợp lệ.
async function applyCatalog(env, d) {
  const cat = await catalog(env);
  if (!cat) {                                                         // không đọc được bảng giá: vẫn nhận đơn nhưng đánh dấu
    d.unverified = true; d.tt = 'cod';
    d.items.forEach(i => { i.parts = []; i.product = i.product || i.code; });
    totalsOf(d);
    return '';
  }
  for (const i of d.items) {
    const p = cat[i.code], v = p && (p.vars || []).find(x => x.id === i.varId);
    if (!v) return 'Sản phẩm ' + i.code + ' không còn bán. Bạn tải lại trang giúp shop nhé';
    i.product = str(p.name, 120); i.variant = str(v.n, 80);
    i.price = Math.max(0, parseInt(v.p, 10) || 0); i.free = !!v.free;
    // màu là mã SP POS riêng: "pos": {"set|XANH": [...], "set|NÂU": [...]}
    i.pos = (p.pos && (p.pos[i.varId + '|' + i.color] || p.pos[i.varId]) || []).map(x => String(x).toUpperCase());
    if (i.parts.length !== i.pos.length) i.parts = [];                // phải đủ đúng số món đã nối
  }
  if (d.src && !cat[d.src]) d.src = '';                               // nguồn đơn chỉ theo mã có thật
  totalsOf(d, cat);
  // chuyển khoản trước: giảm theo cấu hình landing (tắt thì coi như COD)
  // giảm tối đa bằng tiền hàng (không trừ vào phí ship – POS chỉ giảm được trên từng sản phẩm)
  if (d.tt === 'ck' && ckOn() && d.items.length) { d.ck = Math.min(ckGiam(), Math.max(0, d.sub - d.combo)); d.total -= d.ck; }
  else { d.tt = 'cod'; d.ck = 0; }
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
/* Ghi chú đơn POS:
   ── các dòng TRẠNG THÁI (mỗi dòng 1 việc, Worker tự thay khi có tin mới): ✅/⚠ tiền · ⚠ tự ghép · 📎 biên lai · ✏ sửa đơn · 💳 chờ CK
   ── SẢN PHẨM ── TIỀN ── KHÁCH (ghi chú, trang) */
const SEP = '──────────';
function cartText(d) {
  if (!d.items.length) return '(chưa chọn sản phẩm)';
  const items = d.items.map(i => `• ${lineName(i)}${i.color ? ' · ' + i.color : ''} · Size ${i.size} × ${i.qty} = ${vnd(i.price * i.qty)}\n` +
    `   Mã: ${i.skus && i.skus.length ? i.skus.join(' + ') : i.code}`).join('\n');
  const money = [`Tạm tính: ${vnd(d.sub)}`, d.combo ? `Giảm giá set: -${vnd(d.combo)}` : '', d.ck ? `Giảm CK trước: -${vnd(d.ck)}` : '',
    `Ship: ${d.ship ? vnd(d.ship) : 'miễn phí'}`, d.tt === 'ck' ? `CẦN CHUYỂN KHOẢN: ${vnd(d.total)}` : `TỔNG COD: ${vnd(d.total)}`].filter(Boolean).join('\n');
  return `${SEP}\nSẢN PHẨM\n${items}\n${SEP}\n${money}`;
}
const KENH_TEN = { FB: 'Facebook', TT: 'TikTok' };
// phần cuối: ghi chú của khách + trang đặt (mã SP thay cho cả đường link dài)
const tailText = d => {
  const t = [d.note ? 'Khách ghi chú: ' + d.note : '', d.src ? 'Trang: ' + d.src + (KENH_TEN[d.kenh] ? ' (' + KENH_TEN[d.kenh] + ')' : '') : d.page ? 'Trang: ' + d.page : ''].filter(Boolean);
  return t.length ? `\n${SEP}\n${t.join('\n')}` : '';
};
// dòng trạng thái cho đơn chọn chuyển khoản (lúc đặt / sửa); nhận đủ tiền thì Worker thay bằng dòng ✅
const ckHead = d => d.tt === 'ck' ? `💳 CHỜ CHUYỂN KHOẢN ${vnd(d.total)} (đã giảm ${vnd(d.ck)}, ND: TTD + mã đơn) – CHƯA NHẬN TIỀN THÌ CHƯA GỬI HÀNG\n` : '';
// các dòng trạng thái Worker tự quản (để thay / xoá khi có tin mới); gồm cả kiểu cũ
const MONEY_LINE = /^(✅ ĐÃ NHẬN CHUYỂN KHOẢN|✅ ĐÃ CHUYỂN KHOẢN|⚠ KHÁCH MỚI CHUYỂN|⚠ MỚI NHẬN|⚠ Tự ghép theo biên lai|⚠ Chưa tự điền)/;
const BILL_LINE = /^📎 (KHÁCH GỬI BIÊN LAI|Khách gửi biên lai)/;
const dropLines = (note, re) => String(note || '').split('\n').filter(l => !re.test(l)).join('\n');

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
  const mapped = i => map[i.code + '|' + i.varId + '|' + i.size] || map[i.code + '|' + i.varId];
  // mẫu mã nối tay (VARIATIONS) cũng phải kiểm tra còn trong POS: mã sai/đã xoá thì POS lặng lẽ bỏ món đó khỏi đơn
  const ids = [...new Set(d.items.flatMap(i => i.parts.concat(mapped(i) || [])))];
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
    const vid = mapped(i);
    if (vid && pv[vid] && !pv[vid].is_hidden && !pv[vid].is_locked) items.push({ variation_id: vid, product_id: pv[vid].product_id, quantity: i.qty, _price: i.price });
    else allOk = false;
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
  discount += (d.combo || 0) + (d.ck || 0);                           // giảm giá set áo + váy mua lẻ + giảm chuyển khoản trước
  // Giảm giá đặt ở ô "Giảm giá" của đơn – xem createOrder()
  if (allOk && items.length) {
    body.items = items.map(({ _price, ...it }) => it);
    if (discount > 0) Object.defineProperty(body, '_disc', { value: { want: discount, items }, enumerable: false });
  }
  const src = await orderSource(env, d.src, d.page, d.kenh);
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
  return { ok: true, id: o.id, don: pick(o), san_pham: (o.items || []).map(it => ({ ma: it.variation_info && it.variation_info.display_id, ...pick(it) })) };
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
/* Giảm giá (set áo + váy mua lẻ) chia vào cột "Khuyến mãi" từng món – tiền cần thu luôn đúng.
   Ô "Giảm giá" của đơn (total_discount) KHÔNG dùng: thử thật 30/11–01/12 (#9897–#9907) POS bỏ qua total_discount
   khi tạo và khi PUT (mọi kiểu, chờ tới 12 phút); chỉ 1 lần nhận được, không lặp lại được. Ghi chú đơn vẫn ghi dòng "Giảm giá". */
async function createOrder(env, body) {
  const disc = body._disc;
  if (disc) body.items = spread(disc.items, disc.want);
  const o = await pos(env, 'POST', '/orders', body);
  // POS có thể lặng lẽ bỏ món (mẫu mã sai/đã xoá) → so lại; thiếu thì ghi cảnh báo lên đầu ghi chú cho nhân viên
  if (body.items && o && o.id) try {
    const got = Array.isArray(o.items) ? o : await pos(env, 'GET', `/orders/${o.id}`);
    if (!sameItems(body.items, got.items))
      await pos(env, 'PUT', `/orders/${o.id}`, { note: '⚠ SẢN PHẨM TRONG ĐƠN KHÔNG KHỚP VỚI KHÁCH ĐẶT (POS bỏ bớt món) – nhân viên sửa lại theo danh sách dưới\n' + (body.note || '') });
  } catch (e) {}
  return o;
}
// so sản phẩm 2 danh sách theo mẫu mã + số lượng
function sameItems(x, y) {
  const count = list => (list || []).reduce((m, it) => (m[it.variation_id] = (m[it.variation_id] || 0) + (Number(it.quantity) || 0), m), {});
  const a = count(x), b = count(y);
  return Object.keys(a).length === Object.keys(b).length && Object.keys(a).every(k => a[k] === b[k]);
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
// kenh: FB / TT theo nơi khách bấm vào (landing tự nhận biết), không rõ → LP
async function orderSource(env, code, page, kenh) {
  if (!env.SOURCE_PARENT || !code) return null;
  const name = (env.SOURCE_FORMAT || '{code}-{kenh}').replace('{code}', code.toUpperCase()).replace('{kenh}', kenh || 'LP');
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
/* ---------- Thẻ "Kiểm tra biên lai": đơn tự ghép theo biên lai / khách gửi biên lai chưa khớp tiền ----------
   Thẻ phải tạo sẵn trong POS (tên ở BL_TAG, đổi được bằng biến BILL_TAG); chưa có thẻ thì chỉ ghi chú. */
const BL_TAG = 'Kiểm tra biên lai';
const tagByName = {};
async function findTag(env, want) {
  const k = want.toLowerCase();
  if (tagByName[k] && Date.now() - tagByName[k].at < 10 * 60000) return tagByName[k].t;
  let t = null;
  try { const list = await pos(env, 'GET', '/orders/tags'); t = (Array.isArray(list) ? list : []).find(x => String(x.name).trim().toLowerCase() === k) || null; } catch (e) {}
  tagByName[k] = { t: t && { id: t.id, name: t.name }, at: Date.now() };
  return tagByName[k].t;
}
// thêm thẻ vào đơn (giữ thẻ cũ); lỗi thì bỏ qua – không chặn việc ghi tiền / ghi chú
async function addTag(env, id, o) {
  try {
    const t = await findTag(env, env.BILL_TAG || BL_TAG);
    if (!t) return false;
    const old = (o && o.tags || []).map(x => x && typeof x === 'object' ? { id: x.id, name: x.name } : { id: x });
    if (old.some(x => String(x.id) === String(t.id))) return true;
    await pos(env, 'PUT', `/orders/${id}`, { tags: old.concat(t) });
    return true;
  } catch (e) { return false; }
}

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
const draftNote = d => `${TAG_DRAFT}\n${WARN(d)}${cartText(d)}${tailText(d)}`;

/* ---------- D1: giữ thông tin khách điền dở ---------- */
let tableReady = false;
async function db(env) {
  if (!env.DB) return null;
  if (!tableReady) {
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS drafts (sid TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at INTEGER NOT NULL, state TEXT NOT NULL, pancake_id TEXT)').run();
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS hits (ip TEXT NOT NULL, kind TEXT NOT NULL, k TEXT NOT NULL, at INTEGER NOT NULL)').run();
    await env.DB.prepare('CREATE INDEX IF NOT EXISTS hits_ip ON hits (ip, kind, at)').run();
    // đơn chọn chuyển khoản: need = số cần chuyển, paid = đã nhận; synced = 0 → chưa ghi được lên POS (lịch mỗi phút thử lại)
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS ck (id TEXT PRIMARY KEY, need INTEGER NOT NULL, paid INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL, at INTEGER NOT NULL, synced INTEGER NOT NULL DEFAULT 1, last TEXT)').run();
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS ck_tx (tx TEXT PRIMARY KEY, order_id TEXT, amount INTEGER, at INTEGER, content TEXT)').run();
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS ck_proof (id TEXT PRIMARY KEY, img TEXT NOT NULL, tien INTEGER NOT NULL, at INTEGER NOT NULL)').run();
    try { await env.DB.prepare('ALTER TABLE ck ADD COLUMN ghep TEXT').run(); } catch (e) {}   // bảng cũ chưa có cột ghep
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
  // tiền đã vào nhưng chưa ghi được lên POS (POS lỗi lúc webhook) → thử lại
  const unsynced = await DB.prepare('SELECT id FROM ck WHERE synced = 0 LIMIT 5').all();
  for (const r of unsynced.results || []) await syncPaid(env, r.id).catch(() => {});
  await DB.prepare('DELETE FROM ck WHERE at < ?').bind(now - 60 * 86400000).run();
  await DB.prepare('DELETE FROM ck_proof WHERE at < ?').bind(now - 60 * 86400000).run();
  await DB.prepare('DELETE FROM ck_tx WHERE at < ?').bind(now - 60 * 86400000).run();
}

async function placeOrder(env, d) {
  // Đơn thật luôn là đơn mới, tách riêng với đơn nháp (nhân viên tự đối chiếu).
  // Xoá phần chờ của khách: chưa quá hạn thì sẽ KHÔNG có đơn nháp; đã có đơn nháp thì giữ nguyên đơn đó.
  const DB = await db(env);
  if (DB && d.sid) await DB.prepare('DELETE FROM drafts WHERE sid = ?').bind(d.sid).run();
  const note = () => `${ckHead(d)}${WARN(d)}${cartText(d)}${tailText(d)}`;
  const o = await createOrder(env, await orderBody(env, d, false, note));
  const ts = Date.now();
  if (d.tt === 'ck' && DB) await DB.prepare("INSERT OR REPLACE INTO ck (id, need, paid, state, at, synced) VALUES (?, ?, 0, 'cho', ?, 1)").bind(String(o.id), d.total, ts).run();
  return { ok: true, order_id: String(o.id), total: d.total, ts, sua: await signEdit(env, o.id, ts), ...ckInfo(d, o.id) };
}
// thông tin để landing hiện mã QR (chỉ đơn chọn chuyển khoản)
const ckInfo = (d, id) => d.tt === 'ck' ? { tt: 'ck', ck: { noi_dung: ckCode(id), so_tien: d.total, giam: d.ck } } : { tt: 'cod' };

/* ---------- Chuyển khoản: webhook SePay + landing hỏi trạng thái ---------- */
// SePay gửi mỗi giao dịch: {id, transferType: 'in'|'out', transferAmount, content, code, referenceCode, transactionDate, …}
async function sepayHook(env, req) {
  if (!env.SEPAY_KEY) return { success: false, error: 'Chưa cài SEPAY_KEY', status: 403 };
  const auth = (req.headers.get('Authorization') || '').replace(/^\s*apikey\s+/i, '');
  if (!sameText(auth, env.SEPAY_KEY)) return { success: false, error: 'Sai API key', status: 401 };
  const b = await req.json().catch(() => null);
  if (!b || typeof b !== 'object') return { success: false, error: 'Dữ liệu không hợp lệ', status: 400 };
  const amount = Math.max(0, parseInt(b.transferAmount, 10) || 0);
  if (b.transferType !== 'in' || !amount) return { success: true, bo_qua: 'không phải tiền vào' };
  const DB = await db(env);
  if (!DB) return { success: false, error: 'Chưa nối D1', status: 500 };
  const text = [b.code, b.content, b.description].filter(Boolean).join(' ');
  const m = text.match(/TTD[\s.\-_]*(\d{3,12})/i), id = m ? m[1] : null;
  const tx = str(b.id || b.referenceCode || '', 60) || crypto.randomUUID();
  // mỗi giao dịch chỉ tính 1 lần (SePay có thể gửi lại)
  const ins = await DB.prepare('INSERT OR IGNORE INTO ck_tx (tx, order_id, amount, at, content) VALUES (?, ?, ?, ?, ?)').bind(tx, id, amount, Date.now(), str(text, 300)).run();
  if (!ins.meta || ins.meta.changes !== 1) return { success: true, bo_qua: 'giao dịch đã nhận' };
  const row = id && await DB.prepare('SELECT id FROM ck WHERE id = ?').bind(id).first();
  if (!row) {
    // sai/thiếu nội dung: khách nào đã gửi biên lai đúng số tiền này (chỉ 1 đơn) → tự ghép
    const pend = await DB.prepare(`SELECT ck.id FROM ck JOIN ck_proof p ON p.id = ck.id
        WHERE ck.state != 'da_nhan' AND p.tien = ? AND ck.at > ? LIMIT 2`).bind(amount, Date.now() - 3 * 86400000).all();
    const list = pend.results || [];
    if (list.length !== 1) return { success: true, bo_qua: 'không khớp đơn chuyển khoản nào' };   // chờ khách gửi biên lai / nhân viên đối chiếu
    await DB.prepare('UPDATE ck_tx SET order_id = ? WHERE tx = ?').bind(list[0].id, tx).run();
    await applyPay(env, list[0].id, amount, 'bien_lai');
    return { success: true, don: list[0].id, ghep: 'bien_lai' };
  }
  await applyPay(env, id, amount, '');
  return { success: true, don: id };
}
// cộng tiền vào đơn rồi ghi lên POS (lỗi POS → lịch mỗi phút thử lại); ghep = 'bien_lai' khi tự ghép theo biên lai
async function applyPay(env, id, amount, ghep) {
  const DB = await db(env);
  await DB.prepare(`UPDATE ck SET paid = paid + ?, synced = 0, ghep = CASE WHEN ? != '' THEN ? ELSE ghep END,
      state = CASE WHEN paid + ? >= need THEN 'da_nhan' ELSE 'thieu' END WHERE id = ?`).bind(amount, ghep, ghep, amount, id).run();
  await syncPaid(env, id).catch(() => {});
}

/* ---------- Biên lai: khách đã chuyển nhưng sai nội dung → gửi ảnh, Worker tìm khoản tiền chưa khớp để ghép ---------- */
// POST /bien-lai {id, ts, sua, anh: "data:image/jpeg;base64,…", tien}
async function receipt(env, raw, host) {
  const id = String(raw && raw.id || ''), ts = Number(raw && raw.ts) || 0, sig = String(raw && raw.sua || '');
  if (!/^\d{1,12}$/.test(id) || !ts || !sig || !sameText(sig, await signEdit(env, id, ts))) return { ok: false, error: 'Không gửi được biên lai cho đơn này' };
  const anh = String(raw.anh || '');
  if (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(anh) || anh.length > 700000) return { ok: false, error: 'Ảnh không hợp lệ hoặc quá lớn' };
  const DB = await db(env);
  const r = DB && await DB.prepare('SELECT * FROM ck WHERE id = ?').bind(id).first();
  if (!r) return { ok: false, error: 'Đơn này không chọn chuyển khoản' };
  if (r.state === 'da_nhan') return { ok: true, ghep: true, da_nhan: true };
  const left = r.need - r.paid;
  const tien = Math.max(1000, Math.min(50000000, parseInt(raw.tien, 10) || left));
  await DB.prepare('INSERT OR REPLACE INTO ck_proof (id, img, tien, at) VALUES (?, ?, ?, ?)').bind(id, anh, tien, Date.now()).run();
  // khoản tiền vào chưa khớp đơn nào, đúng số tiền khách báo, từ 10 phút trước lúc đặt → chỉ ghép khi có đúng 1 khoản
  const txs = (await DB.prepare('SELECT tx, amount FROM ck_tx WHERE order_id IS NULL AND amount = ? AND at > ? LIMIT 2').bind(tien, r.at - 10 * 60000).all()).results || [];
  if (txs.length === 1) {
    const claim = await DB.prepare('UPDATE ck_tx SET order_id = ? WHERE tx = ? AND order_id IS NULL').bind(id, txs[0].tx).run();
    if (claim.meta && claim.meta.changes === 1) {
      await applyPay(env, id, txs[0].amount, 'bien_lai');
      const s = await DB.prepare('SELECT need, paid, state FROM ck WHERE id = ?').bind(id).first();
      return { ok: true, ghep: true, trang_thai: s.state, can: s.need, da: s.paid };
    }
  }
  // chưa thấy tiền: báo nhân viên trên POS (tiền về sau mà đúng số tiền → webhook tự ghép)
  try {
    const o = await pos(env, 'GET', `/orders/${id}`);
    const link = await receiptLink(env, id, host);
    const line = `📎 Khách gửi biên lai ${vnTime(Date.now())} (báo đã chuyển ${vnd(tien)}), chưa khớp tiền – xem ảnh: ${link}\n`;
    await pos(env, 'PUT', `/orders/${id}`, { note: line + dropLines(o.note, BILL_LINE) });
    await addTag(env, id, o);
  } catch (e) {}
  return { ok: true, ghep: false };
}
// GET /bien-lai?id=&s=: xem ảnh biên lai (link ký sẵn trong ghi chú POS)
async function receiptPage(env, q) {
  const id = String(q.get('id') || ''), s = String(q.get('s') || '');
  const page = body => new Response(`<!doctype html><html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Biên lai #${id}</title>
<style>body{font:14px system-ui,sans-serif;margin:16px;color:#222}img{max-width:100%;border:1px solid #ddd;border-radius:6px}</style></head><body>${body}</body></html>`,
    { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'private, no-store' } });
  if (!/^\d{1,12}$/.test(id) || !sameText(s, await signText(env, 'bl|' + id))) return page('<p>Link không hợp lệ</p>');
  const DB = await db(env);
  const p = DB && await DB.prepare('SELECT p.img, p.tien, p.at, ck.need, ck.paid, ck.state FROM ck_proof p LEFT JOIN ck ON ck.id = p.id WHERE p.id = ?').bind(id).first();
  if (!p) return page('<p>Không có biên lai</p>');
  const unmatched = (await DB.prepare('SELECT amount, at, content FROM ck_tx WHERE order_id IS NULL AND at > ? ORDER BY at DESC LIMIT 30').bind(p.at - 3 * 86400000).all()).results || [];
  const e = x => String(x == null ? '' : x).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  return page(`<h2>Biên lai đơn #${id}</h2><p>Khách báo đã chuyển <b>${vnd(p.tien)}</b> lúc ${vnTime(p.at)} · Đơn cần ${vnd(p.need || 0)}, Worker đã nhận ${vnd(p.paid || 0)} (${e(p.state)})</p>
<img src="${p.img}" alt="Biên lai"><h3>Tiền vào chưa khớp đơn nào (3 ngày)</h3>${unmatched.length ? '<ul>' + unmatched.map(t => `<li>${vnd(t.amount)} · ${vnTime(t.at)} · ${e(t.content)}</li>`).join('') + '</ul>' : '<p>Không có</p>'}`);
}
// link xem ảnh biên lai (ký sẵn) để ghi vào ghi chú POS
const WORKER_HOST = 'thanhtho-don.dangvietanh1801.workers.dev';
const receiptLink = async (env, id, host) => `https://${host || WORKER_HOST}/bien-lai?id=${id}&s=${await signText(env, 'bl|' + id)}`;
async function signText(env, text) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(String(env.EDIT_SECRET || env.PANCAKE_API_KEY || '')), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(text));
  return btoa(String.fromCharCode(...new Uint8Array(sig))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '').slice(0, 24);
}
// ghi tiền đã nhận lên đơn POS: dòng đầu ghi chú + ô Tiền chuyển khoản (transfer_money)
async function syncPaid(env, id) {
  const DB = await db(env);
  const r = await DB.prepare('SELECT * FROM ck WHERE id = ?').bind(id).first();
  if (!r || r.synced) return;
  const o = await pos(env, 'GET', `/orders/${id}`);
  let prepaidOk = false;
  try {
    // ô "Tiền chuyển khoản" = transfer_money (prepaid là TỔNG đã trả, gửi prepaid thì POS ghi vào ô Tiền mặt – thử đơn #10017)
    await pos(env, 'PUT', `/orders/${id}`, { transfer_money: r.paid });
    prepaidOk = Number((await pos(env, 'GET', `/orders/${id}`)).transfer_money) === r.paid;
  } catch (e) {}
  const full = r.paid >= r.need;
  const head = [
    full ? `✅ ĐÃ CHUYỂN KHOẢN ĐỦ ${vnd(r.paid)} · ${vnTime(Date.now())} · COD 0đ${r.paid > r.need ? ` · khách chuyển THỪA ${vnd(r.paid - r.need)}` : ''}`
         : `⚠ MỚI NHẬN ${vnd(r.paid)} / ${vnd(r.need)} – THIẾU ${vnd(r.need - r.paid)}, liên hệ khách`,
    r.ghep === 'bien_lai' ? `⚠ Tự ghép theo biên lai (khách ghi sai nội dung) – đối chiếu ảnh: ${await receiptLink(env, id)}` : '',
    prepaidOk ? '' : '⚠ Chưa tự điền được ô Tiền chuyển khoản – nhân viên điền tay'
  ].filter(Boolean).join('\n') + '\n';
  // thay các dòng báo tiền cũ; nhận đủ thì bỏ luôn dòng 💳 chờ CK và 📎 biên lai
  let old = dropLines(o.note, MONEY_LINE);
  if (full) old = dropLines(old, new RegExp(BILL_LINE.source + '|^💳'));
  else if (r.ghep === 'bien_lai') old = dropLines(old, BILL_LINE);         // đã ghép theo biên lai → dòng "chưa khớp tiền" hết đúng
  await pos(env, 'PUT', `/orders/${id}`, { note: head + old });
  if (r.ghep === 'bien_lai') await addTag(env, id, o);                    // thẻ "Kiểm tra biên lai" cho nhân viên lọc
  await DB.prepare('UPDATE ck SET synced = 1 WHERE id = ? AND paid = ?').bind(id, r.paid).run();
}
// GET /tt?id=&ts=&sua=: chỉ máy đã đặt đơn (có "mã sửa") mới xem được
async function payStatus(env, q) {
  const id = String(q.get('id') || ''), ts = Number(q.get('ts')) || 0, sig = String(q.get('sua') || '');
  if (!/^\d{1,12}$/.test(id) || !ts || !sig || !sameText(sig, await signEdit(env, id, ts))) return { ok: false, error: 'Không xem được đơn này' };
  const DB = await db(env);
  const r = DB && await DB.prepare('SELECT need, paid, state, (SELECT 1 FROM ck_proof p WHERE p.id = ck.id) bl FROM ck WHERE id = ?').bind(id).first();
  return r ? { ok: true, tt: 'ck', trang_thai: r.state, can: r.need, da: r.paid, bien_lai: !!r.bl } : { ok: true, tt: 'cod' };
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
async function editOrder(env, d, raw) {
  const id = String(raw && raw.order_id || ''), ts = Number(raw && raw.ts) || 0, sig = String(raw && raw.sua || '');
  if (!/^\d{1,12}$/.test(id) || !ts || !sig) return { ok: false, error: 'Thiếu thông tin đơn cần sửa' };
  if (!sameText(sig, await signEdit(env, id, ts))) return { ok: false, error: 'Không sửa được đơn này. Bạn nhắn tin cho shop giúp nhé' };
  if (Date.now() - ts > EDIT_MS + EDIT_GRACE) return { ok: false, het_han: true, error: 'Đã quá 5 phút sau khi đặt. Bạn nhắn tin cho shop để sửa đơn nhé' };
  if (!d.name || d.name.length < 2 || !d.address || d.address.length < 5 || !d.items.length)
    return { ok: false, error: 'Thiếu họ tên, địa chỉ hoặc sản phẩm' };
  const old = await pos(env, 'GET', `/orders/${id}`);
  if (![0, 17].includes(Number(old.status)))                          // nhân viên đã xác nhận / xử lý → không cho khách tự sửa
    return { ok: false, het_han: true, error: 'Shop đã xác nhận đơn rồi. Bạn nhắn tin cho shop để sửa đơn nhé' };
  const DB = await db(env);
  const ck = DB && await DB.prepare('SELECT paid FROM ck WHERE id = ?').bind(id).first();
  if (ck && ck.paid > 0)                                              // đã có tiền chuyển vào → không cho tự sửa (lệch số tiền)
    return { ok: false, het_han: true, error: 'Đơn đã nhận chuyển khoản. Bạn nhắn tin cho shop để sửa đơn nhé' };

  const note = () => `✏ Khách sửa đơn lúc ${vnTime(Date.now())} (bên dưới là bản mới nhất)\n${ckHead(d)}${WARN(d)}${cartText(d)}${tailText(d)}`;
  const body = await orderBody(env, d, false, note);
  ['is_abandoned_order', 'status', 'order_sources', 'account', 'account_name', 'tags', 'is_webcake_abandoned_cart'].forEach(k => delete body[k]);
  if (!body.items) return { ok: false, error: 'Chưa sửa được sản phẩm (shop chưa nối mẫu mã). Bạn nhắn tin cho shop giúp nhé' };
  // thay sản phẩm + thông tin; giảm giá chia vào từng món (xem ghi chú ở createOrder)
  const disc = body._disc;
  body.items = disc ? spread(disc.items, disc.want) : body.items.map(it => ({ ...it, discount_each_product: 0 }));
  body.total_discount = 0;
  await pos(env, 'PUT', `/orders/${id}`, body);

  // đọc lại: sản phẩm phải khớp (tài liệu POS không nói PUT items thay hết hay cộng thêm)
  await sleep(1000);
  const now = await pos(env, 'GET', `/orders/${id}`);
  const itemsOk = sameItems(body.items, now.items);
  if (!itemsOk) {
    await pos(env, 'PUT', `/orders/${id}`, { note: '⚠ KHÁCH SỬA ĐƠN NHƯNG SẢN PHẨM TRONG ĐƠN CHƯA KHỚP – nhân viên sửa lại theo danh sách dưới\n' + note() }).catch(() => {});
  }
  // đổi cách thanh toán / số tiền: cập nhật số cần chuyển (COD thì bỏ)
  if (DB) {
    if (d.tt === 'ck') await DB.prepare(`INSERT INTO ck (id, need, paid, state, at, synced) VALUES (?, ?, 0, 'cho', ?, 1)
      ON CONFLICT(id) DO UPDATE SET need = excluded.need WHERE ck.paid = 0`).bind(id, d.total, ts).run();
    else await DB.prepare('DELETE FROM ck WHERE id = ? AND paid = 0').bind(id).run();
  }
  return { ok: true, order_id: id, total: d.total, kiem_tra: itemsOk ? 'khop' : 'nhan_vien_xem_lai', ...ckInfo(d, id) };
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

/* ---------- Facebook Conversions API: gửi sự kiện từ máy chủ, bù phần pixel trình duyệt bị chặn (iOS, chặn quảng cáo) ----------
   Cùng event_id với pixel trình duyệt → Facebook tự gộp, không đếm 2 lần. SĐT/họ tên băm SHA-256 trước khi gửi.
   Chỉ gửi khi trang là tên miền thật (*.thanhthoclothing.top), hoặc đang cài FB_TEST_CODE (thử trên pages.dev). */
const CAPI_BROWSER_EVENTS = ['PageView', 'ViewContent', 'AddToCart', 'InitiateCheckout'];
const FB_PIXELS_DEFAULT = '1535813253781343,1590887101594116,29052665121037423,4038007536488769,949273767315308';
async function sha256(s) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}
function capiTokens(env) {
  const t = String(env.FB_CAPI_TOKEN || '').trim();
  if (!t) return null;
  if (t.startsWith('{')) { try { return JSON.parse(t); } catch (e) { return null; } }
  return t;
}
async function capiSend(env, req, b, order) {
  const tokens = capiTokens(env);
  if (!tokens) return;
  const test = str(env.FB_TEST_CODE, 40);
  const page = str(b.url, 500);
  let host = ''; try { host = new URL(page).hostname; } catch (e) {}
  if (!test && !/(^|\.)thanhthoclothing\.top$/.test(host)) return;
  const items = (Array.isArray(b.items) ? b.items : []).slice(0, 30).map(i => ({
    id: str(i.id, 20), quantity: Math.max(1, parseInt(i.qty, 10) || 1), item_price: Math.max(0, parseInt(i.price, 10) || 0)
  })).filter(i => i.id);
  const user = {
    client_ip_address: req.headers.get('CF-Connecting-IP') || undefined,
    client_user_agent: req.headers.get('User-Agent') || undefined,
    country: [await sha256('vn')]
  };
  const fbp = str(b.fbp, 120), fbc = str(b.fbc, 300);
  if (/^fb\.\d\.\d+\.\S+$/.test(fbp)) user.fbp = fbp;
  if (/^fb\.\d\.\d+\.\S+$/.test(fbc)) user.fbc = fbc;
  // SĐT: đơn thật lấy từ đơn; sự kiện khác lấy SĐT khách đã điền trước đó (nếu có) → Facebook nhận ra khách tốt hơn
  let phone = order ? order.phone : str(b.ph, 20).replace(/[\s.\-]/g, '').replace(/^\+?84/, '0');
  if (PHONE_RE.test(phone)) { const h = await sha256('84' + phone.slice(1)); user.ph = [h]; user.external_id = [h]; }
  const words = order && order.name ? order.name.toLowerCase().normalize('NFC').split(/\s+/).filter(Boolean) : [];
  if (words.length) { user.ln = [await sha256(words[0])]; user.fn = [await sha256(words[words.length - 1])]; }
  const value = Math.max(0, parseInt(b.value, 10) || 0);
  const event = {
    event_name: b.ev, event_time: Math.floor(Date.now() / 1000), event_id: str(b.id, 60) || undefined,
    event_source_url: page || undefined, action_source: 'website', user_data: user,
    custom_data: b.ev === 'PageView' ? undefined : {
      value, currency: 'VND', content_type: 'product', content_ids: items.map(i => i.id), contents: items,
      num_items: items.reduce((s, i) => s + i.quantity, 0)
    }
  };
  const pixels = String(env.FB_PIXELS || FB_PIXELS_DEFAULT).split(',').map(s => s.trim()).filter(Boolean);
  await Promise.all(pixels.map(async px => {
    const token = typeof tokens === 'string' ? tokens : tokens[px];
    if (!token) return;
    const body = { data: [event] };
    if (test) body.test_event_code = test;
    const r = await fetch(`https://graph.facebook.com/v23.0/${px}/events?access_token=${encodeURIComponent(token)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    }).catch(e => ({ ok: false, status: 0, text: async () => String(e) }));
    if (!r.ok) console.log('CAPI lỗi pixel', px, r.status, (await r.text()).slice(0, 300));
  }));
}

/* ---------- TikTok Events API: giống Conversions API của Facebook, bù phần pixel TikTok trình duyệt bị chặn ----------
   Cùng event_id với ttq.track trên trình duyệt → TikTok tự gộp. SĐT băm SHA-256 (dạng +84…) trước khi gửi.
   Chỉ gửi khi trang là tên miền thật (*.thanhthoclothing.top), hoặc đang cài TT_TEST_CODE (thử trên pages.dev). */
async function ttSend(env, req, b, order) {
  const token = String(env.TT_TOKEN || '').trim();
  if (!token) return;
  const test = str(env.TT_TEST_CODE, 40);
  const page = str(b.url, 500);
  let host = ''; try { host = new URL(page).hostname; } catch (e) {}
  if (!test && !/(^|\.)thanhthoclothing\.top$/.test(host)) return;
  const items = (Array.isArray(b.items) ? b.items : []).slice(0, 30).map(i => ({
    content_id: str(i.id, 20), quantity: Math.max(1, parseInt(i.qty, 10) || 1), price: Math.max(0, parseInt(i.price, 10) || 0)
  })).filter(i => i.content_id);
  const user = { ip: req.headers.get('CF-Connecting-IP') || undefined, user_agent: req.headers.get('User-Agent') || undefined };
  const ttp = str(b.ttp, 120), ttclid = str(b.ttclid, 300);
  if (ttp) user.ttp = ttp;
  if (ttclid) user.ttclid = ttclid;
  const phone = order ? order.phone : str(b.ph, 20).replace(/[\s.\-]/g, '').replace(/^\+?84/, '0');
  if (PHONE_RE.test(phone)) { const h = await sha256('+84' + phone.slice(1)); user.phone = h; user.external_id = h; }
  const event = {
    event: b.ev, event_time: Math.floor(Date.now() / 1000), event_id: str(b.id, 60) || undefined,
    user, page: { url: page || undefined },
    properties: { value: Math.max(0, parseInt(b.value, 10) || 0), currency: 'VND', content_type: 'product', contents: items }
  };
  const pixels = String(env.TT_PIXELS || 'CI6R323C77UBJAEBQABG').split(',').map(s => s.trim()).filter(Boolean);
  await Promise.all(pixels.map(async px => {
    const body = { event_source: 'web', event_source_id: px, data: [event] };
    if (test) body.test_event_code = test;
    const r = await fetch('https://business-api.tiktok.com/open_api/v1.3/event/track/', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'Access-Token': token }, body: JSON.stringify(body)
    }).catch(e => ({ ok: false, status: 0, json: async () => ({ message: String(e) }) }));
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.code !== 0) console.log('TikTok Events API lỗi pixel', px, r.status, JSON.stringify(j).slice(0, 300));
  }));
}
