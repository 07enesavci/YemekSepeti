/**
 * KVKK işlemleri: hesabı sil (şifre ile yeniden doğrulama) ve kişisel verilerimi indir.
 * Profil sayfalarındaki #btn-delete-account ve #btn-export-data düğmelerine bağlanır.
 */
(function () {
    function baseUrl() {
        return (typeof window.getBaseUrl === 'function' ? window.getBaseUrl() : '') || '';
    }

    async function csrf() {
        try { return window.ensureCsrfToken ? await window.ensureCsrfToken() : ''; } catch (_) { return ''; }
    }

    async function deleteAccount() {
        if (typeof window.showPasswordPrompt !== 'function') return;
        const password = await window.showPasswordPrompt(
            'Hesabınız silinecek ve kişisel verileriniz (ad, e-posta, telefon, adresler, kartlar, belgeler) kalıcı olarak anonimleştirilecek. ' +
            'Sipariş kayıtları yasal zorunluluk nedeniyle isimsiz olarak saklanır. Devam etmek için şifrenizi girin.',
            'Hesabımı Sil'
        );
        if (!password) return;
        try {
            const res = await fetch(baseUrl() + '/api/auth/delete-account', {
                method: 'DELETE',
                credentials: 'include',
                headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': await csrf() },
                body: JSON.stringify({ password: password })
            });
            const data = await res.json().catch(function () { return {}; });
            if (!res.ok || !data.success) {
                (window.showAlert || alert)('Hesap silinemedi: ' + (data.message || res.status));
                return;
            }
            try { localStorage.clear(); sessionStorage.clear(); } catch (_) {}
            await (window.showAlert ? window.showAlert('Hesabınız silindi. Hoşçakalın.') : Promise.resolve(alert('Hesabınız silindi.')));
            window.location.href = baseUrl() + '/';
        } catch (_) {
            (window.showAlert || alert)('Hesap silinirken bir hata oluştu.');
        }
    }

    function exportData() {
        // Dosya indirmesi: tarayıcı Content-Disposition ile kaydeder
        window.location.href = baseUrl() + '/api/auth/my-data';
    }

    window.deleteMyAccount = deleteAccount;
    window.exportMyData = exportData;

    function bind() {
        const del = document.getElementById('btn-delete-account');
        if (del && !del.dataset.bound) { del.dataset.bound = '1'; del.addEventListener('click', deleteAccount); }
        const exp = document.getElementById('btn-export-data');
        if (exp && !exp.dataset.bound) { exp.dataset.bound = '1'; exp.addEventListener('click', exportData); }
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
    else bind();
})();
