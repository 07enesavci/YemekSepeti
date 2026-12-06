// Güvenlik modülü: şifre değiştirme ve 2FA yönetimi
const BUYER_API = {
    changePassword: async (currentPassword, newPassword) => {
        try {
            const baseUrl = window.getApiBaseUrl ? window.getApiBaseUrl() : (window.getBaseUrl ? window.getBaseUrl() : '');
            const response = await fetch(`${baseUrl}/api/buyer/password`, {
                method: 'PUT',
                credentials: 'include',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ currentPassword, newPassword })
            });
            if (!response.ok) {
                const error = await response.json();
                throw new Error(error.message || 'Şifre değiştirilemedi');
            }
            const data = await response.json();
            return data;
        } catch (error) {
            console.error('Şifre değiştirme hatası:', error);
            throw error;
        }
    },
    get2FAStatus: async () => {
        try {
            const baseUrl = window.getApiBaseUrl ? window.getApiBaseUrl() : (window.getBaseUrl ? window.getBaseUrl() : '');
            const response = await (window.fetchAuthMe ? window.fetchAuthMe(baseUrl) : fetch(`${baseUrl}/api/auth/me`, {
                credentials: 'include'
            }));
            if (!response.ok) {
                throw new Error('Kullanıcı bilgileri alınamadı');
            }
            const data = await response.json();
            return data.user?.two_factor_enabled || false;
        } catch (error) {
            console.error('2FA durumu alma hatası:', error);
            return false;
        }
    },
    toggle2FA: async (enabled) => {
        try {
            const baseUrl = window.getApiBaseUrl ? window.getApiBaseUrl() : (window.getBaseUrl ? window.getBaseUrl() : '');
            const response = await fetch(`${baseUrl}/api/auth/toggle-2fa`, {
                method: 'PUT',
                credentials: 'include',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ enabled })
            });
            if (!response.ok) {
                const error = await response.json();
                throw new Error(error.message || '2FA ayarı değiştirilemedi');
            }
            const data = await response.json();
            return data;
        } catch (error) {
            console.error('2FA değiştirme hatası:', error);
            throw error;
        }
    }
};

// Başlatma: DOM yüklendiğinde olaylar bağlanır
document.addEventListener('DOMContentLoaded', async () => {
    const changePasswordForm = document.getElementById('change-password-form');
    const changePasswordBtn = document.getElementById('change-password-btn');
    const logoutBtn = document.getElementById('logout-btn');
    const twoFactorToggle = document.getElementById('2fa-toggle');
    const twoFactorStatusText = document.getElementById('2fa-status-text');

    // 2FA durumunu yükle
    if (twoFactorToggle && twoFactorStatusText) {
        try {
            const isEnabled = await BUYER_API.get2FAStatus();
            twoFactorToggle.checked = isEnabled;
            twoFactorStatusText.textContent = isEnabled ? '✅ Açık' : '❌ Kapalı';
        } catch (error) {
            console.error('2FA durumu yüklenemedi:', error);
            twoFactorStatusText.textContent = '❌ Yüklenemedi';
        }

        // 2FA değişikliği öncesi kullanıcıdan onay alınır
        twoFactorToggle.addEventListener('change', async (e) => {
            const enabled = e.target.checked;
            const originalChecked = !enabled;
            
            const confirmMessage = enabled 
                ? 'İki faktörlü kimlik doğrulamayı açmak istediğinize emin misiniz? Giriş yaparken email adresinize kod gönderilecektir.'
                : 'İki faktörlü kimlik doğrulamayı kapatmak istediğinize emin misiniz?';
            
            const isConfirmed = await window.showConfirm(confirmMessage);
            if (!isConfirmed) {
                e.target.checked = originalChecked;
                return;
            }

            try {
                const response = await BUYER_API.toggle2FA(enabled);
                if (response.success) {
                    twoFactorStatusText.textContent = enabled ? '✅ Açık' : '❌ Kapalı';
                    window.showAlert(response.message || `2FA ${enabled ? 'açıldı' : 'kapatıldı'}.`);
                } else {
                    e.target.checked = originalChecked;
                    window.showAlert(response.message || '2FA ayarı değiştirilemedi.');
                }
            } catch (error) {
                e.target.checked = originalChecked;
                window.showAlert('2FA ayarı değiştirilemedi: ' + error.message);
            }
        });
    }

    // Şifre formu: geçerli doğrulamalar ve buton geçici olarak devre dışı
    if (changePasswordForm) {
        changePasswordForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            
            const currentPassword = document.getElementById('current-password').value;
            const newPassword = document.getElementById('new-password').value;
            const confirmPassword = document.getElementById('confirm-password').value;

            // Boşluk, uzunluk ve eşleşme kontrolleri
            if (!currentPassword || !newPassword || !confirmPassword) {
                alert('Lütfen tüm alanları doldurun.');
                return;
            }

            // Standart şifre politikası: en az 8 karakter, 1 büyük harf, 1 rakam
            var pwCheck = window.YsUI ? window.YsUI.validatePassword(newPassword) : { ok: newPassword.length >= 8, msg: 'Yeni şifre en az 8 karakter olmalıdır.' };
            if (!pwCheck.ok) {
                alert(pwCheck.msg);
                return;
            }

            if (newPassword !== confirmPassword) {
                alert('Yeni şifre ve şifre tekrarı eşleşmiyor.');
                return;
            }

            if (currentPassword === newPassword) {
                alert('Yeni şifre mevcut şifrenizle aynı olamaz.');
                return;
            }

            const originalText = changePasswordBtn.textContent;
            changePasswordBtn.textContent = 'Değiştiriliyor...';
            changePasswordBtn.disabled = true;

            try {
                const response = await BUYER_API.changePassword(currentPassword, newPassword);

                if (response.success) {
                    alert(response.message || 'Şifreniz başarıyla değiştirildi. Lütfen yeni şifrenizle tekrar giriş yapın.');
                    changePasswordForm.reset();
                } else {
                    alert('Şifre değiştirilemedi: ' + (response.message || 'Bilinmeyen hata'));
                }
            } catch (error) {
                console.error('Şifre değiştirme hatası:', error);
                alert('Şifre değiştirilemedi: ' + error.message);
            } finally {
                changePasswordBtn.textContent = originalText;
                changePasswordBtn.disabled = false;
            }
        });
    }

    if (logoutBtn) {
        logoutBtn.addEventListener('click', (e) => {
            e.preventDefault();
            if (window.logout) {
                window.logout();
            } else {
                alert("Başarıyla çıkış yaptınız.");
                const baseUrl = window.getBaseUrl ? window.getBaseUrl() : '';
                window.location.href = `${baseUrl}/`;
            }
        });
    }
});

