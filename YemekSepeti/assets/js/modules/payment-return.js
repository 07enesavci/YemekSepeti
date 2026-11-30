/**
 * 3D Secure dönüşü: banka doğrulaması sonrası kullanıcıya sonucu gösterir.
 * Sepet, ödeme GERÇEKTEN tamamlanınca (onay sayfasına gelince) temizlenir; başarısız ödemede korunur.
 */
(function () {
    const KEY = 'ys_pending_3ds_order';

    window.startThreeDS = function (result) {
        try { if (result.orderId) sessionStorage.setItem(KEY, String(result.orderId)); } catch (_) {}
        const base = window.getApiBaseUrl ? window.getApiBaseUrl() : (window.getBaseUrl ? window.getBaseUrl() : '');
        window.location.href = (base || '') + result.redirectUrl;
    };

    const MESSAGES = {
        failed: 'Ödeme tamamlanamadı. Kartınızdan tahsilat yapılmadı; tekrar deneyebilirsiniz.',
        pending: 'Ödemenizin sonucu bankadan bekleniyor. Lütfen tekrar ödeme yapmayın; sonuç kısa süre içinde kesinleşecek.'
    };

    function run() {
        const params = new URLSearchParams(window.location.search);
        const payment = params.get('payment');
        const show = (m) => (window.showAlert ? window.showAlert(m) : alert(m));
        if (Object.prototype.hasOwnProperty.call(MESSAGES, payment)) show(MESSAGES[payment]);
        else if (params.get('topup') === 'success') show('Para yükleme başarılı. Bakiyeniz güncellendi.');

        const m = window.location.pathname.match(/^\/buyer\/order-confirmation\/(\d+)/);
        try {
            if (m && sessionStorage.getItem(KEY) === m[1]) {
                sessionStorage.removeItem(KEY);
                if (window.sepetiTemizle) window.sepetiTemizle();
            }
        } catch (_) {}
        if (payment || params.get('topup')) window.history.replaceState(null, '', window.location.pathname);
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run);
    else run();
})();
