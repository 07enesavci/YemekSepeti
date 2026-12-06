// CSRF token helper - ys-ui.js yüklendikten sonra kullanılır
window.getCsrfToken = window.getCsrfToken || function() {
    return (window.YsUI && window.YsUI.getCsrfToken) ? window.YsUI.getCsrfToken() : '';
};

// CSRF token'ı garanti eden async helper
window.ensureCsrfToken = window.ensureCsrfToken || async function() {
    if (window.YsUI && window.YsUI.ensureCsrfToken) {
        return await window.YsUI.ensureCsrfToken();
    }
    // Fallback: token yoksa kendin çek
    let token = window.getCsrfToken();
    if (!token) {
        try {
            const base = window.getApiBaseUrl ? window.getApiBaseUrl() : '';
            const res = await fetch(`${base}/api/csrf-token`, { credentials: 'include', cache: 'no-store' });
            if (res.ok) {
                const data = await res.json();
                token = data.token || '';
            }
        } catch (_) {}
    }
    return token;
};

// CSRF token'ı otomatik ekleyen fetch wrapper
// POST/PUT/DELETE/PATCH isteklerinde token yüklenene kadar bekler
window.apiFetch = async function(url, options) {
    options = options || {};
    options.credentials = 'include';
    const method = (options.method || 'GET').toUpperCase();
    if (['POST','PUT','DELETE','PATCH'].includes(method)) {
        options.headers = options.headers || {};
        // Token yüklenene kadar bekle (production race condition önlemi)
        const token = await window.ensureCsrfToken();
        if (token) options.headers['X-CSRF-Token'] = token;
    }
    return fetch(url, options);
};

// /api/auth/me paylaşımlı çağrı: sayfa açılışında header, sepet, yüzen sepet vb. aynı anda soruyordu
// (misafirde konsola 5 ayrı 401 düşüyordu). Sonuç sayfa ömrü boyunca saklanır; /api/auth/* altına
// yapılan her başarılı yazma isteği (giriş, çıkış, kayıt, profil güncelleme...) ve bfcache'ten geri
// dönüş önbelleği sıfırlar. Her çağıran kendi Response kopyasını alır.
window.fetchAuthMe = window.fetchAuthMe || (function() {
    let cached = null;
    let cachedUrl = '';
    window.resetAuthMeCache = function() { cached = null; cachedUrl = ''; };
    window.addEventListener('pageshow', function(e) { if (e.persisted) window.resetAuthMeCache(); });
    return function(baseUrl) {
        const url = (baseUrl || '') + '/api/auth/me';
        if (!cached || cachedUrl !== url) {
            cachedUrl = url;
            const p = fetch(url, { credentials: 'include' });
            cached = p;
            // Ağ hatası kalıcılaşmasın
            p.catch(() => { if (cached === p) window.resetAuthMeCache(); });
        }
        return cached.then((r) => r.clone());
    };
})();

// Genel fetch gözlemcisi: (1) /api/auth/* yazma isteği başarılıysa /me önbelleğini sıfırlar,
// (2) /api isteği 429 (rate limit) dönerse kullanıcıya bir kez uyarı gösterir; aksi halde
// listeler hata vermeden boş görünüyordu.
(function() {
    if (window.__ysFetchObserved) return;
    window.__ysFetchObserved = true;
    const nativeFetch = window.fetch.bind(window);
    let lastRateToast = 0;
    window.fetch = function(input, init) {
        let url = '';
        try { url = typeof input === 'string' ? input : (input && input.url) || String(input); } catch (_) {}
        const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
        return nativeFetch(input, init).then(function(res) {
            try {
                if (url.indexOf('/api/auth/') !== -1 && method !== 'GET' && res.ok && window.resetAuthMeCache) {
                    window.resetAuthMeCache();
                }
                if (res.status === 429 && url.indexOf('/api/') !== -1 && Date.now() - lastRateToast > 5000) {
                    lastRateToast = Date.now();
                    if (window.YsUI && window.YsUI.showToast) {
                        window.YsUI.showToast('Çok fazla istek gönderildi. Lütfen birkaç saniye bekleyip tekrar deneyin.', 'warning', 5000);
                    }
                }
            } catch (_) {}
            return res;
        });
    };
})();

window.getBaseUrl=function() {
    const port=window.location.port;
    // Yalnızca tipik frontend dev portlarından backend'e (3000) yönlendir
    // Uygulama backend üzerinde (3000/3001 vb.) çalışıyorsa relatif kullan ("")
    if (port === '5500' || port === '8080' || port === '5173') {
        return 'http://localhost:3000';
    }
    return '';
};

window.getApiBaseUrl=function() {
    return window.getBaseUrl();
};

window.getSocketBaseUrl=function() {
    const apiBase = window.getApiBaseUrl ? window.getApiBaseUrl() : '';
    if (apiBase && String(apiBase).trim() !== '') return apiBase;
    return window.location.origin || '';
};

window.createAppSocket=function(socketOptions) {
    if (typeof io === 'undefined') return null;
    const defaults = {
        path: '/socket.io',
        withCredentials: true,
        transports: ['polling'],
        upgrade: false,
        reconnection: true
    };
    const mergedOptions = Object.assign({}, defaults, socketOptions || {});
    const socketBaseUrl = window.getSocketBaseUrl ? window.getSocketBaseUrl() : '';
    return io(socketBaseUrl, mergedOptions);
};

const API_BASE_URL=window.getApiBaseUrl();

// Utılıty function
window.formatTL=function(amount) {
    return (amount || 0).toLocaleString('tr-TR', {
        style: 'currency',
        currency: 'TRY',
        minimumFractionDigits: 2,
        maximumFractionDigits: 2
    });
};

// Auth functions
async function loginUser(email, password, rememberMe) {
    try
    {
        const csrfToken = window.getCsrfToken ? window.getCsrfToken() : '';
        const response=await fetch(`${API_BASE_URL}/api/auth/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
            credentials: 'include',
            body: JSON.stringify({ email, password, remember_me: !!rememberMe })
        });
        
        if (!response.ok) 
        {
            const errorData=await response.json().catch(() => ({ message: 'Sunucu hatası' }));
            return { success: false, message: errorData.message || 'Giriş başarısız' };
        }
        
        return await response.json();
    } 
    catch (error) 
    {
        return { success: false, message: 'Sunucuya bağlanılamadı.' };
    }
}

async function registerUser(userData)
{
    try
    {
        const csrfToken = window.getCsrfToken ? window.getCsrfToken() : '';
        const response=await fetch(`${API_BASE_URL}/api/auth/register`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
            credentials: 'include',
            body: JSON.stringify(userData)
        });
        
        if (!response.ok) 
        {
            const errorData=await response.json().catch(() => ({ message: 'Sunucu hatası' }));
            return { success: false, message: errorData.message || 'Kayıt başarısız' };
        }
        
        return await response.json();
    } 
    catch (error) 
    {
        return { success: false, message: 'Sunucuya bağlanılamadı.' };
    }
}

async function forgotPassword(email)
{
    try
    {
        const csrfToken = window.ensureCsrfToken ? await window.ensureCsrfToken() : (window.getCsrfToken ? window.getCsrfToken() : '');
        const response=await fetch(`${API_BASE_URL}/api/auth/forgot-password`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
            credentials: 'include',
            body: JSON.stringify({ email })
        });
        
        if (!response.ok) 
        {
            const errorData=await response.json().catch(() => ({ message: 'Sunucu hatası' }));
            return { success: false, message: errorData.message || 'İşlem başarısız' };
        }
        
        return await response.json();
    } 
    catch (error) 
    {
        return { success: false, message: 'Sunucuya bağlanılamadı.' };
    }
}

async function verifyEmail(email, code, userData, formData) 
{
    try 
    {
        const opts = {
            method: 'POST',
            credentials: 'include'
        };
        if (formData) {
            opts.body = formData;
        } else {
            opts.headers = { 'Content-Type': 'application/json' };
            opts.body = JSON.stringify({ email, code, ...userData });
        }
        const response = await fetch(`${API_BASE_URL}/api/auth/verify-email`, opts);
        
        if (!response.ok) 
        {
            const errorData = await response.json().catch(() => ({ message: 'Sunucu hatası' }));
            return { success: false, message: errorData.message || 'Doğrulama başarısız' };
        }
        
        return await response.json();
    } 
    catch (error) 
    {
        return { success: false, message: 'Sunucuya bağlanılamadı.' };
    }
}

async function submitDocuments(formData) 
{
    const timeoutMs = 60000; // 60 saniye - takılı kalmayı önler
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    try 
    {
        const response = await fetch(`${API_BASE_URL}/api/auth/submit-documents`, {
            method: 'POST',
            credentials: 'include',
            body: formData,
            signal: controller.signal
        });
        clearTimeout(timeoutId);
        var data = {};
        try {
            var text = await response.text();
            if (text && text.trim()) data = JSON.parse(text);
        } catch (_) {}
        if (!response.ok) {
            var msg = data.message || ('Sunucu hata döndü (' + response.status + '). Dosyalar çok büyük olabilir.');
            if (response.status === 520) msg = 'Bağlantı koptu (520). Dosyalarınızı küçültün (her biri 2 MB altı) veya sunucu limitlerini kontrol edin.';
            return { success: false, message: msg };
        }
        return data;
    } 
    catch (error) 
    {
        clearTimeout(timeoutId);
        if (error.name === 'AbortError') {
            return { success: false, message: 'Yükleme zaman aşımına uğradı (60 sn). Dosyalarınızı küçültüp tekrar deneyin.' };
        }
        return { success: false, message: 'Bağlantı koptu. Dosyalar çok büyük olabilir veya sunucu yanıt vermiyor.' };
    }
}

// Alternatif: Base64 JSON ile gönder (520 / multipart sorununda)
async function submitDocumentsJson(documents) {
    const timeoutMs = 60000;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const response = await fetch(`${API_BASE_URL}/api/auth/submit-documents-json`, {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ documents }),
            signal: controller.signal
        });
        clearTimeout(timeoutId);
        var data = {};
        try {
            var text = await response.text();
            if (text && text.trim()) data = JSON.parse(text);
        } catch (_) {}
        if (!response.ok) return { success: false, message: data.message || 'Belgeler yüklenemedi.' };
        return data;
    } catch (error) {
        clearTimeout(timeoutId);
        if (error.name === 'AbortError') return { success: false, message: 'Yükleme zaman aşımına uğradı.' };
        return { success: false, message: 'Bağlantı hatası.' };
    }
}

async function verify2FA(email, code) 
{
    try 
    {
        const response=await fetch(`${API_BASE_URL}/api/auth/verify-2fa`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'include',
            body: JSON.stringify({ email, code })
        });
        
        if (!response.ok) 
        {
            const errorData=await response.json().catch(() => ({ message: 'Sunucu hatası' }));
            return { success: false, message: errorData.message || 'Doğrulama başarısız' };
        }
        
        return await response.json();
    } 
    catch (error) 
    {
        return { success: false, message: 'Sunucuya bağlanılamadı.' };
    }
}

async function resetPassword(token, password, email)
{
    try
    {
        const csrfToken = window.ensureCsrfToken ? await window.ensureCsrfToken() : (window.getCsrfToken ? window.getCsrfToken() : '');
        const response=await fetch(`${API_BASE_URL}/api/auth/reset-password`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
            credentials: 'include',
            body: JSON.stringify({ token, password, email })
        });

        if (!response.ok)
        {
            const errorData=await response.json().catch(() => ({ message: 'Sunucu hatası' }));
            return { success: false, message: errorData.message || 'Şifre sıfırlama başarısız' };
        }

        return await response.json();
    }
    catch (error)
    {
        return { success: false, message: 'Sunucuya bağlanılamadı.' };
    }
}

// Şifre sıfırlama token'ını sayfa açılışında doğrula (süresi dolmuş/kullanılmış linki anında yakalar)
async function validateResetToken(token, email)
{
    try
    {
        const csrfToken = window.ensureCsrfToken ? await window.ensureCsrfToken() : (window.getCsrfToken ? window.getCsrfToken() : '');
        const response=await fetch(`${API_BASE_URL}/api/auth/reset-password/validate`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
            credentials: 'include',
            body: JSON.stringify({ token, email })
        });
        if (!response.ok) return { success: false, valid: false };
        return await response.json();
    }
    catch (error)
    {
        return { success: false, valid: false };
    }
}
window.validateResetToken=validateResetToken;

// Search functions
async function searchSellers(filters = {}) 
{
    try 
    {
        let baseUrl='';
        if(window.getBaseUrl) 
        {
            baseUrl=window.getBaseUrl();
        }
        let url=`${baseUrl}/api/sellers`;
        
        const params=new URLSearchParams();
        if (filters.location) params.append('location', filters.location);
        if (filters.minRating) params.append('rating', filters.minRating);
        
        if (params.toString()) url += '?' + params.toString();
        
        const response=await fetch(url);
        
        if (!response.ok) 
        {
            try 
            {
                const errorData=await response.json();
                if (errorData.sellers && Array.isArray(errorData.sellers)) 
                {
                    return errorData.sellers;
                }
            }
            catch (parseError) 
            {
            }
            return [];
        }
        
        let sellers=await response.json();
        
        if (sellers && typeof sellers === 'object' && !Array.isArray(sellers)) 
        {
            if (sellers.sellers && Array.isArray(sellers.sellers)) 
            {
                sellers = sellers.sellers;
            }
            else if (sellers.success === false) 
            {
                return [];
            }
        }
        
        if (!Array.isArray(sellers)) return [];
        
        if (filters.minRating) 
        {
            sellers = sellers.filter(seller => (seller.rating || 0) >= filters.minRating);
        }
        
        return sellers;
    } 
    catch (error) 
    {
        return [];
    }
}

// Seller functions
async function getSellerDetails(sellerId) 
{
    let baseUrl='';
    if(window.getBaseUrl) 
    {
        baseUrl=window.getBaseUrl();
    }
    const response=await fetch(`${baseUrl}/api/sellers/${sellerId}`);
    
    if (!response.ok) 
    {
        throw new Error('Satıcı bulunamadı');
    }
    
    return await response.json();
}

async function getSellerMenu(sellerId) 
{
    let baseUrl='';
    if(window.getBaseUrl) 
    {
        baseUrl=window.getBaseUrl();
    }
    const response=await fetch(`${baseUrl}/api/sellers/${sellerId}/menu`);
    
    if (!response.ok) 
    {
        throw new Error('Menü bulunamadı');
    }
    
    return await response.json();
}

// Order functions
async function createOrder(cart, address, paymentMethod = 'credit_card', paymentPayload = null, deliveryType = 'delivery', cashPaymentMethod = null) 
{
    try 
    {
        
        if (!cart || !Array.isArray(cart) || cart.length === 0) 
        {
            console.error('Sepet boş');
            return { success: false, message: "Sepet boş." };
        }

        if (!address && deliveryType !== 'pickup') 
        {
            console.error('Adres seçilmemiş');
            return { success: false, message: "Lütfen bir adres seçin." };
        }

        let apiUrl='/api/orders';
        if (API_BASE_URL && API_BASE_URL.trim() !== '') 
        {
            apiUrl = `${API_BASE_URL}/api/orders`;
        }
        
        // Kupon bilgisini ekle
        const orderData = { cart, address, paymentMethod, deliveryType };
        if (paymentMethod === 'cash' && cashPaymentMethod) {
            orderData.cashPaymentMethod = cashPaymentMethod;
        }
        if (paymentPayload && typeof paymentPayload === 'object') {
            orderData.iyzicoCard = paymentPayload.iyzicoCard || undefined;
            orderData.iyzicoSavedCardId = paymentPayload.iyzicoSavedCardId || undefined;
            orderData.iyzicoSavedCardCvc = paymentPayload.iyzicoSavedCardCvc || undefined;
        }
        if (window.appliedCoupon && window.appliedCoupon.code) {
            orderData.couponCode = window.appliedCoupon.code;
        }
        
        const response=await fetch(apiUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'include',
            body: JSON.stringify(orderData)
        });


        if (!response.ok) 
        {
            const errorText=await response.text();
            console.error('API hatası:', response.status, errorText);
            let errorData;
            try 
            {
                errorData = JSON.parse(errorText);
            } 
            catch (e) 
            {
                errorData = { message: errorText || 'Bilinmeyen hata' };
            }
            return { success: false, message: errorData.message || `Hata: ${response.status}` };
        }

        const result=await response.json();
        
        // Backend'den gelen tutarları loglaması
        if (result.subtotal && result.deliveryFee && result.total) 
        {
            
            if (typeof window.getSepetTotals === 'function') 
            {
                const frontendTotals=await window.getSepetTotals();
                const frontendTotal=parseFloat(frontendTotals.toplam.toFixed(2));
                const backendTotal=parseFloat(result.total);
                
                if (Math.abs(frontendTotal - backendTotal) > 0.01) 
                {
                    console.warn('TUTAR FARKI TESPİT EDİLDİ! Frontend: ' + frontendTotal.toFixed(2) + ' TL, Backend: ' + backendTotal.toFixed(2) + ' TL, Fark: ' + Math.abs(frontendTotal - backendTotal).toFixed(2) + ' TL');
                    console.warn('Frontend Subtotal: ' + frontendTotals.ara.toFixed(2) + ' TL, Delivery: ' + frontendTotals.teslimat.toFixed(2) + ' TL');
                    console.warn('Backend Subtotal: ' + result.subtotal + ' TL, Delivery: ' + result.deliveryFee + ' TL');
                }
            }
        }
        
        return result;
    } 
    catch (error) 
    {
        console.error('createOrder hatası:', error);
        console.error('Hata stack:', error.stack);
        return { success: false, message: 'Sunucuya bağlanılamadı: ' + error.message };
    }
}

async function getActiveOrders(userId) 
{
    try 
    {
        if (!userId) 
        {
            return { success: false, message: "Kullanıcı ID gereklidir." };
        }

        const response=await fetch(`${API_BASE_URL}/api/orders/active/${userId}`, {
            method: 'GET',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'include'
        });

        if (!response.ok) 
        {
            return { success: true, data: [] };
        }

        const data=await response.json();
        return { success: true, data: data.data || data };
    } 
    catch (error) 
    {
        return { success: true, data: [] };
    }
}

async function getPastOrders(userId) 
{
    try 
    {
        if (!userId) 
        {
            return { success: false, message: "Kullanıcı ID gereklidir." };
        }

        const response=await fetch(`${API_BASE_URL}/api/orders/past/${userId}`, {
            method: 'GET',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'include'
        });

        if (!response.ok) 
        {
            return { success: true, data: [] };
        }

        const data=await response.json();
        return { success: true, data: data.data || data };
    } 
    catch (error) 
    {
        return { success: true, data: [] };
    }
}

async function cancelOrder(orderId, refundTo) 
{
    try 
    {
        if (!orderId) 
        {
            return { success: false, message: "Sipariş ID gereklidir." };
        }

        const response=await fetch(`${API_BASE_URL}/api/orders/${orderId}/cancel`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'include',
            body: JSON.stringify({ refundTo: refundTo === 'wallet' ? 'wallet' : 'card' })
        });

        const data=await response.json();
        
        if (!response.ok) 
        {
            return { success: false, message: data.message || "Sipariş iptal edilemedi." };
        }

        return data;
    } 
    catch (error) 
    {
        return { success: false, message: "Sunucuya bağlanılamadı: " + error.message };
    }
}

// Admin functions
function getAuthHeaders()
{
    const headers = { 'Content-Type': 'application/json' };
    const csrfToken = window.getCsrfToken ? window.getCsrfToken() : (window.YsUI ? window.YsUI.getCsrfToken() : '');
    if (csrfToken) headers['X-CSRF-Token'] = csrfToken;
    return headers;
}

async function getAllUsers() 
{
    try 
    {
        const response=await fetch(`${API_BASE_URL}/api/admin/users`, {
            method: 'GET',
            headers: getAuthHeaders(),
            credentials: 'include'
        });
        
        if (!response.ok) 
        {
            return [];
        }
        
        const users=await response.json();
        if(Array.isArray(users)) 
        {
            return users;
        }
        if (users && users.data && Array.isArray(users.data)) 
        {
            return users.data;
        }
        return [];
    } 
    catch (error) 
    {
        return [];
    }
}

async function getAllSellers() 
{
    try 
    {
        const response=await fetch(`${API_BASE_URL}/api/admin/sellers`, {
            method: 'GET',
            headers: getAuthHeaders(),
            credentials: 'include'
        });

        if (!response.ok) throw new Error('Satıcılar alınamadı');
        return await response.json();
    } 
    catch (error) 
    {
        return [];
    }
}

async function adminAddUser(userData) 
{
    try 
    {
        const response=await fetch(`${API_BASE_URL}/api/admin/users`, {
            method: 'POST',
            headers: getAuthHeaders(),
            credentials: 'include',
            body: JSON.stringify(userData)
        });

        const data=await response.json();
        
        if (!response.ok) 
        {
            return { success: false, message: data.message || 'Ekleme başarısız' };
        }
        
        return { success: true, user: data.user };
    } 
    catch (error) 
    {
        return { success: false, message: 'Sunucu hatası oluştu.' };
    }
}

async function adminSuspendUser(userId) 
{
    try 
    {
        const response=await fetch(`${API_BASE_URL}/api/admin/users/${userId}/suspend`, {
            method: 'PUT',
            headers: getAuthHeaders(),
            credentials: 'include'
        });

        const data=await response.json();
        
        if (!response.ok) 
        {
            return { success: false, message: data.message };
        }
        
        return { success: true };
    } 
    catch (error) 
    {
        return { success: false, message: 'Bağlantı hatası' };
    }
}

async function adminDeleteUser(userId) 
{
    try 
    {
        const response=await fetch(`${API_BASE_URL}/api/admin/users/${userId}`, {
            method: 'DELETE',
            headers: getAuthHeaders(),
            credentials: 'include'
        });

        const data=await response.json();

        if (!response.ok) 
        {
            return { success: false, message: data.message };
        }
        
        return { success: true };
    } 
    catch (error) 
    {
        return { success: false, message: 'Silme işlemi başarısız.' };
    }
}

async function adminAddCoupon(couponData) 
{
    try 
    {
        const response=await fetch(`${API_BASE_URL}/api/admin/coupons`, {
            method: 'POST',
            headers: getAuthHeaders(),
            credentials: 'include',
            body: JSON.stringify(couponData) 
        });

        const data=await response.json();
        
        if (!response.ok) 
        {
            return { success: false, message: data.message || 'Kupon eklenemedi.' };
        }
        
        return { success: true, message: data.message || 'Kupon başarıyla eklendi.', coupon: data.coupon };
    } 
    catch (error) 
    {
        console.error('Kupon ekleme hatası:', error);
        return { success: false, message: 'Kupon eklenirken bir hata oluştu.' };
    }
}

async function getCoupons()
{
    try
    {
        const response=await fetch(`${API_BASE_URL}/api/admin/coupons`, {
            method: 'GET',
            headers: getAuthHeaders(),
            credentials: 'include'
        });

        if (!response.ok) throw new Error('Kuponlar alınamadı');
        const data = await response.json();
        // API array veya {coupons:[]} formatında dönebilir
        return Array.isArray(data) ? data : (data.coupons || data || []);
    }
    catch (error)
    {
        return [];
    }
}

async function adminUpdateCoupon(couponId, couponData) 
{
    try 
    {
        const response=await fetch(`${API_BASE_URL}/api/admin/coupons/${couponId}`, {
            method: 'PUT',
            headers: getAuthHeaders(),
            credentials: 'include',
            body: JSON.stringify(couponData)
        });
        const data=await response.json();
        if (!response.ok) return { success: false, message: data.message || 'Kupon güncellenemedi.' };
        return { success: true, message: data.message || 'Kupon güncellendi.' };
    } 
    catch (error) 
    {
        return { success: false, message: 'Kupon güncellenirken hata oluştu.' };
    }
}

async function adminDeleteCoupon(couponId) 
{
    try 
    {
        const response=await fetch(`${API_BASE_URL}/api/admin/coupons/${couponId}`, {
            method: 'DELETE',
            headers: getAuthHeaders(),
            credentials: 'include'
        });

        if (!response.ok) return { success: false };
        return { success: true };
    } 
    catch (error) 
    {
        return { success: false };
    }
}

// --- ADMİN SİPARİŞ YÖNETİMİ ---
async function getAdminOrders(opts)
{
    try
    {
        opts = opts || {};
        const params = new URLSearchParams();
        if (opts.group) params.append('group', opts.group);
        if (opts.status) params.append('status', opts.status);
        if (opts.search) params.append('search', opts.search);
        if (opts.page) params.append('page', opts.page);
        if (opts.limit) params.append('limit', opts.limit);
        const qs = params.toString();
        const response=await fetch(`${API_BASE_URL}/api/admin/orders${qs ? '?' + qs : ''}`, {
            credentials: 'include',
            headers: getAuthHeaders()
        });
        if (!response.ok) return { success: false, data: [] };
        return await response.json();
    }
    catch (error)
    {
        return { success: false, data: [] };
    }
}

async function updateAdminOrderStatus(orderId, status)
{
    try
    {
        const response=await fetch(`${API_BASE_URL}/api/admin/orders/${orderId}/status`, {
            method: 'PUT',
            headers: getAuthHeaders(),
            credentials: 'include',
            body: JSON.stringify({ status })
        });
        const data=await response.json().catch(() => ({}));
        if (!response.ok) return { success: false, message: data.message || 'Durum güncellenemedi.' };
        return { success: true, message: data.message || 'Sipariş durumu güncellendi.' };
    }
    catch (error)
    {
        return { success: false, message: 'Sunucuya bağlanılamadı.' };
    }
}
window.getAdminOrders=getAdminOrders;
window.updateAdminOrderStatus=updateAdminOrderStatus;

// --- ÖNERİ / ŞİKAYET (kullanıcı) ---
async function submitFeedback(payload)
{
    try
    {
        const response=await fetch(`${API_BASE_URL}/api/feedback`, {
            method: 'POST',
            headers: getAuthHeaders(),
            credentials: 'include',
            body: JSON.stringify(payload)
        });
        const data=await response.json().catch(() => ({}));
        if (!response.ok) return { success: false, message: data.message || 'Gönderilemedi.' };
        return { success: true, message: data.message || 'Talebiniz alındı.' };
    }
    catch (error)
    {
        return { success: false, message: 'Sunucuya bağlanılamadı.' };
    }
}

async function getMyFeedback()
{
    try
    {
        const response=await fetch(`${API_BASE_URL}/api/feedback/mine`, {
            credentials: 'include',
            headers: getAuthHeaders()
        });
        if (!response.ok) return { success: false, data: [] };
        return await response.json();
    }
    catch (error)
    {
        return { success: false, data: [] };
    }
}
window.submitFeedback=submitFeedback;
window.getMyFeedback=getMyFeedback;

// --- ÖNERİ / ŞİKAYET (admin) ---
async function getAdminFeedback(opts)
{
    try
    {
        opts = opts || {};
        const params = new URLSearchParams();
        if (opts.role) params.append('role', opts.role);
        if (opts.type) params.append('type', opts.type);
        if (opts.status) params.append('status', opts.status);
        if (opts.search) params.append('search', opts.search);
        const qs = params.toString();
        const response=await fetch(`${API_BASE_URL}/api/admin/feedback${qs ? '?' + qs : ''}`, {
            credentials: 'include',
            headers: getAuthHeaders()
        });
        if (!response.ok) return { success: false, data: [] };
        return await response.json();
    }
    catch (error)
    {
        return { success: false, data: [] };
    }
}

async function updateAdminFeedback(id, payload)
{
    try
    {
        const response=await fetch(`${API_BASE_URL}/api/admin/feedback/${id}`, {
            method: 'PUT',
            headers: getAuthHeaders(),
            credentials: 'include',
            body: JSON.stringify(payload || {})
        });
        const data=await response.json().catch(() => ({}));
        if (!response.ok) return { success: false, message: data.message || 'Güncellenemedi.' };
        return { success: true, message: data.message || 'Güncellendi.' };
    }
    catch (error)
    {
        return { success: false, message: 'Sunucuya bağlanılamadı.' };
    }
}
window.getAdminFeedback=getAdminFeedback;
window.updateAdminFeedback=updateAdminFeedback;

// Export to window
window.loginUser=loginUser;
window.registerUser=registerUser;
window.forgotPassword=forgotPassword;
window.verifyEmail=verifyEmail;
window.submitDocuments=submitDocuments;
window.submitDocumentsJson=submitDocumentsJson;
window.verify2FA=verify2FA;
window.searchSellers=searchSellers;
window.getSellerDetails=getSellerDetails;
window.getSellerMenu=getSellerMenu;
window.createOrder=createOrder;
window.getActiveOrders=getActiveOrders;
window.getPastOrders=getPastOrders;
window.cancelOrder=cancelOrder;
window.getAllUsers=getAllUsers;
window.adminAddUser=adminAddUser;
window.adminSuspendUser=adminSuspendUser;
window.adminDeleteUser=adminDeleteUser;
window.getAllSellers=getAllSellers;
window.adminAddCoupon=adminAddCoupon;
window.adminUpdateCoupon=adminUpdateCoupon;
window.getCoupons=getCoupons;
window.adminDeleteCoupon=adminDeleteCoupon;

async function getNotifications(limit) {
    try {
        const response = await fetch(`${API_BASE_URL}/api/notifications?limit=${limit || 20}`, { credentials: 'include', headers: getAuthHeaders() });
        if (!response.ok) return { notifications: [], unreadCount: 0 };
        return await response.json();
    } catch (error) {
        return { notifications: [], unreadCount: 0 };
    }
}
async function markNotificationRead(id) {
    try {
        const response = await fetch(`${API_BASE_URL}/api/notifications/${id}/read`, { method: 'PUT', credentials: 'include', headers: getAuthHeaders() });
        return response.ok;
    } catch (error) {
        return false;
    }
}
async function markAllNotificationsRead() {
    try {
        const response = await fetch(`${API_BASE_URL}/api/notifications/read-all`, { method: 'POST', credentials: 'include', headers: getAuthHeaders() });
        return response.ok;
    } catch (error) {
        return false;
    }
}
async function getFavorites() {
    try {
        const response = await fetch(`${API_BASE_URL}/api/favorites`, { credentials: 'include', headers: getAuthHeaders() });
        if (!response.ok) return [];
        const data = await response.json();
        return data.favorites || [];
    } catch (error) {
        return [];
    }
}
async function addFavorite(sellerId) {
    try {
        const response = await fetch(`${API_BASE_URL}/api/favorites/${sellerId}`, { method: 'POST', credentials: 'include', headers: getAuthHeaders() });
        return await response.json();
    } catch (error) {
        return { success: false, message: 'Sunucuya bağlanılamadı.' };
    }
}
async function removeFavorite(sellerId) {
    try {
        const response = await fetch(`${API_BASE_URL}/api/favorites/${sellerId}`, { method: 'DELETE', credentials: 'include', headers: getAuthHeaders() });
        return await response.json();
    } catch (error) {
        return { success: false, message: 'Sunucuya bağlanılamadı.' };
    }
}
async function checkFavorite(sellerId) {
    try {
        const response = await fetch(`${API_BASE_URL}/api/favorites/check/${sellerId}`, { credentials: 'include', headers: getAuthHeaders() });
        if (!response.ok) return false;
        const data = await response.json();
        return !!data.isFavorite;
    } catch (error) {
        return false;
    }
}
window.getNotifications=getNotifications;
window.markNotificationRead=markNotificationRead;
window.markAllNotificationsRead=markAllNotificationsRead;
window.getFavorites=getFavorites;
window.addFavorite=addFavorite;
window.removeFavorite=removeFavorite;
window.checkFavorite=checkFavorite;
window.resetPassword=resetPassword;