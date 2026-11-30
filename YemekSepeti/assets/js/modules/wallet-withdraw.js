/** Cüzdandan IBAN'a para çekme (alıcı cüzdan sayfası). */
(function () {
    const root = document.getElementById('withdraw-section');
    if (!root) return;
    const base = () => (window.getApiBaseUrl ? window.getApiBaseUrl() : '') || '';
    const $ = (id) => document.getElementById(id);
    const tl = (n) => Number(n).toLocaleString('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' TL';
    const STATUS = { pending: 'Bekliyor', paid: 'Ödendi', rejected: 'Reddedildi', cancelled: 'İptal edildi' };

    async function api(method, path, body) {
        const token = window.ensureCsrfToken ? await window.ensureCsrfToken() : '';
        const res = await fetch(base() + path, {
            method, credentials: 'include',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': token },
            body: body ? JSON.stringify(body) : undefined
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success) throw new Error(data.message || 'İşlem tamamlanamadı.');
        return data;
    }

    function render(d) {
        $('withdrawable-amount').textContent = tl(d.withdrawable);
        $('withdraw-hint').textContent = `Karttan yüklenen veya karttan cüzdana iade edilen tutarlar ${d.holdDays} gün sonra çekilebilir; bu sürede siparişlerinizde kullanabilirsiniz. En az ${tl(d.minAmount)}.`;
        const list = $('withdraw-list');
        list.textContent = '';
        d.withdrawals.forEach((w) => {
            const row = document.createElement('div');
            row.className = 'withdraw-item';
            const info = document.createElement('span');
            info.textContent = `${new Date(w.createdAt).toLocaleDateString('tr-TR')} · ${tl(w.amount)} · ${w.iban} · ${STATUS[w.status] || w.status}${w.note ? ' — ' + w.note : ''}`;
            row.appendChild(info);
            if (w.status === 'pending') {
                const b = document.createElement('button');
                b.type = 'button';
                b.className = 'btn btn-secondary btn-sm';
                b.textContent = 'İptal et';
                b.addEventListener('click', async () => {
                    b.disabled = true;
                    try { await api('DELETE', `/api/buyer/wallet/withdrawals/${w.id}`); window.location.reload(); } catch (e) { b.disabled = false; window.showAlert(e.message); }
                });
                row.appendChild(b);
            }
            list.appendChild(row);
        });
    }

    async function load() {
        try { render(await api('GET', '/api/buyer/wallet/withdrawals')); } catch (_) { $('withdraw-hint').textContent = 'Para çekme bilgileri yüklenemedi.'; }
    }

    $('withdraw-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const amount = Number(String($('withdraw-amount').value).replace(',', '.'));
        const password = await window.showPasswordPrompt(`${tl(amount || 0)} tutarındaki para çekme talebini onaylamak için şifrenizi girin.`, 'Talep oluştur');
        if (!password) return;
        const btn = $('withdraw-submit');
        btn.disabled = true;
        try {
            await api('POST', '/api/buyer/wallet/withdraw', { amount, iban: $('withdraw-iban').value, accountHolder: $('withdraw-holder').value, password });
            await window.showAlert('Talebiniz alındı. Onaylandığında tutar hesabınıza gönderilecek.');
            window.location.reload();
        } catch (err) {
            btn.disabled = false;
            window.showAlert(err.message);
        }
    });
    load();
})();
