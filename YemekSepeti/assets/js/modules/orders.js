async function fetchOrderDetail(orderId) {
    try {
        const baseUrl = window.getBaseUrl ? window.getBaseUrl() : '';
        const response = await fetch(`${baseUrl}/api/orders/${orderId}`, {
            credentials: 'include'
        });
        
        if (!response.ok) {
            throw new Error('Sipariş detayı yüklenemedi');
        }
        
        const data = await response.json();
        return data.success ? data.data : null;
    } catch (error) {
        console.error('Sipariş detay yükleme hatası:', error);
        return null;
    }
}

async function showOrderDetail(orderId) {
    const orderDetail = await fetchOrderDetail(orderId);
    
    if (!orderDetail) {
        alert('Sipariş detayı yüklenemedi.');
        return;
    }
    
    const isPickup = orderDetail.deliveryType === 'pickup';
    const deliverySectionTitle = isPickup ? 'Gel Al Noktası' : 'Teslimat Adresi';
    const deliveryAddressText = isPickup
        ? (orderDetail.seller?.location || 'Restorandan teslim alın')
        : (orderDetail.address?.full || orderDetail.address?.addressLine || 'Adres bilgisi yok');

    const modalHTML = `
        <div id="order-detail-modal" class="order-detail-modal" style="display: flex;">
            <div class="order-detail-modal-content">
                <div class="order-detail-modal-header">
                    <h2>Sipariş Detayı - #${orderDetail.orderNumber || orderDetail.id}</h2>
                    <button class="order-detail-modal-close" id="order-detail-close-btn">&times;</button>
                </div>
                <div class="order-detail-modal-body">
                    <div class="order-detail-section order-status-timeline">
                        <h3>${isPickup ? 'Gel Al Durumu' : 'Sipariş Durumu'}</h3>
                        <div class="timeline-steps">
                            ${(orderDetail.deliveryType === 'pickup' 
                                ? ['pending', 'confirmed', 'preparing', 'ready', 'delivered'] 
                                : ['pending', 'confirmed', 'preparing', 'ready', 'on_delivery', 'delivered']
                            ).map((st, i) => {
                                const labels = { pending: 'Alındı', confirmed: 'Onaylandı', preparing: 'Hazırlanıyor', ready: orderDetail.deliveryType === 'pickup' ? 'Teslim Alınabilir' : 'Hazır', on_delivery: orderDetail.deliveryType === 'pickup' ? 'Teslim Alınabilir' : 'Yolda', delivered: orderDetail.deliveryType === 'pickup' ? 'Teslim Alındı' : 'Teslim Edildi' };
                                const orderFlow = orderDetail.deliveryType === 'pickup' ? ['pending', 'confirmed', 'preparing', 'ready', 'delivered'] : ['pending', 'confirmed', 'preparing', 'ready', 'on_delivery', 'delivered'];
                                const done = orderDetail.status === 'cancelled' ? (st === 'pending') : (orderFlow.indexOf(orderDetail.status) >= i);
                                const current = orderDetail.status === st;
                                return `<div class="timeline-step ${done ? 'done' : ''} ${current ? 'current' : ''}"><span class="timeline-dot"></span><span class="timeline-label">${escHtml(labels[st] || st)}</span></div>`;
                            }).join('')}
                        </div>
                    </div>
                    <div class="order-detail-section">
                        <h3>Sipariş Bilgileri</h3>
                        <div class="order-detail-info">
                            <p><strong>Durum:</strong> <span class="order-status ${orderDetail.status}">${orderDetail.statusText}</span></p>
                            <p><strong>Tarih:</strong> ${orderDetail.date}</p>
                            <p><strong>Ödeme Yöntemi:</strong> ${orderDetail.paymentMethod === 'credit_card' ? 'Kredi Kartı' : orderDetail.paymentMethod === 'cash' ? `Kapıda Ödeme${orderDetail.cashPaymentMethod === 'card' ? ' - Kartla' : ' - Nakit'}` : orderDetail.paymentMethod}</p>
                            ${isPickup ? '<p><strong>Not:</strong> Bu sipariş gel al siparişidir. Restorana giderek teslim alabilirsiniz.</p>' : ''}
                        </div>
                    </div>
                    
                    <div class="order-detail-section">
                        <h3>Satıcı Bilgileri</h3>
                        <div class="order-detail-info">
                            <p><strong>Restoran:</strong> ${escHtml(orderDetail.seller?.name || 'Bilinmiyor')}</p>
                            ${orderDetail.seller?.phone ? `<p><strong>Telefon:</strong> ${escHtml(orderDetail.seller.phone)}</p>` : ''}
                        </div>
                    </div>
                    
                    <div class="order-detail-section">
                        <h3>${deliverySectionTitle}</h3>
                        <div class="order-detail-info">
                            <p>${escHtml(deliveryAddressText)}</p>
                        </div>
                    </div>
                    
                    <div class="order-detail-section">
                        <h3>Sipariş Öğeleri</h3>
                        <div class="order-detail-items">
                            ${orderDetail.items && orderDetail.items.length > 0 
                                ? orderDetail.items.map(item => `
                                    <div class="order-detail-item">
                                        <div class="order-detail-item-name">
                                            <strong>${item.quantity}x</strong> ${escHtml(item.mealName)}
                                        </div>
                                        <div class="order-detail-item-price">
                                            ${window.formatTL ? window.formatTL(item.subtotal) : (item.subtotal || 0).toLocaleString('tr-TR', { style: 'currency', currency: 'TRY' })}
                                        </div>
                                    </div>
                                `).join('')
                                : '<p>Ürün bilgisi yok</p>'
                            }
                        </div>
                    </div>
                    
                    <div class="order-detail-section order-detail-total">
                        <div class="order-detail-total-row">
                            <span>Ara Toplam:</span>
                            <span>${window.formatTL ? window.formatTL(orderDetail.subtotal) : (orderDetail.subtotal || 0).toLocaleString('tr-TR', { style: 'currency', currency: 'TRY' })}</span>
                        </div>
                        ${orderDetail.discount > 0 ? `
                        <div class="order-detail-total-row">
                            <span>İndirim${orderDetail.couponCode ? ` (${escHtml(orderDetail.couponCode)})` : ''}:</span>
                            <span>-${window.formatTL ? window.formatTL(orderDetail.discount) : (orderDetail.discount || 0).toLocaleString('tr-TR', { style: 'currency', currency: 'TRY' })}</span>
                        </div>
                        ` : ''}
                        <div class="order-detail-total-row">
                            <span>Teslimat Ücreti:</span>
                            <span>${window.formatTL ? window.formatTL(orderDetail.deliveryFee) : (orderDetail.deliveryFee || 0).toLocaleString('tr-TR', { style: 'currency', currency: 'TRY' })}</span>
                        </div>
                        <div class="order-detail-total-row order-detail-total-final">
                            <span><strong>Toplam:</strong></span>
                            <span><strong>${window.formatTL ? window.formatTL(orderDetail.total) : (orderDetail.total || 0).toLocaleString('tr-TR', { style: 'currency', currency: 'TRY' })}</strong></span>
                        </div>
                    </div>
                </div>
            </div>
        </div>
    `;
    
    document.body.insertAdjacentHTML('beforeend', modalHTML);
    document.getElementById('order-detail-close-btn').addEventListener('click', closeOrderDetailModal);
    
    document.getElementById('order-detail-modal').addEventListener('click', (e) => {
        if (e.target.id === 'order-detail-modal') {
            closeOrderDetailModal();
        }
    });
}

function closeOrderDetailModal() {
    const modal = document.getElementById('order-detail-modal');
    if (modal) {
        modal.remove();
    }
}

window.closeOrderDetailModal = closeOrderDetailModal;

async function showReviewModal(orderId) {
    try {
        const baseUrl = window.getBaseUrl ? window.getBaseUrl() : '';
        
        const response = await fetch(`${baseUrl}/api/buyer/orders/${orderId}/review`, {
            credentials: 'include'
        });
        
        if (!response.ok) {
            const errorData = await response.json();
            alert(errorData.message || 'Yorum yapılamaz.');
            return;
        }
        
        const data = await response.json();
        
        if (!data.success || !data.canReview) {
            if (data.review) {
                alert('Bu sipariş için zaten yorum yaptınız.');
            } else {
                alert(data.message || 'Bu sipariş için yorum yapılamaz.');
            }
            return;
        }
        
        const modalHTML = `
            <div id="review-modal" class="order-detail-modal" style="display: flex;">
                <div class="order-detail-modal-content">
                    <div class="order-detail-modal-header">
                        <h2>Siparişi Değerlendir - #${orderId}</h2>
                        <button type="button" class="order-detail-modal-close" id="review-close-btn">&times;</button>
                    </div>
                    <div class="order-detail-modal-body">
                        <form id="review-form">
                            <div class="form-group">
                                <label class="form-label">Yıldız Değerlendirmesi *</label>
                                <div class="star-rating" id="star-rating">
                                    <span class="star" data-rating="1">☆</span>
                                    <span class="star" data-rating="2">☆</span>
                                    <span class="star" data-rating="3">☆</span>
                                    <span class="star" data-rating="4">☆</span>
                                    <span class="star" data-rating="5">☆</span>
                                </div>
                                <input type="hidden" id="rating-value" name="rating" required>
                                <p class="rating-text" id="rating-text" style="margin-top: 0.5rem; color: #666; font-size: 0.9rem;">Yıldız seçiniz</p>
                            </div>
                            
                            <div class="form-group">
                                <label for="review-comment" class="form-label">Yorumunuz (Opsiyonel)</label>
                                <textarea 
                                    id="review-comment" 
                                    name="comment" 
                                    class="form-input" 
                                    rows="4" 
                                    placeholder="Siparişiniz hakkında görüşlerinizi paylaşın..."></textarea>
                            </div>
                            
                            <div class="order-detail-modal-footer" style="display: flex; gap: 1rem; justify-content: flex-end; margin-top: 2rem;">
                                <button type="button" class="btn btn-secondary" id="review-cancel-btn">İptal</button>
                                <button type="submit" class="btn btn-primary">Yorumu Gönder</button>
                            </div>
                        </form>
                    </div>
                </div>
            </div>
        `;
        
        document.body.insertAdjacentHTML('beforeend', modalHTML);
        document.getElementById('review-close-btn').addEventListener('click', closeReviewModal);
        document.getElementById('review-cancel-btn').addEventListener('click', closeReviewModal);
        
        let selectedRating = 0;
        const stars = document.querySelectorAll('#star-rating .star');
        const ratingValue = document.getElementById('rating-value');
        const ratingText = document.getElementById('rating-text');
        
        stars.forEach((star, index) => {
            star.addEventListener('click', () => {
                selectedRating = index + 1;
                ratingValue.value = selectedRating;
                updateStars(stars, selectedRating);
                
                const ratingMessages = {
                    1: 'Çok Kötü',
                    2: 'Kötü',
                    3: 'Orta',
                    4: 'İyi',
                    5: 'Mükemmel'
                };
                ratingText.textContent = ratingMessages[selectedRating] || '';
            });
            
            star.addEventListener('mouseenter', () => {
                updateStars(stars, index + 1);
            });
        });
        
        document.getElementById('star-rating').addEventListener('mouseleave', () => {
            updateStars(stars, selectedRating);
        });
        
        document.getElementById('review-form').addEventListener('submit', async (e) => {
            e.preventDefault();
            
            if (!selectedRating) {
                alert('Lütfen yıldız değerlendirmesi yapın.');
                return;
            }
            
            const comment = document.getElementById('review-comment').value.trim();
            
            try {
                const submitResponse = await fetch(`${baseUrl}/api/buyer/orders/${orderId}/review`, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json'
                    },
                    credentials: 'include',
                    body: JSON.stringify({
                        rating: selectedRating,
                        comment: comment || null
                    })
                });
                
                const submitData = await submitResponse.json();
                
                if (!submitResponse.ok || !submitData.success) {
                    alert(submitData.message || 'Yorum eklenemedi.');
                    return;
                }
                
                alert('✅ Yorumunuz başarıyla eklendi!');
                closeReviewModal();
                
                // Sayfayı yenile
                renderOrders();
            } catch (error) {
                console.error('Yorum ekleme hatası:', error);
                alert('Yorum eklenirken bir hata oluştu.');
            }
        });
        
        document.getElementById('review-modal').addEventListener('click', (e) => {
            if (e.target.id === 'review-modal') {
                closeReviewModal();
            }
        });
        
        // Modalın kapatma butonlarını manuel javascript ile de destekle (onclick bazen ezilebilir)
        const closeBtns = document.querySelectorAll('#review-modal .order-detail-modal-close, #review-modal .btn-secondary');
        closeBtns.forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.preventDefault();
                closeReviewModal();
            });
        });
        
    } catch (error) {
        console.error('Yorum modal hatası:', error);
        alert('Yorum ekranı açılırken bir hata oluştu.');
    }
}

function updateStars(stars, rating) {
    stars.forEach((star, index) => {
        if (index < rating) {
            star.textContent = '★';
            star.style.color = '#FFA500';
        } else {
            star.textContent = '☆';
            star.style.color = '#ddd';
        }
    });
}

function closeReviewModal() {
    const modal = document.getElementById('review-modal');
    if (modal) {
        modal.remove();
    }
}

window.closeReviewModal = closeReviewModal;

async function checkCanReview(orderId) {
    try {
        const baseUrl = window.getBaseUrl ? window.getBaseUrl() : '';
        const response = await fetch(`${baseUrl}/api/buyer/orders/${orderId}/review`, {
            credentials: 'include'
        });
        
        if (!response.ok) {
            return false;
        }
        
        const data = await response.json();
        return data.success && data.canReview;
    } catch (error) {
        console.error('Yorum kontrol hatası:', error);
        return false;
    }
}

async function handleOrderAction(e, orderId, actionType) {
    e.preventDefault();
    e.stopPropagation();
    const card = e.target.closest('.order-card');

    switch (actionType) {
        case 'iptal':
            const isConfirmed = await window.showConfirm(`Sipariş #${orderId} iptal edilsin mi?`);
            if (isConfirmed) {
                // Butonu devre dışı bırak
                const cancelBtn = e.target;
                if (cancelBtn) {
                    cancelBtn.disabled = true;
                    cancelBtn.textContent = 'İptal ediliyor...';
                }

                try {
                    // API'ye istek gönder
                    const baseUrl = window.getBaseUrl ? window.getBaseUrl() : '';
                    
                    // Kartla ödendiyse iade hedefini sor (cüzdana iade anında yansır)
                    let refundTo = 'card';
                    try {
                        const detail = await (await fetch(`${baseUrl}/api/orders/${orderId}`, { credentials: 'include' })).json();
                        const method = (detail.order || detail.data || detail).paymentMethod;
                        if (method === 'iyzico' && await window.showConfirm('İade cüzdanınıza anında yüklensin mi? TAMAM: cüzdan — İPTAL: kartıma iade (birkaç iş günü sürebilir)')) refundTo = 'wallet';
                    } catch (_) { /* detay alınamazsa karta iade */ }

                    let result;
                    if (window.cancelOrder && typeof window.cancelOrder === 'function') {
                        result = await window.cancelOrder(orderId, refundTo);
                    } else {
                        const response = await fetch(`${baseUrl}/api/orders/${orderId}/cancel`, {
                            method: 'PUT',
                            headers: { 'Content-Type': 'application/json' },
                            credentials: 'include',
                            body: JSON.stringify({ refundTo })
                        });
                        const data = await response.json();
                        if (!response.ok) {
                            throw new Error(data.message || 'Sipariş iptal edilemedi');
                        }
                        result = data;
                    }
                    
                    if (!result.success) {
                        throw new Error(result.message || 'Sipariş iptal edilemedi');
                    }

                    // Başarılı olduğunda UI'ı güncelle
                    const newStatus = document.createElement('span');
                    newStatus.className = 'order-status cancelled'; 
                    newStatus.textContent = 'İptal Edildi'; 
                    const oldStatus = card.querySelector('.order-status');
                    if (oldStatus) {
                        oldStatus.replaceWith(newStatus); 
                    }

                    const footer = card.querySelector('.order-footer');
                    if (footer) {
                        footer.innerHTML = ''; 
                        const repeatBtn = document.createElement('a');
                        repeatBtn.href = '#';
                        repeatBtn.className = 'btn btn-primary btn-sm';
                        repeatBtn.textContent = 'Siparişi Tekrarla';
                        repeatBtn.addEventListener('click', (e) => handleOrderAction(e, orderId, 'tekrarla'));
                        footer.appendChild(repeatBtn);
                    }

                    const pastSection = document.getElementById('past-orders');
                    if (pastSection && card) {
                        card.querySelector('.order-items')?.remove(); 
                        pastSection.appendChild(card);
                    }

                    alert(`✅ Sipariş #${orderId} başarıyla iptal edildi.`);
                    
                    // Sayfayı yenile
                    renderOrders();
                } catch (error) {
                    console.error('Sipariş iptal hatası:', error);
                    alert(`❌ Hata: ${error.message || 'Sipariş iptal edilemedi. Lütfen tekrar deneyin.'}`);
                    
                    // Butonu tekrar etkinleştir
                    if (cancelBtn) {
                        cancelBtn.disabled = false;
                        cancelBtn.textContent = 'Siparişi İptal Et';
                    }
                }
            }
            break;

        case 'detay':
            showOrderDetail(orderId);
            break;
            
        case 'tekrarla':
            try {
                // Sepette ürün varsa uyar
                const currentCart = (() => { try { return JSON.parse(localStorage.getItem('evLezzetleriSepet') || '[]'); } catch(e) { return []; } })();
                if (currentCart.length > 0) {
                    const confirmed = window.showConfirm
                        ? await window.showConfirm('Mevcut sepetiniz temizlenecek ve bu sipariş eklenecek. Devam etmek istiyor musunuz?')
                        : window.confirm('Mevcut sepetiniz temizlenecek ve bu sipariş eklenecek. Devam etmek istiyor musunuz?');
                    if (!confirmed) break;
                    // Mevcut sepeti temizle
                    localStorage.removeItem('evLezzetleriSepet');
                    if (window.sepetiTemizle) window.sepetiTemizle();
                }

                const baseUrl = window.getBaseUrl ? window.getBaseUrl() : '';
                const response = await fetch(`${baseUrl}/api/orders/${orderId}/repeat`, {
                    method: 'POST',
                    credentials: 'include',
                    headers: { 'Content-Type': 'application/json' }
                });
                const data = await response.json().catch(() => ({ success: false }));
                if (!response.ok || !data.success) {
                    alert('Sipariş tekrarlanamadı: ' + (data.message || response.status));
                    return;
                }
                if (Array.isArray(data.items) && data.items.length > 0 && window.addToCartById) {
                    for (const item of data.items) {
                        await window.addToCartById(item.mealId, item.quantity);
                    }
                }
                if (window.YsUI) window.YsUI.showToast(`Sipariş #${orderId} sepetinize eklendi.`, 'success');
                else alert(`Sipariş #${orderId} sepetinize eklendi.`);
                const base = window.getBaseUrl ? window.getBaseUrl() : '';
                window.location.href = `${base}/buyer/cart`;
            } catch (err) {
                console.error('Siparişi tekrarla hatası:', err);
                alert('Sipariş tekrarlanırken bir hata oluştu.');
            }
            break;
            
        case 'degerlendir':
            showReviewModal(orderId);
            break;

        default:
            console.log(`Bilinmeyen aksiyon: ${actionType}`);
    }
}

function createOrderCard(order) {
    const card = document.createElement('div');
    card.className = 'card order-card clickable-order-card';
    card.setAttribute('data-order-id', order.id);
    card.style.cursor = 'pointer';
    
    card.addEventListener('click', (e) => {
        if (e.target.tagName === 'A' || e.target.tagName === 'BUTTON' || e.target.closest('a') || e.target.closest('button')) {
            return;
        }
        showOrderDetail(order.id);
    });

    const header = document.createElement('div');
    header.className = 'order-header';
    
    const headerLeft = document.createElement('div');
    const statusSpan = document.createElement('span');
    statusSpan.className = `order-status ${order.status}`;
    statusSpan.textContent = order.statusText;
    const dateSpan = document.createElement('span');
    dateSpan.className = 'order-date';
    dateSpan.textContent = order.date;
    headerLeft.appendChild(statusSpan);
    headerLeft.appendChild(dateSpan);

    const headerRight = document.createElement('div');
    headerRight.className = 'order-total';
    const totalSpan = document.createElement('span');
    totalSpan.textContent = 'Toplam:';
    const strongTotal = document.createElement('strong');
    strongTotal.textContent = (window.formatTL || ((amt) => (amt || 0).toLocaleString('tr-TR', { style: 'currency', currency: 'TRY', minimumFractionDigits: 2, maximumFractionDigits: 2 })))(order.total);
    headerRight.appendChild(totalSpan);
    headerRight.appendChild(strongTotal);

    header.appendChild(headerLeft);
    header.appendChild(headerRight);

    const seller = document.createElement('div');
    seller.className = 'order-seller';
    const strongSeller = document.createElement('strong');
    strongSeller.textContent = order.seller;
    seller.appendChild(strongSeller);
    
    const items = document.createElement('div');
    items.className = 'order-items';
    const pItems = document.createElement('p');
    pItems.textContent = order.items;
    items.appendChild(pItems);
    
    const footer = document.createElement('div');
    footer.className = 'order-footer';

    if (order.canCancel) {
        const cancelBtn = document.createElement('a');
        cancelBtn.href = '#';
        cancelBtn.className = 'btn btn-secondary btn-sm';
        cancelBtn.textContent = 'Siparişi İptal Et';
        cancelBtn.addEventListener('click', (e) => handleOrderAction(e, order.id, 'iptal')); 
        footer.appendChild(cancelBtn);
    }
    
    if (order.canDetail) {
        const detailBtn = document.createElement('a');
        detailBtn.href = '#';
        detailBtn.className = 'btn btn-primary btn-sm';
        detailBtn.textContent = 'Sipariş Detayı';
        detailBtn.addEventListener('click', (e) => handleOrderAction(e, order.id, 'detay')); 
        footer.appendChild(detailBtn);
    }
    
    if (order.canRepeat) {
        const repeatBtn = document.createElement('a');
        repeatBtn.href = '#';
        repeatBtn.className = 'btn btn-primary btn-sm';
        repeatBtn.textContent = 'Siparişi Tekrarla';
        repeatBtn.addEventListener('click', (e) => handleOrderAction(e, order.id, 'tekrarla'));
        footer.appendChild(repeatBtn);
    }
    
    if (order.status === 'delivered' && order.canRate !== false) {
        checkCanReview(order.id).then(canReview => {
            if (canReview) {
                const rateBtn = document.createElement('a');
                rateBtn.href = '#';
                rateBtn.className = 'btn btn-secondary btn-sm';
                rateBtn.textContent = '⭐ Yorum Yap';
                rateBtn.addEventListener('click', (e) => handleOrderAction(e, order.id, 'degerlendir'));
                footer.appendChild(rateBtn);
            }
        }).catch(() => {
        });
    }

    card.appendChild(header);
    card.appendChild(seller);
    if (order.type === 'active') {
        card.appendChild(items);
    }
    card.appendChild(footer);
    
    return card;
}

function getBuyerOrdersCacheKey(userId) {
    return `buyer-orders-snapshot:${userId}`;
}

function readBuyerOrdersSnapshot(userId) {
    try {
        if (!window.sessionStorage || !userId) return null;
        const raw = window.sessionStorage.getItem(getBuyerOrdersCacheKey(userId));
        if (!raw) return null;
        const snapshot = JSON.parse(raw);
        if (!snapshot || !Array.isArray(snapshot.activeOrders) || !Array.isArray(snapshot.pastOrders)) {
            return null;
        }
        return snapshot;
    } catch (error) {
        return null;
    }
}

function writeBuyerOrdersSnapshot(userId, activeOrders, pastOrders) {
    try {
        if (!window.sessionStorage || !userId) return;
        window.sessionStorage.setItem(getBuyerOrdersCacheKey(userId), JSON.stringify({
            savedAt: Date.now(),
            activeOrders: Array.isArray(activeOrders) ? activeOrders : [],
            pastOrders: Array.isArray(pastOrders) ? pastOrders : []
        }));
    } catch (error) {}
}

function renderBuyerOrdersSection(section, orders, emptyText, orderType) {
    if (!section) return;

    section.querySelectorAll('.order-card').forEach(card => card.remove());
    section.querySelectorAll('.buyer-orders-empty-state').forEach(node => node.remove());
    section.querySelectorAll('.loading-text').forEach(node => node.remove());

    if (!orders || orders.length === 0) {
        const empty = document.createElement('p');
        empty.className = 'buyer-orders-empty-state';
        empty.textContent = emptyText;
        section.appendChild(empty);
        return;
    }

    orders.forEach(order => {
        const card = createOrderCard(Object.assign({ type: orderType }, order));
        section.appendChild(card);
    });
}

async function renderOrders() {
    const activeSection = document.getElementById('active-orders');
    const pastSection = document.getElementById('past-orders');

    let userId = null;
    if (typeof window.__buyerOrdersUserId !== 'undefined' && window.__buyerOrdersUserId != null) {
        const parsed = parseInt(window.__buyerOrdersUserId, 10);
        if (!isNaN(parsed) && parsed > 0) userId = parsed;
    }
    if (!userId && typeof window.__userId !== 'undefined' && window.__userId) {
        const parsed = parseInt(window.__userId, 10);
        if (!isNaN(parsed) && parsed > 0) userId = parsed;
    }
    if (!userId) {
        try {
            const baseUrl = window.getBaseUrl ? window.getBaseUrl() : '';
            const authResponse = await fetch(`${baseUrl}/api/auth/me`, {
                method: 'GET',
                credentials: 'include'
            });
            if (authResponse.ok) {
                const authData = await authResponse.json();
                if (authData.success && authData.user && authData.user.id) {
                    userId = parseInt(authData.user.id, 10) || null;
                }
            }
        } catch (e) {
            console.warn('Session bilgisi alınamadı:', e);
        }
    }
    if (!userId) {
        if (activeSection) {
            activeSection.innerHTML = '<p style="text-align: center; padding: 1rem; color: var(--text-color-light);">Siparişlerinizi görmek için lütfen <a href="/login">giriş yapın</a>.</p>';
        }
        if (pastSection) {
            pastSection.innerHTML = '<p style="text-align: center; padding: 1rem; color: var(--text-color-light);">Siparişlerinizi görmek için lütfen <a href="/login">giriş yapın</a>.</p>';
        }
        return;
    }

    const cachedSnapshot = readBuyerOrdersSnapshot(userId);
    if (cachedSnapshot) {
        renderBuyerOrdersSection(activeSection, cachedSnapshot.activeOrders, 'Aktif siparişiniz bulunmamaktadır.', 'active');
        renderBuyerOrdersSection(pastSection, cachedSnapshot.pastOrders, 'Geçmiş siparişiniz bulunmamaktadır.', 'past');
    }

    let latestActiveOrders = cachedSnapshot ? cachedSnapshot.activeOrders : [];
    let latestPastOrders = cachedSnapshot ? cachedSnapshot.pastOrders : [];

    if (activeSection) {
        try {
            console.log(`📦 Aktif siparişler yükleniyor (User: ${userId})...`);

            if (!cachedSnapshot) {
                activeSection.querySelectorAll('.order-card').forEach(card => card.remove());
                activeSection.querySelectorAll('p').forEach(p => p.remove());
            }
            
            const activeResponse = await getActiveOrders(userId);
            latestActiveOrders = activeResponse && activeResponse.success && Array.isArray(activeResponse.data)
                ? activeResponse.data
                : [];
            
            if (activeResponse.success && activeResponse.data && activeResponse.data.length > 0) {
                renderBuyerOrdersSection(activeSection, activeResponse.data, 'Aktif siparişiniz bulunmamaktadır.', 'active');
                console.log(`✅ ${activeResponse.data.length} aktif sipariş yüklendi`);
            } else {
                renderBuyerOrdersSection(activeSection, [], 'Aktif siparişiniz bulunmamaktadır.', 'active');
                console.log('ℹ️  Aktif sipariş yok');
            }
        } catch(e) {
            console.error("Aktif siparişler yüklenirken hata oluştu:", e);
            if (!cachedSnapshot) {
                const p = document.createElement('p');
                p.textContent = 'Siparişler yüklenirken bir hata oluştu. Lütfen sayfayı yenileyin.';
                p.style.color = 'red';
                activeSection.appendChild(p);
            }
        }
    }

    if (pastSection) {
        try {
            console.log(`📦 Geçmiş siparişler yükleniyor (User: ${userId})...`);

            if (!cachedSnapshot) {
                pastSection.querySelectorAll('.order-card').forEach(card => card.remove());
                pastSection.querySelectorAll('p').forEach(p => p.remove());
            }

            const pastResponse = await getPastOrders(userId);
            latestPastOrders = pastResponse && pastResponse.success && Array.isArray(pastResponse.data)
                ? pastResponse.data
                : [];
            
            if (pastResponse.success && pastResponse.data && pastResponse.data.length > 0) {
                renderBuyerOrdersSection(pastSection, pastResponse.data, 'Geçmiş siparişiniz bulunmamaktadır.', 'past');
                console.log(`✅ ${pastResponse.data.length} geçmiş sipariş yüklendi`);
            } else {
                renderBuyerOrdersSection(pastSection, [], 'Geçmiş siparişiniz bulunmamaktadır.', 'past');
                console.log('ℹ️  Geçmiş sipariş yok');
            }
        } catch(e) {
            console.error("Geçmiş siparişler yüklenirken hata oluştu:", e);
            if (!cachedSnapshot) {
                const p = document.createElement('p');
                p.textContent = 'Siparişler yüklenirken bir hata oluştu. Lütfen sayfayı yenileyin.';
                p.style.color = 'red';
                pastSection.appendChild(p);
            }
        }
    }

    writeBuyerOrdersSnapshot(userId, latestActiveOrders, latestPastOrders);
}

function initBuyerSocket() {
    if (!window.__socketManager) {
        setTimeout(initBuyerSocket, 500);
        return;
    }

    const isOrderPage = window.location.pathname.includes('/buyer/orders') ||
                        window.location.pathname.includes('/buyer/order-confirmation');

    // Sipariş başarıyla verildi
    window.__socketManager.on('order_placed', (payload) => {
        window.__socketManager.notifyQueue('status_update', null, 'Siparişiniz alındı!');
        if (isOrderPage && typeof renderOrders === 'function') renderOrders();
        if (window.updateHeader) window.updateHeader(); // Header'daki aktif sipariş linkini güncelle
    });

    // Sipariş durumu değişti
    window.__socketManager.on('order_status_updated', (payload) => {
        const orderId = payload && payload.orderId ? payload.orderId : null;
        const status = payload && payload.status ? payload.status : '';
        
        // Teslim edildiyse özel ses/toast
        if (status === 'delivered') {
            window.__socketManager.notifyQueue('delivered', payload, 'Siparişiniz teslim edildi. Afiyet olsun!');
        } else if (status === 'cancelled') {
            window.__socketManager.notifyQueue('order_cancelled', payload, 'Siparişiniz iptal edildi.');
        } else {
            const deliveryType = payload && payload.deliveryType;
            const statusMessages = {
                confirmed: 'Siparişiniz onaylandı',
                preparing: 'Siparişiniz hazırlanıyor',
                ready: deliveryType === 'pickup'
                    ? 'Siparişiniz hazır! Restorana gelerek teslim alabilirsiniz.'
                    : deliveryType === 'cargo'
                        ? 'Siparişiniz kargoya verilmek üzere hazır.'
                        : 'Siparişiniz hazır, kurye teslim alacak.',
                on_delivery: deliveryType === 'cargo'
                    ? 'Siparişiniz kargoya verildi!'
                    : 'Siparişiniz yolda!'
            };
            const msg = (payload && payload.message) || statusMessages[status] || 'Sipariş durumunuz güncellendi';
            window.__socketManager.notifyQueue('status_update', null, msg);
        }

        if (isOrderPage) {
            if (typeof renderOrders === 'function') renderOrders();
            // Detay modalı açıksa güncelle
            const detailModal = document.getElementById('order-detail-modal');
            if (detailModal && detailModal.style.display !== 'none' && orderId) {
                closeOrderDetailModal();
                setTimeout(() => showOrderDetail(orderId), 300);
            }
        }

        if (window.updateHeader) window.updateHeader(); // Header'daki aktif sipariş linkini güncelle
    });

    // Sipariş iptal edildi
    window.__socketManager.on('order_cancelled', (payload) => {
        window.__socketManager.notifyQueue('order_cancelled', payload);
        if (isOrderPage && typeof renderOrders === 'function') renderOrders();
        if (window.updateHeader) window.updateHeader();
    });
}


window.renderOrders = renderOrders;

document.addEventListener('DOMContentLoaded', function() {
    renderOrders();
    initBuyerSocket();

    var logoutBtn = document.getElementById('logout-btn');
    if (logoutBtn) {
        logoutBtn.addEventListener('click', function(e) {
            e.preventDefault();
            if (window.logout) {
                window.logout();
            } else {
                console.log("Kullanıcı çıkış yaptı.");
                alert("Başarıyla çıkış yaptınız.");
                var baseUrl = window.getBaseUrl ? window.getBaseUrl() : '';
                window.location.href = baseUrl + '/';
            }
        });
    }
});