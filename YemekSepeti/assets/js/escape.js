/**
 * <head>'de senkron yüklenir; tüm sayfa script'lerinden önce hazırdır.
 *
 * escHtml(x): innerHTML'e giden HER veri bundan geçmelidir (metin ve tırnaklı nitelik bağlamında güvenli).
 *
 * Resim yedeği: CSP inline olay niteliklerini (onerror=...) engeller; bunun yerine <img data-fallback="...">:
 *   hide       resmi gizle
 *   next       resmi gizle, sonraki kardeşi göster
 *   alt        kapsayıcıya alt metnini yaz
 *   text:XYZ   kapsayıcıya XYZ yaz
 */
(function () {
    const MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '`': '&#96;' };
    window.escHtml = function (value) {
        return value === null || value === undefined ? '' : String(value).replace(/[&<>"'`]/g, (c) => MAP[c]);
    };

    document.addEventListener('error', function (e) {
        const img = e.target;
        if (!img || img.tagName !== 'IMG' || !img.dataset.fallback) return;
        const mode = img.dataset.fallback;
        delete img.dataset.fallback;
        const parent = img.parentElement;
        img.style.display = 'none';
        if (mode === 'next' && img.nextElementSibling) img.nextElementSibling.style.display = 'flex';
        else if (mode === 'alt' && parent) {
            const box = document.createElement('div');
            box.className = 'img-fallback-alt';
            box.textContent = img.alt;
            img.replaceWith(box);
        } else if (mode.startsWith('text:') && parent) parent.textContent = mode.slice(5);
    }, true);
})();
