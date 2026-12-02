// Satıcı profil: bilgi, menü ve sekmelerin yüklenmesi
function getSellerIdFromUrl() {
    const pathParts = window.location.pathname.split('/');
    const sellerProfileIndex = pathParts.indexOf('seller-profile');
    if (sellerProfileIndex !== -1 && pathParts[sellerProfileIndex + 1]) {
        return pathParts[sellerProfileIndex + 1];
    }
    const urlParams = new URLSearchParams(window.location.search);
    return urlParams.get('id');
}

async function loadSellerProfile() {
    const sellerId = getSellerIdFromUrl();
    
    if (!sellerId) {
        console.error('Satıcı ID bulunamadı');
        document.querySelector('.seller-header').innerHTML = '<p data-s="sf9f0">Satıcı bulunamadı.</p>';
        return;
    }

    try {
        const baseUrl = window.getBaseUrl ? window.getBaseUrl() : '';
        
        const sellerResponse = await fetch(`${baseUrl}/api/sellers/${sellerId}`);
        if (!sellerResponse.ok) {
            throw new Error('Satıcı bilgileri yüklenemedi');
        }
        const seller = await sellerResponse.json();
        

        const sellerNameEl = document.getElementById('seller-name');
        const sellerRatingEl = document.getElementById('seller-rating');
        const sellerLogoEl = document.querySelector('.seller-logo');
        const sellerBannerEl = document.querySelector('.seller-banner');
        
        if (sellerNameEl) {
            sellerNameEl.textContent = (seller.name || 'Satıcı Adı') + (seller.isOpen === false ? ' (KAPALI)' : '');
        }
        
        if (sellerRatingEl) {
            const ratingText = `⭐ ${seller.rating || 0} (${seller.totalReviews || 0} Yorum) - ${seller.location || ''}`;
            sellerRatingEl.textContent = ratingText;
        }
        
        // Skeleton'ları gizle
        const logoSkeleton = document.getElementById('seller-logo-skeleton');
        if (logoSkeleton) logoSkeleton.style.display = 'none';

        if (sellerLogoEl) {
            const sellerName = (seller.name || 'Satıcı').substring(0, 15);
            const svgFallback = `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120"><rect width="120" height="120" fill="#667eea"/><text x="50%" y="50%" font-family="Arial" font-size="16" fill="white" text-anchor="middle" dominant-baseline="middle">${sellerName}</text></svg>`)}`;

            let logoUrl = seller.imageUrl;
            const isValidLogo = logoUrl && logoUrl.trim() !== '' &&
                !logoUrl.includes('via.placeholder.com') && !logoUrl.includes('placeholder.com');

            sellerLogoEl.style.display = 'block'; // skeleton'ı geç, logoyu göster
            sellerLogoEl.alt = seller.name || 'Satıcı Logosu';
            sellerLogoEl.onerror = function() { this.onerror = null; this.src = svgFallback; };

            if (isValidLogo) {
                sellerLogoEl.src = logoUrl + (logoUrl.includes('?') ? '&' : '?') + '_t=' + Date.now();
            } else {
                sellerLogoEl.src = svgFallback;
            }
        }

        if (sellerBannerEl) {
            // Skeleton arka planını temizle
            sellerBannerEl.innerHTML = '';
            sellerBannerEl.removeAttribute('data-skeleton-bg');

            let bannerUrl = seller.bannerUrl;
            const isValidBanner = bannerUrl && bannerUrl.trim() !== '' &&
                !bannerUrl.includes('via.placeholder.com') && !bannerUrl.includes('placeholder.com');

            if (isValidBanner) {
                const ts = bannerUrl.includes('?') ? '&_t=' : '?_t=';
                sellerBannerEl.style.backgroundImage = `linear-gradient(rgba(0,0,0,0.15), rgba(0,0,0,0.45)), url('${bannerUrl}${ts}${Date.now()}')`;
                sellerBannerEl.style.backgroundSize = 'cover';
                sellerBannerEl.style.backgroundPosition = 'center';
            } else {
                sellerBannerEl.style.background = 'linear-gradient(135deg, #667eea 0%, #764ba2 100%)';
            }
        }

        await loadSellerMenu(sellerId, seller); // Pass seller parameter here
        await loadSellerReviews(sellerId);
        initializeTabs();
        
    } catch (error) {
        console.error('Satıcı profili yüklenirken hata:', error);
        document.querySelector('.seller-header').innerHTML = '<p data-s="sf9f0">Satıcı bilgileri yüklenirken bir hata oluştu.</p>';
    }
}

async function loadSellerReviews(sellerId) {
    const reviewsContent = document.getElementById('reviews-content');
    if (!reviewsContent) return;
    const baseUrl = window.getBaseUrl ? window.getBaseUrl() : '';
    reviewsContent.innerHTML = '<p data-s="see32">Yorumlar yükleniyor...</p>';
    try {
        const res = await fetch(baseUrl + '/api/reviews/seller/' + sellerId);
        const data = await res.json();
        const reviews = data.reviews || [];
        const averageRating = data.averageRating != null ? data.averageRating : 0;
        let reviewableOrders = [];
        // Değerlendirilebilir sipariş yalnızca giriş yapmış alıcı için sorulur (misafirde her ziyarette 401 dönüyordu)
        if (window.__userRole === 'buyer') try {
            const ordRes = await fetch(baseUrl + '/api/orders/reviewable?seller_id=' + sellerId, { credentials: 'include' });
            const ordData = await ordRes.json();
            if (ordData.success && ordData.orders && ordData.orders.length > 0) reviewableOrders = ordData.orders;
        } catch (e) {}

        let html = '<div class="card"><div class="card-content">';
        html += '<p data-s="sc2c0"><strong>Ortalama puan:</strong> ';
        for (let i = 1; i <= 5; i++) html += (i <= averageRating ? '★' : '☆');
        html += ' ' + averageRating.toFixed(1) + '</p>';

        if (reviewableOrders.length > 0) {
            html += '<div class="review-form-card" data-s="s5f01">';
            html += '<h4 data-s="s3475">Değerlendir</h4>';
            html += '<form id="review-form">';
            html += '<input type="hidden" name="seller_id" value="' + escHtml(sellerId) + '">';
            html += '<div data-s="s9420"><label>Sipariş seçin</label><select name="order_id" class="form-input" data-s="s1600">';
            reviewableOrders.forEach(function(o) {
                html += '<option value="' + o.order_id + '">#' + (o.order_number || o.order_id) + ' - ' + (o.date || '') + '</option>';
            });
            html += '</select></div>';
            html += '<div data-s="s9420"><label>Puan (1-5)</label><select name="rating" class="form-input" data-s="s1600">';
            for (let r = 1; r <= 5; r++) html += '<option value="' + r + '">' + r + ' yıldız</option>';
            html += '</select></div>';
            html += '<div data-s="s9420"><label>Yorum (isteğe bağlı)</label><textarea name="comment" class="form-input" rows="2" data-s="s1600"></textarea></div>';
            html += '<button type="submit" class="btn btn-primary">Gönder</button></form></div>';
        }

        html += '<div data-s="s22bb">';
        html += '<h4 data-s="s2a0c">Yorumlar</h4>';
        if (reviews.length > 1) {
            html += '<div data-s="scdb5">';
            html += '<button class="btn btn-sm btn-secondary sp-sort-btn sp-sort-active" data-sort="date-desc">📅 En Yeni</button>';
            html += '<button class="btn btn-sm btn-secondary sp-sort-btn" data-sort="date-asc">📅 En Eski</button>';
            html += '<button class="btn btn-sm btn-secondary sp-sort-btn" data-sort="rating-desc">⭐ Puan Yüksek</button>';
            html += '<button class="btn btn-sm btn-secondary sp-sort-btn" data-sort="rating-asc">⭐ Puan Düşük</button>';
            html += '</div>';
        }
        html += '</div>';
        html += '<div id="sp-reviews-body"></div>';
        html += '</div></div>';

        reviewsContent.innerHTML = html;

        function sortAndRender(sort) {
            const arr = reviews.slice();
            if (sort === 'date-desc') arr.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
            else if (sort === 'date-asc') arr.sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
            else if (sort === 'rating-desc') arr.sort((a, b) => b.rating - a.rating || new Date(b.createdAt) - new Date(a.createdAt));
            else if (sort === 'rating-asc') arr.sort((a, b) => a.rating - b.rating || new Date(b.createdAt) - new Date(a.createdAt));

            const body = document.getElementById('sp-reviews-body');
            if (!body) return;
            if (arr.length === 0) { body.innerHTML = '<p data-s="s0ce4">Henüz yorum yok.</p>'; return; }
            body.innerHTML = arr.map(function(r) {
                let stars = '';
                for (let i = 1; i <= 5; i++) stars += (i <= r.rating ? '★' : '☆');
                let out = '<div data-s="sc910">';
                out += '<div data-s="se23d">' + stars + ' <strong>' + escapeHtml(r.userName) + '</strong> <span data-s="sbcba">' + (r.createdAt ? new Date(r.createdAt).toLocaleDateString('tr-TR') : '') + '</span></div>';
                if (r.comment) out += '<p data-s="sb168">' + escapeHtml(r.comment) + '</p>';
                if (r.sellerReply) {
                    out += '<div data-s="sda15">';
                    out += '<div data-s="s2570"><strong>🏪 Satıcı yanıtı</strong>' + (r.sellerReplyAt ? ' · ' + new Date(r.sellerReplyAt).toLocaleDateString('tr-TR') : '') + '</div>';
                    out += '<p data-s="saacc">' + escapeHtml(r.sellerReply) + '</p>';
                    out += '</div>';
                }
                out += '</div>';
                return out;
            }).join('');
        }

        sortAndRender('date-desc');

        reviewsContent.querySelectorAll('.sp-sort-btn').forEach(function(btn) {
            btn.addEventListener('click', function() {
                reviewsContent.querySelectorAll('.sp-sort-btn').forEach(b => {
                    b.classList.remove('sp-sort-active');
                    b.style.background = '';
                    b.style.color = '';
                    b.style.borderColor = '';
                });
                btn.classList.add('sp-sort-active');
                btn.style.background = 'var(--primary-color,#e74c3c)';
                btn.style.color = '#fff';
                btn.style.borderColor = 'var(--primary-color,#e74c3c)';
                sortAndRender(btn.dataset.sort);
            });
        });
        // Set initial active style
        var firstSort = reviewsContent.querySelector('.sp-sort-btn.sp-sort-active');
        if (firstSort) { firstSort.style.background = 'var(--primary-color,#e74c3c)'; firstSort.style.color = '#fff'; firstSort.style.borderColor = 'var(--primary-color,#e74c3c)'; }

        var form = document.getElementById('review-form');
        if (form) {
            form.addEventListener('submit', function(e) {
                e.preventDefault();
                var orderId = form.querySelector('[name="order_id"]').value;
                var rating = form.querySelector('[name="rating"]').value;
                var comment = (form.querySelector('[name="comment"]').value || '').trim();
                fetch(baseUrl + '/api/reviews', {
                    method: 'POST',
                    credentials: 'include',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ order_id: parseInt(orderId, 10), rating: parseInt(rating, 10), comment: comment || null })
                }).then(function(res) { return res.json(); }).then(function(data) {
                    if (data.success) {
                        alert('Değerlendirmeniz kaydedildi.');
                        loadSellerReviews(sellerId);
                    } else {
                        alert(data.message || 'Kaydedilemedi.');
                    }
                }).catch(function() { alert('Bir hata oluştu.'); });
            });
        }
    } catch (e) {
        reviewsContent.innerHTML = '<div class="card"><div class="card-content"><p data-s="s0ce4">Yorumlar yüklenemedi.</p></div></div>';
    }
}
function escapeHtml(s) {
    if (!s) return '';
    var d = document.createElement('div');
    d.textContent = s;
    return d.innerHTML;
}

function initializeTabs() {
    const tabLinks = document.querySelectorAll('.tab-link');
    const tabContents = document.querySelectorAll('.tab-content');

    const activateTab = (targetTab) => {
        tabLinks.forEach(l => l.classList.remove('active'));
        tabContents.forEach(c => {
            c.classList.remove('active');
            c.style.display = 'none';
        });

        const link = document.querySelector(`.tab-link[data-tab="${targetTab}"]`);
        const targetContent = document.getElementById(`${targetTab}-content`);
        if (link) link.classList.add('active');
        if (targetContent) {
            targetContent.classList.add('active');
            targetContent.style.display = 'block';
        }
    };

    tabLinks.forEach(link => {
        link.addEventListener('click', (e) => {
            e.preventDefault();
            const targetTab = link.getAttribute('data-tab');
            activateTab(targetTab);
        });
    });

    // URL parametresi ile varsayılan sekmeyi seç
    const urlTab = new URLSearchParams(window.location.search).get('tab');
    if (urlTab && document.getElementById(`${urlTab}-content`)) {
        activateTab(urlTab);
    } else {
        activateTab('menu');
    }
}

async function loadSellerMenu(sellerId, seller) {
    try {
        const baseUrl = window.getBaseUrl ? window.getBaseUrl() : '';
        const urlParams = new URLSearchParams(window.location.search);
        const mode = urlParams.get('mode');
        const modeParam = mode === 'uzak_mesafe' && seller && seller.uzakMesafeEnabled ? '?mode=uzak_mesafe' : '';
        const menuResponse = await fetch(`${baseUrl}/api/sellers/${sellerId}/menu${modeParam}`);
        
        if (!menuResponse.ok) {
            throw new Error('Menü yüklenemedi');
        }
        
        const responseData = await menuResponse.json();
        const menuContent = document.getElementById('menu-content');
        if (!menuContent) {
            return;
        }

        let menu;
        if (Array.isArray(responseData)) {
            menu = responseData;
        } else if (responseData && Array.isArray(responseData.menu)) {
            menu = responseData.menu;
        } else {
            menu = [];
        }

        if (menu.length === 0) {
            menuContent.innerHTML = '<p data-s="see32">Henüz menü eklenmemiş.</p>';
            return;
        }

        const menuByCategory = {};
        menu.forEach(item => {
            if (!menuByCategory[item.category]) {
                menuByCategory[item.category] = [];
            }
            menuByCategory[item.category].push(item);
        });

        let menuHTML = '';
        for (const [category, items] of Object.entries(menuByCategory)) {
            menuHTML += `
                <h3 class="category-title" data-s="s826d">${escHtml(category)}</h3>
                <div class="menu-grid" data-s="s3031">
            `;
            
            items.forEach(item => {
                const safeItemName = (item.name || 'Yemek')
                    .replace(/&/g, '&amp;')
                    .replace(/</g, '&lt;')
                    .replace(/>/g, '&gt;')
                    .replace(/"/g, '&quot;')
                    .replace(/'/g, '&#39;');
                
                let itemImageUrl = item.imageUrl;
                if (!itemImageUrl || 
                    itemImageUrl.trim() === '' ||
                    itemImageUrl.includes('via.placeholder.com') ||
                    itemImageUrl.includes('placeholder.com')) {
                    const itemName = (item.name || 'Yemek').substring(0, 20);
                    itemImageUrl = `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="250" height="150"><rect width="250" height="150" fill="#f0f0f0"/><text x="50%" y="50%" font-family="Arial" font-size="18" fill="#666" text-anchor="middle" dominant-baseline="middle">${itemName}</text></svg>`)}`;
                } else {
                    itemImageUrl = itemImageUrl.trim();
                    if (itemImageUrl.startsWith('/uploads/')) {
                        const baseUrl = window.getBaseUrl ? window.getBaseUrl() : '';
                        itemImageUrl = `${baseUrl}${itemImageUrl}`;
                    }
                    // Önbellek kırmak için zaman damgası ekle
                    const separator = itemImageUrl.includes('?') ? '&' : '?';
                    itemImageUrl = itemImageUrl + separator + '_t=' + Date.now();
                    // XSS önlemi: URL attribute içine gömülmeden önce HTML-kıran karakterler escape edilir
                    itemImageUrl = itemImageUrl
                        .replace(/&/g, '&amp;')
                        .replace(/</g, '&lt;')
                        .replace(/>/g, '&gt;')
                        .replace(/"/g, '&quot;')
                        .replace(/'/g, '&#39;');
                }
                
                let cartButtonHtml = '';
                if (seller.isOpen === false) {
                    cartButtonHtml = `<button class="btn btn-secondary btn-full" disabled data-s="sa001">Dükkan Kapalı</button>`;
                } else if (!item.isAvailable) {
                    cartButtonHtml = `<button class="btn btn-secondary btn-full" disabled data-s="sa001">Tükendi</button>`;
                } else {
                    cartButtonHtml = `<button class="btn btn-primary btn-full sepete-ekle-btn" data-item-id="${item.id}" data-seller-id="${sellerId}" data-quantity="1" data-s="s7154"><span class="btn-label">Sepete Ekle</span><span class="food-anim" aria-hidden="true"><svg viewBox="0 0 24 20" width="24" height="20" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M7.5 8.5Q6.5 6.5 7.5 4.5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/><path d="M12 7.5Q11 5.5 12 3.5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/><path d="M16.5 8.5Q15.5 6.5 16.5 4.5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/><path d="M3 14Q3 9 12 9Q21 9 21 14Z" fill="currentColor"/><ellipse cx="12" cy="14.5" rx="9" ry="2.2" fill="currentColor"/></svg></span><span class="cart-anim" aria-hidden="true"><svg viewBox="0 0 36 26" width="30" height="22" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M1 2.5H6L10 18.5H25.5L28.5 7.5L7.5 7.5" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><circle cx="11.5" cy="23" r="2" stroke="currentColor" stroke-width="1.5"/><circle cx="24" cy="23" r="2" stroke="currentColor" stroke-width="1.5"/><path class="cart-tick" d="M14.5 13.5L16.5 15.5L21.5 10.5" stroke="#FFD700" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" data-s="s6bb8"/></svg></span></button>`;
                }

                menuHTML += `
                    <div class="menu-item" data-s="${item.isAvailable ? 's0a64' : 'sb3c4'}">
                        <div data-s="sa3f2">
                            <img src="${escHtml(itemImageUrl)}" 
                                 alt="${safeItemName}" 
                                 data-s="${item.isAvailable ? 'sb19d' : 's7564'}"
                                 data-fallback="next">
                            <div data-hidden data-s="sf151">${safeItemName}</div>
                            ${item.isUzakMesafe ? '<div data-s="s5938">📦 Uzak Mesafe</div>' : ''}
                        </div>
                        <h4 data-s="sa736">${safeItemName}</h4>
                        <p data-s="s7786">${escHtml(item.description)}</p>
                        <p data-s="sa0ba">${parseFloat(item.price || 0).toFixed(2)} ₺</p>
                        ${item.isUzakMesafe ? '<div data-s="s3358"><span>📦</span><span>Bu ürün <strong>uzak mesafe kargo</strong> ile gönderilir. Teslimat süresi farklılık gösterebilir.</span></div>' : ''}
                        ${cartButtonHtml}
                    </div>
                `;
            });
            
            menuHTML += '</div>';
        }

        menuContent.innerHTML = menuHTML;
        
        // Inline onclick yerine modern event listener kullan
        setTimeout(function() {
            var addToCartButtons = menuContent.querySelectorAll('.sepete-ekle-btn');

            // GSAP başlangıç pozisyonlarını ayarla
            if (typeof gsap !== 'undefined') {
                addToCartButtons.forEach(function(btn) {
                    var foodEl = btn.querySelector('.food-anim');
                    var cartEl = btn.querySelector('.cart-anim');
                    var tickEl = btn.querySelector('.cart-tick');
                    if (foodEl) gsap.set(foodEl, { xPercent: -50, yPercent: -50, y: 20, scale: 0, opacity: 0 });
                    if (cartEl) gsap.set(cartEl, { xPercent: -50, yPercent: -50, x: -60, opacity: 0 });
                    if (tickEl) gsap.set(tickEl, { strokeDashoffset: 10 });
                });
            }

            addToCartButtons.forEach(function(button) {
                var mealId = button.getAttribute('data-item-id');
                var sellerId = button.getAttribute('data-seller-id');
                var quantity = button.getAttribute('data-quantity');
                
                if (mealId && sellerId) {
                    button.addEventListener('click', function(e) {
                        e.preventDefault();
                        e.stopPropagation();
                        addToCart(parseInt(mealId), parseInt(sellerId), parseInt(quantity) || 1);

                            if (typeof gsap !== 'undefined' && button.classList.contains('sepete-ekle-btn') && !button.classList.contains('animating')) {
                                var lbl = button.querySelector('.btn-label');
                                var foodEl = button.querySelector('.food-anim');
                                var cartEl = button.querySelector('.cart-anim');
                                var tickEl = button.querySelector('.cart-tick');

                                if (lbl && foodEl && cartEl) {
                                    button.classList.add('animating');
                                    button.disabled = true;

                                    var tl = gsap.timeline({
                                        onComplete: function() {
                                            button.classList.remove('animating');
                                            button.disabled = false;
                                        }
                                    });

                                    // Yazı solar
                                    tl.to(lbl, { opacity: 0, x: -10, duration: 0.2, ease: 'power1.in' });

                                    // Yemek ikonu yükselir
                                    tl.fromTo(foodEl,
                                        { xPercent: -50, yPercent: -50, y: 20, scale: 0, opacity: 0 },
                                        { y: 0, scale: 1, opacity: 1, duration: 0.38, ease: 'back.out(1.7)' },
                                        0.1
                                    );

                                    // Yemek hafifçe zıplar
                                    tl.to(foodEl, { y: -7, duration: 0.18, ease: 'power1.out' });

                                    // Yemek düşer ve solar
                                    tl.to(foodEl, { y: 20, scale: 0.4, opacity: 0, duration: 0.28, ease: 'power3.in' });

                                    // Sepet soldan kayar
                                    tl.fromTo(cartEl,
                                        { xPercent: -50, yPercent: -50, x: -60, opacity: 0 },
                                        { x: 0, opacity: 1, duration: 0.28, ease: 'power2.out' },
                                        '-=0.08'
                                    );

                                    // Tik çizilir
                                    if (tickEl) {
                                        tl.to(tickEl, { strokeDashoffset: 0, duration: 0.22, ease: 'none' }, '+=0.05');
                                    }

                                    // Sepet hafif zıplar
                                    tl.to(cartEl, { y: 3, duration: 0.09 });
                                    tl.to(cartEl, { y: 0, duration: 0.14, ease: 'elastic.out(1, 0.5)' });

                                    // Sepet sağa kayar
                                    tl.to(cartEl, { x: 60, opacity: 0, duration: 0.22, ease: 'power2.in' }, '+=0.4');

                                    // "Eklendi!" yazısı belirir - önce metni değiştir (label hâlâ opacity:0), sonra göster
                                    tl.call(function() { lbl.textContent = 'Eklendi! \u2713'; });
                                    tl.to(lbl, { opacity: 1, x: 0, duration: 0.2, ease: 'power2.out' });

                                    // Kısa bekleme sonra sıfırla
                                    tl.to({}, { duration: 0.85 });
                                    tl.call(function() {
                                        lbl.textContent = 'Sepete Ekle';
                                        gsap.set(foodEl, { xPercent: -50, yPercent: -50, y: 20, scale: 0, opacity: 0 });
                                        gsap.set(cartEl, { xPercent: -50, yPercent: -50, x: -60, opacity: 0 });
                                        if (tickEl) gsap.set(tickEl, { strokeDashoffset: 10 });
                                        gsap.set(lbl, { x: 0, opacity: 1 });
                                    });
                                }
                            } else {
                                // GSAP yoksa basit geri bildirim
                                lbl = button.querySelector('.btn-label') || button;
                                var origContent = lbl.textContent;
                                lbl.textContent = 'Eklendi!';
                                button.disabled = true;
                                setTimeout(function() {
                                    lbl.textContent = origContent;
                                    button.disabled = false;
                                }, 1000);
                            }
                    });
                }
            });
        }, 100);
        
    } catch (error) {
        console.error('Menü yüklenirken hata:', error);
        const menuContent = document.getElementById('menu-content');
        if (menuContent) {
            menuContent.innerHTML = '<p data-s="sefb1">Menü yüklenirken bir hata oluştu.</p>';
        }
    }
}

document.addEventListener('DOMContentLoaded', () => {
    if (document.getElementById('seller-name')) {
        loadSellerProfile();
        initSellerProfileSocket();
    }
});

function initSellerProfileSocket() {
    if (!window.__socketManager) {
        setTimeout(initSellerProfileSocket, 300);
        return;
    }
    const currentSellerId = getSellerIdFromUrl();

    // Menü güncellenince sayfayı yenile
    window.__socketManager.on('menu_updated', (data) => {
        if (data && data.sellerId && String(data.sellerId) === String(currentSellerId)) {
            loadSellerProfile();
        }
    });

    // Satıcı açık/kapalı durumu değişince güncelle
    window.__socketManager.on('seller_status_updated', (data) => {
        if (data && data.userId) {
            // Hangi satıcı olduğunu bilemeyiz ama güncelle
            loadSellerProfile();
        }
    });
}

