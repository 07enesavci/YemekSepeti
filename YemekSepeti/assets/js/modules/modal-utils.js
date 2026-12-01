window.showConfirm = function(message) {
    return new Promise((resolve) => {
        let modal = document.getElementById('custom-confirm-modal');
        if (!modal) {
            const modalHtml = `
                <div id="custom-confirm-modal" class="modal-overlay" data-hidden data-s="s9c7e">
                    <div class="modal-content" data-s="s84f4">
                        <h3 data-s="s9d5b">Onay Gerekli</h3>
                        <p id="custom-confirm-message" data-s="sf8fb"></p>
                        <div data-s="sd95e">
                            <button id="custom-confirm-cancel" class="btn" data-s="s63a0">İPTAL</button>
                            <button id="custom-confirm-ok" class="btn" data-s="sf554">TAMAM</button>
                        </div>
                    </div>
                </div>
            `;
            document.body.insertAdjacentHTML('beforeend', modalHtml);
            modal = document.getElementById('custom-confirm-modal');
        }

        const msgEl = document.getElementById('custom-confirm-message');
        if (msgEl) msgEl.textContent = message;
        
        modal.style.display = 'flex';
        // Trigger reflow for animation
        void modal.offsetWidth;
        const content = modal.querySelector('.modal-content');
        if (content) {
            content.style.transform = 'translateY(0)';
            content.style.opacity = '1';
        }

        const okBtn = document.getElementById('custom-confirm-ok');
        const cancelBtn = document.getElementById('custom-confirm-cancel');

        const newOkBtn = okBtn.cloneNode(true);
        const newCancelBtn = cancelBtn.cloneNode(true);
        okBtn.parentNode.replaceChild(newOkBtn, okBtn);
        cancelBtn.parentNode.replaceChild(newCancelBtn, cancelBtn);

        const closeModal = (result) => {
            if (content) {
                content.style.transform = 'translateY(-20px)';
                content.style.opacity = '0';
            }
            setTimeout(() => {
                modal.style.display = 'none';
                resolve(result);
            }, 200); // Wait for transition
        };

        newCancelBtn.addEventListener('click', () => closeModal(false));
        newOkBtn.addEventListener('click', () => closeModal(true));
    });
};

window.showAlert = function(message) {
    return new Promise((resolve) => {
        let modal = document.getElementById('custom-alert-modal');
        if (!modal) {
            const modalHtml = `
                <div id="custom-alert-modal" class="modal-overlay" data-hidden data-s="s9c7e">
                    <div class="modal-content" data-s="s84f4">
                        <h3 data-s="s9d5b">Bilgilendirme</h3>
                        <p id="custom-alert-message" data-s="sf8fb"></p>
                        <div data-s="s1f7a">
                            <button id="custom-alert-ok" class="btn" data-s="s612f">TAMAM</button>
                        </div>
                    </div>
                </div>
            `;
            document.body.insertAdjacentHTML('beforeend', modalHtml);
            modal = document.getElementById('custom-alert-modal');
        }

        const msgEl = document.getElementById('custom-alert-message');
        if (msgEl) msgEl.textContent = message;
        
        // Save to session storage in case of immediate page reload
        try {
            sessionStorage.setItem('ys_pending_alert', message);
        } catch (e) {}

        modal.style.display = 'flex';
        // Trigger reflow for animation
        void modal.offsetWidth;
        const content = modal.querySelector('.modal-content');
        if (content) {
            content.style.transform = 'translateY(0)';
            content.style.opacity = '1';
        }

        const okBtn = document.getElementById('custom-alert-ok');
        const newOkBtn = okBtn.cloneNode(true);
        okBtn.parentNode.replaceChild(newOkBtn, okBtn);

        const closeModal = () => {
            try {
                sessionStorage.removeItem('ys_pending_alert');
            } catch (e) {}
            
            if (content) {
                content.style.transform = 'translateY(-20px)';
                content.style.opacity = '0';
            }
            setTimeout(() => {
                modal.style.display = 'none';
                resolve(true);
            }, 200); // Wait for transition
        };

        newOkBtn.addEventListener('click', closeModal);
    });
};

// Override native window.alert globally
window.alert = function(msg) {
    window.showAlert(msg);
};

// Check for pending alerts immediately when this script runs
try {
    const pendingMsg = sessionStorage.getItem('ys_pending_alert');
    if (pendingMsg) {
        sessionStorage.removeItem('ys_pending_alert');
        // Wait for DOM to be ready before showing
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', () => window.showAlert(pendingMsg));
        } else {
            window.showAlert(pendingMsg);
        }
    }
} catch (e) {}

/**
 * Şifre soran onay penceresi (hesap silme gibi kritik işlemler için yeniden doğrulama).
 * @returns {Promise<string|null>} girilen şifre veya iptal edilirse null
 */
window.showPasswordPrompt = function(message, okText) {
    return new Promise((resolve) => {
        let modal = document.getElementById('custom-password-modal');
        if (!modal) {
            modal = document.createElement('div');
            modal.id = 'custom-password-modal';
            modal.className = 'modal-overlay ys-password-modal';
            modal.innerHTML =
                '<div class="modal-content ys-password-modal-content" role="dialog" aria-modal="true" aria-labelledby="custom-password-title">' +
                '  <h3 id="custom-password-title">Şifrenizi Doğrulayın</h3>' +
                '  <p id="custom-password-message"></p>' +
                '  <input type="password" id="custom-password-input" class="form-input" autocomplete="current-password" placeholder="Mevcut şifreniz">' +
                '  <div class="ys-password-modal-actions">' +
                '    <button type="button" id="custom-password-cancel" class="btn btn-secondary">İptal</button>' +
                '    <button type="button" id="custom-password-ok" class="btn btn-danger"></button>' +
                '  </div>' +
                '</div>';
            document.body.appendChild(modal);
        }
        const input = modal.querySelector('#custom-password-input');
        modal.querySelector('#custom-password-message').textContent = message || '';
        modal.querySelector('#custom-password-ok').textContent = okText || 'Onayla';
        input.value = '';
        modal.style.display = 'flex';
        input.focus();

        const close = (value) => {
            modal.style.display = 'none';
            input.value = '';
            modal.removeEventListener('click', onClick);
            input.removeEventListener('keydown', onKey);
            resolve(value);
        };
        const onClick = (e) => {
            if (e.target.id === 'custom-password-cancel' || e.target === modal) close(null);
            else if (e.target.id === 'custom-password-ok') close(input.value || null);
        };
        const onKey = (e) => {
            if (e.key === 'Enter') close(input.value || null);
            if (e.key === 'Escape') close(null);
        };
        modal.addEventListener('click', onClick);
        input.addEventListener('keydown', onKey);
    });
};
