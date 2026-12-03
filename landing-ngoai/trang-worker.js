/**
 * Worker "thanhtho-trang" – đưa landing (GitHub Pages) lên tên miền riêng, giữ link cũ kiểu Webcake:
 *   https://www.thanhthoclothing.top/TT033  → trang sản phẩm TT033
 *   https://www.thanhthoclothing.top/       → sản phẩm đầu tiên
 *   https://thanhthoclothing.top/…          → chuyển sang www (giữ đường dẫn)
 * Ảnh, dvhc.json, logo… lấy thẳng từ GitHub Pages. Không cần biến bí mật nào.
 * Gắn: Workers → thanhtho-trang → Settings → Domains & Routes → Custom domain: www.thanhthoclothing.top (và thanhthoclothing.top).
 */
const PAGES = 'https://vietanh9xnd.github.io/thanhtho-gio-hang-demo/landing-ngoai/';
const WWW = 'www.thanhthoclothing.top';

export default {
  async fetch(req) {
    const url = new URL(req.url);
    if (url.hostname === 'thanhthoclothing.top') {
      url.hostname = WWW;
      return Response.redirect(url.toString(), 301);
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return new Response('Method not allowed', { status: 405 });

    const path = url.pathname.replace(/^\/+/, '');
    // "" hoặc 1 đoạn không có dấu chấm (TT033, cua-hang, TT033/) = trang landing
    const isPage = path === '' || /^[A-Za-z0-9_-]+\/?$/.test(path);
    if (isPage && path.endsWith('/') && path.length > 1) {
      url.pathname = '/' + path.slice(0, -1);
      return Response.redirect(url.toString(), 301);
    }
    const src = PAGES + (isPage ? 'index.html' : path);
    const r = await fetch(src, { cf: { cacheTtl: isPage ? 60 : 3600, cacheEverything: true } });
    if (!r.ok) return new Response('Không tìm thấy trang', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });
    const h = new Headers(r.headers);
    ['x-github-request-id', 'x-served-by', 'x-fastly-request-id', 'via', 'x-cache', 'x-cache-hits', 'x-timer', 'age'].forEach(k => h.delete(k));
    h.set('cache-control', isPage ? 'public, max-age=60' : 'public, max-age=3600');
    return new Response(req.method === 'HEAD' ? null : r.body, { status: 200, headers: h });
  }
};
