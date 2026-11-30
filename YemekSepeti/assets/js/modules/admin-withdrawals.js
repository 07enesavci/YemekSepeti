/** Admin — para çekme talepleri. Tüm veriler textContent ile yazılır. */
(function () {
    const list = document.getElementById('withdrawals-list');
    if (!list) return;
    const filter = document.getElementById('withdrawals-status');
    const base = () => (window.getBaseUrl ? window.getBaseUrl() : '') || '';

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
    function el(tag, text, cls) {
        const e = document.createElement(tag);
        if (text != null) e.textContent = text;
        if (cls) e.className = cls;
        return e;
    }

    function item(w) {
        const card = el('div', null, 'withdraw-item withdraw-item-admin');
        const info = el('div');
        info.appendChild(el('strong', `${w.amount.toFixed(2)} TL — ${w.accountHolder}`));
        info.appendChild(el('div', w.iban));
        info.appendChild(el('div', `${w.user.fullname} · ${w.user.email} · ${new Date(w.createdAt).toLocaleString('tr-TR')}`, 'text-muted'));
        if (w.reference || w.note) info.appendChild(el('div', w.reference ? `Referans: ${w.reference}` : `Gerekçe: ${w.note}`, 'text-muted'));
        card.appendChild(info);
        if (w.status === 'pending') {
            const input = el('input', null, 'form-input');
            input.placeholder = 'Banka referansı veya red gerekçesi';
            input.maxLength = 100;
            const act = (label, cls, path, field) => {
                const b = el('button', label, `btn btn-sm ${cls}`);
                b.type = 'button';
                b.addEventListener('click', async () => {
                    b.disabled = true;
                    try { await api('POST', `/api/admin/withdrawals/${w.id}/${path}`, { [field]: input.value }); load(); } catch (e) { b.disabled = false; window.showAlert(e.message); }
                });
                return b;
            };
            const actions = el('div', null, 'withdraw-actions');
            actions.append(input, act('Ödendi', 'btn-primary', 'pay', 'reference'), act('Reddet', 'btn-secondary', 'reject', 'note'));
            card.appendChild(actions);
        }
        return card;
    }

    async function load() {
        list.textContent = 'Yükleniyor...';
        try {
            const { withdrawals } = await api('GET', `/api/admin/withdrawals?status=${encodeURIComponent(filter.value)}`);
            list.textContent = withdrawals.length ? '' : 'Talep yok.';
            withdrawals.forEach((w) => list.appendChild(item(w)));
        } catch (e) { list.textContent = e.message; }
    }
    filter.addEventListener('change', load);
    load();
})();
