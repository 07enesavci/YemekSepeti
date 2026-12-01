// Öneri & Şikayet formu — alıcı / satıcı / kurye sayfalarında kullanılır
(function () {
    var STATUS_LABELS = {
        open:      { label: 'Açık',        color: '#92400e', bg: '#fef3c7' },
        in_review: { label: 'İnceleniyor', color: '#1e40af', bg: '#dbeafe' },
        resolved:  { label: 'Çözüldü',     color: '#065f46', bg: '#d1fae5' }
    };
    var TYPE_LABELS = { 
        suggestion: '<span data-s="s748f"><span>💡</span> <span data-s="sf6eb">Öneri</span></span>', 
        complaint: '<span data-s="s748f"><span>⚠️</span> <span data-s="sf6eb">Şikayet</span></span>' 
    };

    function esc(s) {
        return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }

    function showMsg(el, text, isError) {
        if (!el) return;
        el.style.display = 'block';
        el.style.backgroundColor = isError ? '#FEE2E2' : '#D1FAE5';
        el.style.color = isError ? '#DC2626' : '#059669';
        el.textContent = text;
    }

    function statusBadge(status) {
        var s = STATUS_LABELS[status] || { label: status, color: '#374151', bg: '#f3f4f6' };
        return '<span data-s="s2544" data-tone="' + escHtml(s.bg.slice(1)) + '">' + escHtml(s.label) + '</span>';
    }

    function loadMine() {
        var listEl = document.getElementById('feedback-my-list');
        if (!listEl || typeof window.getMyFeedback !== 'function') return;
        window.getMyFeedback().then(function (res) {
            if (!res || !res.success) {
                listEl.innerHTML = '<p data-s="sbe35">Talepler yüklenemedi.</p>';
                return;
            }
            var list = res.data || [];
            if (list.length === 0) {
                listEl.innerHTML = '<p data-s="sbe35">Henüz bir talebiniz yok.</p>';
                return;
            }
            var html = '';
            list.forEach(function (f) {
                var dateTxt = f.createdAt ? new Date(f.createdAt).toLocaleString('tr-TR') : '';
                html += '<div data-s="s705e">'
                    + '<div data-s="sc8d4">'
                    + '<strong data-s="s1611">' + (TYPE_LABELS[f.type] || '') + ' — ' + esc(f.subject) + '</strong>'
                    + statusBadge(f.status)
                    + '</div>'
                    + '<div data-s="s19d2">' + esc(f.message) + '</div>'
                    + (f.adminNote ? '<div data-s="s4c73"><strong>Yanıt:</strong> ' + esc(f.adminNote) + '</div>' : '')
                    + '<div data-s="s46d6">' + dateTxt + '</div>'
                    + '</div>';
            });
            listEl.innerHTML = html;
        });
    }

    // Admin yanıt verince "Taleplerim" listesini canlı yenile
    function initFeedbackSocket() {
        if (!window.__socketManager) {
            setTimeout(initFeedbackSocket, 500);
            return;
        }
        window.__socketManager.on('feedback_updated', function () {
            if (document.getElementById('feedback-my-list')) loadMine();
        });
    }

    document.addEventListener('DOMContentLoaded', function () {
        var form = document.getElementById('feedback-form');
        if (!form) return;

        var msgEl = document.getElementById('feedback-message');
        var subjectEl = document.getElementById('feedback-subject');
        var bodyEl = document.getElementById('feedback-msg');

        loadMine();
        initFeedbackSocket();

        form.addEventListener('submit', async function (e) {
            e.preventDefault();
            var typeInput = form.querySelector('input[name="feedback-type"]:checked');
            var type = typeInput ? typeInput.value : '';
            var subject = subjectEl ? subjectEl.value.trim() : '';
            var message = bodyEl ? bodyEl.value.trim() : '';

            if (!type) { showMsg(msgEl, 'Lütfen öneri veya şikayet seçin.', true); return; }
            if (subject.length < 3) { showMsg(msgEl, 'Konu en az 3 karakter olmalıdır.', true); return; }
            if (message.length < 10) { showMsg(msgEl, 'Mesaj en az 10 karakter olmalıdır.', true); return; }

            var btn = form.querySelector('button[type="submit"]');
            var oldText = btn ? btn.textContent : '';
            if (btn) { btn.disabled = true; btn.textContent = 'Gönderiliyor…'; }
            if (msgEl) { msgEl.style.display = 'none'; }

            try {
                var res = await window.submitFeedback({ type: type, subject: subject, message: message });
                if (res && res.success) {
                    showMsg(msgEl, res.message || 'Talebiniz alındı.', false);
                    form.reset();
                    loadMine();
                } else {
                    showMsg(msgEl, (res && res.message) || 'Gönderilemedi.', true);
                }
            } catch (err) {
                showMsg(msgEl, 'Bir hata oluştu, tekrar deneyin.', true);
            } finally {
                if (btn) { btn.disabled = false; btn.textContent = oldText; }
            }
        });
    });
})();
