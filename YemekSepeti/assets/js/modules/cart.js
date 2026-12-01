
function SepetKalemi(urun, adet)
{
   	this.urun = urun;
   	this.adet = adet || 1;
}
SepetKalemi.prototype.aratoplam = function(){
    var fiyat = this.urun.price || this.urun.fiyat || 0;
   	return fiyat * this.adet; 
};

//Durum
var sepet = [];
var cachedDeliveryFee = null;
var cachedSellerId = null;
var cachedCargoInfo = null; // { mode, fee, threshold } — kargo satıcısına özel

// Kargo ücreti hesabı — lib/cargoPricing.js ile aynı mantığın istemci aynası
function hesaplaKargoUcreti(cargoInfo, araToplam) {
    if (!cargoInfo) return 0;
    var fee = Math.max(0, parseFloat(cargoInfo.fee) || 0);
    var threshold = Math.max(0, parseFloat(cargoInfo.threshold) || 0);
    var sub = Math.max(0, parseFloat(araToplam) || 0);
    var mode = cargoInfo.mode || 'free';
    if (mode === 'free') return 0;
    if (threshold > 0 && sub >= threshold) return 0;
    return Math.round(fee * 100) / 100;
}

// Kargo satıcısının ücret ayarlarını getir (cache'li)
async function getirKargoBilgisi(sellerId) {
    if (!sellerId) return null;
    if (cachedCargoInfo && cachedSellerId === sellerId) return cachedCargoInfo;
    try {
        var baseUrl = window.getBaseUrl ? window.getBaseUrl() : '';
        var r = await fetch(`${baseUrl}/api/sellers/${sellerId}`);
        if (r.ok) {
            var s = await r.json();
            cachedCargoInfo = { mode: s.cargoPricingMode, fee: s.cargoFee, threshold: s.cargoFreeThreshold };
            cachedSellerId = sellerId;
            return cachedCargoInfo;
        }
    } catch (e) {}
    return null;
}
var appliedCoupon = null; 
var APPLIED_COUPON_STORAGE_KEY = 'evLezzetleriAppliedCoupon';

function getCurrentCartSellerId() {
    if (!sepet || sepet.length === 0 || !sepet[0] || !sepet[0].urun) {
        return null;
    }
    var sellerId = sepet[0].urun.sellerId || sepet[0].urun.seller_id || null;
    return sellerId ? parseInt(sellerId, 10) : null;
}

function syncAppliedCouponState(nextCoupon) {
    appliedCoupon = nextCoupon || null;
    window.appliedCoupon = appliedCoupon;

    try {
        if (appliedCoupon) {
            localStorage.setItem(APPLIED_COUPON_STORAGE_KEY, JSON.stringify(appliedCoupon));
        } else {
            localStorage.removeItem(APPLIED_COUPON_STORAGE_KEY);
        }
    } catch (e) {
    }
}

// Uygulanan kupondan vazgeç — checkout dahil her sayfadan çağrılabilir
window.clearAppliedCoupon = function() {
    syncAppliedCouponState(null);
    // Kart sayfasındaysak kupon formunu da sıfırla
    var couponInput = document.getElementById('coupon');
    if (couponInput) { couponInput.value = ''; couponInput.disabled = false; }
    try { if (typeof loadAvailableCoupons === 'function') loadAvailableCoupons(); } catch (e) {}
};

function getValidAppliedCouponForCurrentCart() {
    if (!appliedCoupon) {
        return null;
    }

    var currentSellerId = getCurrentCartSellerId();
    var couponSellerId = appliedCoupon.sellerId != null ? parseInt(appliedCoupon.sellerId, 10) : null;

    if (couponSellerId != null && currentSellerId != null && couponSellerId !== currentSellerId) {
        return null;
    }

    return appliedCoupon;
}

function isPanelPath(pathname)
{
    return /^\/(seller|courier|admin)(\/|$)/.test(pathname || '');
}

function tl(x)
{
   	return Number(x || 0).toLocaleString('tr-TR', {style:'currency', currency:'TRY'});
}

// Ürünün stok miktarı (-1 = sınırsız). Hem camelCase hem snake_case destekler.
function urunStok(urun) {
    if (!urun) return -1;
    var s = (urun.stockQuantity != null) ? Number(urun.stockQuantity)
          : (urun.stock_quantity != null ? Number(urun.stock_quantity) : -1);
    return isNaN(s) ? -1 : s;
}

// Sepette hedeflenen toplam adet stok sınırını aşıyor mu? true = eklenebilir
function stokYeterli(urun, hedefToplamAdet) {
    var s = urunStok(urun);
    if (s === -1) return true; // sınırsız
    return hedefToplamAdet <= s;
}

// Kullanıcıya gösterilecek stok uyarısı
function stokUyariMesaji(urun) {
    var s = urunStok(urun);
    var ad = (urun && (urun.name || urun.ad)) || 'Ürün';
    if (s <= 0) return '⚠️ "' + ad + '" şu an stokta yok.';
    return '⚠️ "' + ad + '" için yeterli stok yok. En fazla ' + s + ' adet ekleyebilirsiniz.';
}

function sepetIndex(id)
{
   	id = Number(id);
   	for(var i=0; i<sepet.length; i++)
	{
   	 	if(sepet[i].urun.id === id)
		{ 
   	 	 	return i;
   	 	}
   	}
   	return -1;
}

async function urunBul(id)
{
   	id = Number(id);
   	try {
   		const baseUrl = window.getBaseUrl ? window.getBaseUrl() : '';
   		const response = await fetch(`${baseUrl}/api/cart/product/${id}`);
   		
   		if (!response.ok) {
   			return null;
   		}
   		const yemek = await response.json();
   		var klonYemek = {
   			id: yemek.id,
   			name: yemek.name,
   			description: yemek.description,
   			price: yemek.price,
   			imageUrl: yemek.imageUrl,
   			category: yemek.category,
   			satici: yemek.satici || 'Ev Lezzetleri',
   			fiyat: yemek.fiyat || yemek.price,
   			gorsel: yemek.gorsel || yemek.imageUrl,
   			ad: yemek.ad || yemek.name,
            is_uzak_mesafe: !!yemek.is_uzak_mesafe,
            cargoWeightDesi: parseFloat(yemek.cargoWeightDesi != null ? yemek.cargoWeightDesi : yemek.cargo_weight_desi) || 0,
            stockQuantity: (yemek.stockQuantity != null ? parseInt(yemek.stockQuantity) : (yemek.stock_quantity != null ? parseInt(yemek.stock_quantity) : -1)),
            sellerId: yemek.sellerId || yemek.seller_id
   		};
   		
   		return klonYemek;
   	} catch (error) {
   		return null;
   	}
}

function sepetiKaydet()
{
   	localStorage.setItem('evLezzetleriSepet', JSON.stringify(sepet));
}

function sepetiYukle()
{
    var kayitliSepet = localStorage.getItem('evLezzetleriSepet');
    var geciciSepet;

  	if (kayitliSepet)
	{
  	 	geciciSepet = JSON.parse(kayitliSepet);
  	}
	else
	{
  	 	geciciSepet = [];
  	}

  	sepet = [];

  	for (var i = 0; i < geciciSepet.length; i++)
	{
  	 	var kalem = geciciSepet[i];
  	 	if (kalem.urun)
		{
  	 	 	sepet.push(new SepetKalemi(kalem.urun, kalem.adet)); 
  	 	}
  	}
}

async function sepeteEkle(id, adet)
{
   	if (!await checkAuth()) {
   		alert('Sepete ürün eklemek için lütfen giriş yapın.');
   		const baseUrl = window.getBaseUrl ? window.getBaseUrl() : '';
   		window.location.href = `${baseUrl}/login?redirect=${encodeURIComponent(window.location.pathname)}`;
   		return;
   	}

   	id = Number(id);
   	adet = Math.max(1, Number(adet) || 1);

    // Karışık sepet kontrolü
    var urun = await urunBul(id);
    if(!urun) return;

    if (sepet.length > 0) {
        var currentIsCargo = !!sepet[0].urun.is_uzak_mesafe;
        var newItemIsCargo = !!urun.is_uzak_mesafe;
        if (currentIsCargo !== newItemIsCargo) {
            alert('⚠️ Kargo ürünleri (Uzak Mesafe) ile normal ürünler aynı sepette olamaz! Lütfen sepetinizi temizleyin veya türü aynı olan ürünler ekleyin.');
            return;
        }

        var currentSellerId = sepet[0].urun.sellerId || sepet[0].urun.seller_id;
        var newSellerId = urun.sellerId || urun.seller_id;
        if (currentSellerId && newSellerId && currentSellerId !== newSellerId) {
            alert('⚠️ Farklı restoranlardan ürünler aynı sepette olamaz! Farklı bir restorandan ürün eklemek için sepetinizi boşaltmanız gerekmektedir.');
            return;
        }
    }

   	var i = sepetIndex(id);

   	// Stok kontrolü — sepete eklerken en baştan uyar
   	var mevcutAdet = (i > -1) ? sepet[i].adet : 0;
   	if (!stokYeterli(urun, mevcutAdet + adet)) {
   	    alert(stokUyariMesaji(urun));
   	    return;
   	}

   	if(i > -1)
	{
		sepet[i].adet += adet;
		sepetiKaydet();    
		sepetiYenile();
		// Floating cart'ı güncelle ve aç
		if (window.updateFloatingCart) {
			window.updateFloatingCart();
			window.openFloatingCart();
		}
		return;
	} 
 	else
	{
   	 	// Ürünü bulma ve sepete ekleme
   	 	if(urun)
		{
			sepet.push(new SepetKalemi(urun, adet));
			sepetiKaydet();    
			sepetiYenile();
			if (window.updateFloatingCart) {
				window.updateFloatingCart();
				window.openFloatingCart();
			}
		} 
 	 	else
		{
			return;
		}
   	}
}

// Login kontrolü fonksiyonu
async function checkAuth() {
	try {
		const baseUrl = window.getBaseUrl ? window.getBaseUrl() : '';
		const response = await fetch(`${baseUrl}/api/auth/me`, {
			credentials: 'include'
		}).catch(() => null); // Network hatalarını sessizce handle et
		
		if (!response || !response.ok) {
			return false;
		}
		
		const data = await response.json();
		return data.success && data.user && data.user.role === 'buyer';
	} catch (error) {
		return false;
	}
}

async function addToCart(mealId, sellerId, quantity) {
    const baseUrl = window.getBaseUrl ? window.getBaseUrl() : '';
    
    if (!await checkAuth()) {
        alert('Sepete ürün eklemek için lütfen giriş yapın.');
        window.location.href = `${baseUrl}/login?redirect=${encodeURIComponent(window.location.pathname)}`;
        return;
    }

    mealId = Number(mealId);
    sellerId = Number(sellerId);
    quantity = Math.max(1, Number(quantity) || 1);

    // Ürün bilgilerini önden al (Kontrol için)
    var urunInfo = await urunBul(mealId);
    if (!urunInfo) {
        alert('Ürün bilgisi alınamadı.');
        return;
    }

    if (sepet.length > 0) {
        var currentIsCargo = !!sepet[0].urun.is_uzak_mesafe;
        var newItemIsCargo = !!urunInfo.is_uzak_mesafe;
        if (currentIsCargo !== newItemIsCargo) {
            alert('⚠️ Kargo ürünleri (Uzak Mesafe) ile normal ürünler aynı sepette olamaz! Lütfen sepetinizi temizleyin veya türü aynı olan ürünler ekleyin.');
            return;
        }

        var currentSellerId = sepet[0].urun.sellerId || sepet[0].urun.seller_id;
        var newSellerId = urunInfo.sellerId || urunInfo.seller_id;
        if (currentSellerId && newSellerId && currentSellerId !== newSellerId) {
            alert('⚠️ Farklı restoranlardan ürünler aynı sepette olamaz! Farklı bir restorandan ürün eklemek için sepetinizi boşaltmanız gerekmektedir.');
            return;
        }
    }
    
    try {
        var i = sepetIndex(mealId);

        // Stok kontrolü — sepete eklerken en baştan uyar
        var mevcutAdet = (i > -1) ? sepet[i].adet : 0;
        if (!stokYeterli(urunInfo, mevcutAdet + quantity)) {
            alert(stokUyariMesaji(urunInfo));
            return;
        }

        if (i > -1) {
            sepet[i].adet += quantity;  // quantity parametresini kullan (sabit 1 değil)
            sepetiKaydet();
            sepetiYenile();
            if (window.updateFloatingCart) {
                window.updateFloatingCart();
                window.openFloatingCart();
            }
            return;
        }
        
        if (!sellerId) {
            var urun = urunInfo;
            if (urun) {
                sepet.push(new SepetKalemi(urun, quantity));
                sepetiKaydet();
                sepetiYenile();
                if (window.updateFloatingCart) {
                    window.updateFloatingCart();
                    window.openFloatingCart();
                }
            } else {
                alert('Ürün sepete eklenemedi. Lütfen tekrar deneyin.');
            }
            return;
        }
        
        const menuResponse = await fetch(`${baseUrl}/api/sellers/${sellerId}/menu`);
        
        if (!menuResponse.ok) {
            throw new Error('Menü yüklenemedi');
        }
        
        const menuData = await menuResponse.json();
        const menu = menuData.success ? menuData.menu : menuData;
        const meal = menu.find(m => m.id === mealId);
        
        if (!meal) {
            var urun = urunInfo;
            if (urun) {
                sepet.push(new SepetKalemi(urun, quantity));
                sepetiKaydet();
                sepetiYenile();
                if (window.updateFloatingCart) {
                    window.updateFloatingCart();
                    window.openFloatingCart();
                }
            } else {
                alert('Ürün bulunamadı. Lütfen tekrar deneyin.');
            }
            return;
        }
        
        const sellerResponse = await fetch(`${baseUrl}/api/sellers/${sellerId}`);
        let sellerName = 'Ev Lezzetleri';
        if (sellerResponse.ok) {
            const seller = await sellerResponse.json();
            sellerName = seller.name || sellerName;
            if (seller.deliveryFee !== undefined) {
                cachedDeliveryFee = parseFloat(seller.deliveryFee) || 15.00;
                cachedSellerId = sellerId;
            }
        }
        
        var urun = {
            id: meal.id,
            name: meal.name,
            ad: meal.name,
            is_uzak_mesafe: !!(meal.is_uzak_mesafe != null ? meal.is_uzak_mesafe : meal.isUzakMesafe),
            cargoWeightDesi: parseFloat(meal.cargoWeightDesi != null ? meal.cargoWeightDesi : meal.cargo_weight_desi) || 0,
            stockQuantity: (meal.stockQuantity != null ? parseInt(meal.stockQuantity) : (meal.stock_quantity != null ? parseInt(meal.stock_quantity) : -1)),
            price: parseFloat(meal.price) || 0,
            fiyat: parseFloat(meal.price) || 0,
            description: meal.description || '',
            imageUrl: meal.imageUrl || null,
            gorsel: meal.imageUrl || null,
            category: meal.category || '',
            satici: sellerName,
            sellerId: sellerId
        };
        
        sepet.push(new SepetKalemi(urun, quantity));
        sepetiKaydet();
        sepetiYenile();
        
        if (window.updateFloatingCart) {
            window.updateFloatingCart();
            window.openFloatingCart();
        }
        
        try {
            var button = (typeof event !== 'undefined' && event && event.target) ? event.target : null;
            if (!button && typeof window.event !== 'undefined' && window.event) {
                button = window.event.target || window.event.srcElement;
            }
            if (button && (button.tagName === 'BUTTON' || button.classList.contains('btn'))) {
                var originalText = button.innerHTML;
                button.textContent = 'Eklendi!';
                button.disabled = true;
                setTimeout(function() {
                    button.innerHTML = originalText;
                    button.disabled = false;
                }, 1000);
            }
        } catch (e) {
        }
        
    } catch (error) {
        console.error('Sepete ekleme hatası:', error);
        var urun = urunInfo;
        if (urun) {
            sepet.push(new SepetKalemi(urun, quantity));
            sepetiKaydet();
            sepetiYenile();
            if (window.updateFloatingCart) {
                window.updateFloatingCart();
                window.openFloatingCart();
            }
        } else {
            alert('Ürün sepete eklenemedi. Lütfen tekrar deneyin.');
        }
    }
}

window.addToCart = addToCart;

function sepettenSil(id)
{
   	var i = sepetIndex(Number(id));
   	if(i > -1)
	{
   	 	sepet.splice(i, 1); 
   	 	sepetiKaydet();
   	 	sepetiYenile();
   	 	if (window.updateFloatingCart) {
   	 	    window.updateFloatingCart();
   	 	}
   	}
}

function adetArtirAzalt(id, delta)
{
 	var i = sepetIndex(Number(id));
 	if(i > -1)
	{
 	 	if (delta === -1 && sepet[i].adet === 1)
		{
 	 	 	sepettenSil(id);
 	 	 	return;
 	 	}
 	 	var yeniAdet = sepet[i].adet + delta;
 	 	// Adet artırırken stok kontrolü
 	 	if (delta > 0 && !stokYeterli(sepet[i].urun, yeniAdet)) {
 	 	    alert(stokUyariMesaji(sepet[i].urun));
 	 	    return;
 	 	}
 	 	sepet[i].adet = Math.max(1, yeniAdet);
 	 	sepetiKaydet();
 	 	sepetiYenile();
 	 	if (window.updateFloatingCart) {
 	 	    window.updateFloatingCart();
 	 	}
 	}
}

var _sepetiYenileRunning = false;
async function sepetiYenile()
{
    // Eşzamanlı çağrıları önle (delivery fee fetch race condition)
    if (_sepetiYenileRunning) return;
    _sepetiYenileRunning = true;
    try {
        await _sepetiYenileImpl();
    } finally {
        _sepetiYenileRunning = false;
    }
}
async function _sepetiYenileImpl()
{
    if (!sepet || sepet.length === 0) {
        syncAppliedCouponState(null);
    }

   	var ara = 0;
   	var adetTop = 0;
   	for(var i=0; i<sepet.length; i++)
	{
   	 	var s = sepet[i];
        if (s && typeof s.aratoplam === 'function')
		{
   	 	    ara += s.aratoplam();
   	 	    adetTop += s.adet;
        }
   	}

   	var teslimatUcreti = 15.00;
   	if (sepet.length > 0) {
   	    var firstItem = sepet[0];
        var isCargo = !!(firstItem.urun?.is_uzak_mesafe);
   	    var sellerId = firstItem.urun?.sellerId || firstItem.urun?.seller_id || null;
   	    
        if (isCargo) {
            // Checkout'ta sunucu teklifi (mesafe/bölge dahil) varsa onu kullan
            if (window.__cargoQuote && typeof window.__cargoQuote.fee === 'number') {
                teslimatUcreti = window.__cargoQuote.fee;
            } else {
                var cargoInfo = await getirKargoBilgisi(sellerId);
                teslimatUcreti = hesaplaKargoUcreti(cargoInfo, ara);
            }
        } else if (cachedDeliveryFee && cachedSellerId === sellerId) {
   	        teslimatUcreti = cachedDeliveryFee;
   	    } else if (sellerId) {
   	        try {
   	            const baseUrl = window.getBaseUrl ? window.getBaseUrl() : '';
   	            const sellerResponse = await fetch(`${baseUrl}/api/sellers/${sellerId}`);
   	            if (sellerResponse.ok) {
   	                const seller = await sellerResponse.json();
   	                teslimatUcreti = parseFloat(seller.deliveryFee) || 15.00;
   	                // Cache'le
   	                cachedDeliveryFee = teslimatUcreti;
   	                cachedSellerId = sellerId;
   	            }
   	        } catch (e) {
   	        }
   	    }
   	}

   	// Kupon indirimi varsa çıkar
   	var kuponIndirimi = 0;
    var validCoupon = getValidAppliedCouponForCurrentCart();
    if (validCoupon && validCoupon.discountAmount) {
        kuponIndirimi = parseFloat(validCoupon.discountAmount) || 0;
   	}
   	
   	var toplam = ara + teslimatUcreti - kuponIndirimi;
   	toplam = Math.max(0, toplam);
    
    var cartCountSpan = document.getElementById('cart-count');
    var cartButtonLi = document.getElementById('cart-button-li');
    var cartButton = document.getElementById('cart-button');
    var checkoutBtn = document.querySelector('.order-summary .btn-primary');
    var couponInput = document.getElementById('coupon');
    var couponBtn = document.querySelector('.coupon-form .btn-secondary');
    var summaryCard = document.querySelector('.order-summary .card-content');
    
    // Karışık sepet kontrolü
    var isMixed = false;
    var isMixedSeller = false;
    if (sepet.length > 1) {
        var firstIsCargo = !!sepet[0].urun.is_uzak_mesafe;
        var firstSellerId = sepet[0].urun.sellerId || sepet[0].urun.seller_id;
        for (var i = 1; i < sepet.length; i++) {
            if (!!sepet[i].urun.is_uzak_mesafe !== firstIsCargo) {
                isMixed = true;
            }
            if ((sepet[i].urun.sellerId || sepet[i].urun.seller_id) !== firstSellerId) {
                isMixedSeller = true;
            }
            if (isMixed || isMixedSeller) break;
        }
    }

    // Uyarı mesajını yönet
    var mixedWarning = document.getElementById('cart-mixed-warning');
    if (isMixed || isMixedSeller) {
        if (!mixedWarning) {
            mixedWarning = document.createElement('div');
            mixedWarning.id = 'cart-mixed-warning';
            mixedWarning.className = 'error-alert';
            mixedWarning.style.cssText = 'background: #FEE2E2; color: #DC2626; padding: 1rem; border-radius: 8px; margin-bottom: 1.5rem; text-align: center; border: 1px solid #FECACA; font-weight: 600;';
            
            if (isMixedSeller) {
                mixedWarning.innerHTML = '⚠️ Sepetinizde farklı restoranlardan ürünler bulunuyor. Lütfen devam etmek için ürünleri tek bir restoranla sınırlayın.';
            } else {
                mixedWarning.innerHTML = '⚠️ Sepetinizde kargo ürünleri ve normal ürünler bir arada bulunuyor. Lütfen devam etmek için ürünlerden birini sepetten çıkarın veya sepetinizi temizleyin.';
            }
            
            var cartList = document.querySelector('.cart-items-list');
            if (cartList) cartList.insertAdjacentElement('beforebegin', mixedWarning);
        } else {
            mixedWarning.style.display = 'block';
            if (isMixedSeller) {
                mixedWarning.innerHTML = '⚠️ Sepetinizde farklı restoranlardan ürünler bulunuyor. Lütfen devam etmek için ürünleri tek bir restoranla sınırlayın.';
            } else {
                mixedWarning.innerHTML = '⚠️ Sepetinizde kargo ürünleri ve normal ürünler bir arada bulunuyor. Lütfen devam etmek için ürünlerden birini sepetten çıkarın veya sepetinizi temizleyin.';
            }
        }
        
        if (checkoutBtn) {
            checkoutBtn.classList.add('btn-disabled');
            checkoutBtn.style.pointerEvents = 'none';
            checkoutBtn.style.opacity = '0.5';
            checkoutBtn.textContent = 'ÖDEME YAPILAMAZ';
        }
        if (couponInput) couponInput.disabled = true;
        if (couponBtn) couponBtn.disabled = true;
    } else {
        if (mixedWarning) mixedWarning.style.display = 'none';
        if (checkoutBtn) {
            // Sepet boşsa checkout butonu da pasif
            if (sepet.length === 0) {
                checkoutBtn.classList.add('btn-disabled');
                checkoutBtn.style.pointerEvents = 'none';
                checkoutBtn.style.opacity = '0.5';
                checkoutBtn.textContent = 'Sepet Boş';
            } else {
                checkoutBtn.classList.remove('btn-disabled');
                checkoutBtn.style.pointerEvents = 'auto';
                checkoutBtn.style.opacity = '1';
                checkoutBtn.textContent = 'Siparişi Tamamla';
            }
        }
        if (couponInput) couponInput.disabled = false;
        if (couponBtn) couponBtn.disabled = false;
    }

    if (cartCountSpan) {
        cartCountSpan.textContent = adetTop;
    }

    if (cartButtonLi) {
        const path = window.location.pathname;
        const isPanelPage = isPanelPath(path);
        
        if (isPanelPage) {
            cartButtonLi.style.display = 'none';
        } else {
            const cachedUser = localStorage.getItem('user');
            if (cachedUser) {
                try {
                    const user = JSON.parse(cachedUser);
                    if (user.role === 'seller' || user.role === 'courier' || user.role === 'admin') {
                        cartButtonLi.style.display = 'none';
                        return;
                    }
                } catch (e) {
                }
            }
            
            // Buyer için sepet butonunu daima göster
            cartButtonLi.style.display = 'block';
        }
    }

    if (!cartCountSpan && !cartButtonLi) {
        var headerLink = document.querySelector('.site-header a[href*="cart"]');
        if (headerLink) {
            var isActive = headerLink.classList.contains('active');
            headerLink.innerHTML = 'Sepet (' + adetTop + ')';
            if(isActive) headerLink.classList.add('active');
        }
    }
   	
   	var sepetListeAlani = document.querySelector('.cart-items-list'); 
   	if (sepetListeAlani)
	{
   	 	sepetListeAlani.innerHTML = '';
   	 	
   	 	for(var i=0; i<sepet.length; i++)
		{
   	 	 	var s = sepet[i];
   	 	 	var li = document.createElement('div'); 
   	 	 	li.className = 'card cart-item'; 
   	 	 	
   	 	 	// Güvenli değer çekme
   	 	 	var urun = s.urun || {};
   	 	 	var urunId = urun.id || s.id || '';
   	 	 	var urunAd = (urun.ad || urun.name || 'Ürün').toString().trim() || 'Ürün';
   	 	 	var urunSatici = (urun.satici || 'Ev Lezzetleri').toString().trim() || 'Ev Lezzetleri';
   	 	 	
   	 	 	var urunGorsel = urun.gorsel || urun.imageUrl || '';
   	 	 	if (!urunGorsel || 
   	 	 	    typeof urunGorsel !== 'string' ||
   	 	 	    !urunGorsel.startsWith('http') || 
   	 	 	    urunGorsel.includes('via.placeholder.com') ||
   	 	 	    urunGorsel.includes('placeholder.com')) {
   	 	 	    var urunAdShort = urunAd.substring(0, 10);
   	 	 	    urunGorsel = `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100" fill="#f0f0f0"/><text x="50%" y="50%" font-family="Arial" font-size="12" fill="#666" text-anchor="middle" dominant-baseline="middle">${urunAdShort}</text></svg>`)}`;
   	 	 	}
   	 	 	
   	 	 	li.innerHTML = 
   	 	 	 	'<img src="' + escHtml(urunGorsel) + '" alt="' + escHtml(urunAd) + '" class="cart-item-image" data-fallback="hide">' +
   	 	 	 	'<div class="cart-item-details">' +
   	 	 	 	 	'<h3 class="card-title">' + escHtml(urunAd) + '</h3>' +
   	 	 	 	 	'<p class="card-text">Satıcı: <strong>' + escHtml(urunSatici) + '</strong></p>' +
   	 	 	 	'</div>' +
   	 	 	 	'<div class="cart-item-quantity">' +
   	 	 	 	 	'<button class="quantity-btn" data-az="' + escHtml(urunId) + '">-</button>' +
   	 	 	 	 	'<input type="text" value="'+(s.adet || 1)+'" class="quantity-input" readonly>' +
   	 	 	 	 	'<button class="quantity-btn" data-art="' + escHtml(urunId) + '">+</button>' +
   	 	 	 	'</div>' +
   	 	 	 	'<div class="cart-item-price">' + tl(s.aratoplam()) + '</div>' +
   	 	 	 	'<button class="cart-item-remove" data-sil="' + escHtml(urunId) + '" title="Sepetten Çıkar">×</button>';
   	 	 	sepetListeAlani.appendChild(li);
   	 	}
   	 	
   	 	document.getElementById('summary-subtotal').textContent = tl(ara);
   	 	document.getElementById('summary-delivery').textContent = tl(teslimatUcreti);
   	 	
   	 	var couponDiscountRow = document.getElementById('summary-coupon-discount');
   	 	if (kuponIndirimi > 0) {
   	 	    if (!couponDiscountRow) {
            // :has() CSS selector bazı eski tarayıcılarda desteklenmiyor — JS fallback
            var deliveryEl = document.getElementById('summary-delivery');
            var deliveryRow = deliveryEl ? deliveryEl.closest('.summary-row') : null;
   	 	        if (deliveryRow) {
   	 	            var couponRow = document.createElement('div');
   	 	            couponRow.className = 'summary-row';
   	 	            couponRow.id = 'summary-coupon-discount';
        	            couponRow.innerHTML = '<span>Kupon İndirimi (' + escHtml((validCoupon && validCoupon.code) || '') + ')</span><span style="color: #27AE60;">-' + tl(kuponIndirimi) + '</span>';
   	 	            deliveryRow.insertAdjacentElement('afterend', couponRow);
   	 	        }
   	 	    } else {
        	        couponDiscountRow.innerHTML = '<span>Kupon İndirimi (' + escHtml((validCoupon && validCoupon.code) || '') + ')</span><span style="color: #27AE60;">-' + tl(kuponIndirimi) + '</span>';
   	 	    }
   	 	} else if (couponDiscountRow) {
   	 	    couponDiscountRow.remove();
   	 	}
   	 	
   	 	document.getElementById('summary-total').textContent = tl(toplam);
   	 	
   	 	var bosGoster = document.getElementById('cart-empty');
   	 	var doluGoster = document.getElementById('cart-layout');
   	 	if(bosGoster && doluGoster)
		{ 
   	 	 	if(sepet.length === 0)
			{
   	 	 	 	bosGoster.style.display = 'block';
   	 	 	 	doluGoster.style.display = 'none';
   	 	 	}
			else
			{
   	 	 	 	bosGoster.style.display = 'none';
   	 	 	 	doluGoster.style.display = 'flex'; 
   	 	 	}
   	 	}
   	}
    
    if (window.updateFloatingCart) {
        window.updateFloatingCart();
   	}
    
    if (window.location.pathname.includes('/buyer/cart')) {
        loadAvailableCoupons().catch(function() {});
    }
}

window.getSepet = function(){
	return sepet; 
}

window.getSepetTotals = async function(){
   	var ara = 0, adetTop = 0;
   	for(var i=0; i<sepet.length; i++)
	{ 
 	 	ara += sepet[i].aratoplam(); 
 	 	adetTop += sepet[i].adet; 
 	}
   	
   	ara = Math.round(ara * 100) / 100;
   	adetTop = Math.round(adetTop);
   	
   	var teslimatUcreti = 15.00;
   	if (sepet.length > 0) {
   	    var firstItem = sepet[0];
        var isCargo = !!(firstItem.urun?.is_uzak_mesafe);
   	    var sellerId = firstItem.urun?.sellerId || firstItem.urun?.seller_id || null;
   	    
        if (isCargo) {
            if (window.__cargoQuote && typeof window.__cargoQuote.fee === 'number') {
                teslimatUcreti = window.__cargoQuote.fee;
            } else {
                var cargoInfoT = await getirKargoBilgisi(sellerId);
                teslimatUcreti = hesaplaKargoUcreti(cargoInfoT, ara);
            }
        } else if (cachedDeliveryFee && cachedSellerId === sellerId) {
   	        teslimatUcreti = cachedDeliveryFee;
   	    } else if (sellerId) {
   	        try {
   	            const baseUrl = window.getBaseUrl ? window.getBaseUrl() : '';
   	            const sellerResponse = await fetch(`${baseUrl}/api/sellers/${sellerId}`);
   	            if (sellerResponse.ok) {
   	                const seller = await sellerResponse.json();
   	                teslimatUcreti = parseFloat(seller.deliveryFee) || 15.00;
   	                cachedDeliveryFee = teslimatUcreti;
   	                cachedSellerId = sellerId;
   	            }
   	        } catch (e) {
   	        }
   	    }
   	}

   	// Kargoda ücret satıcı ayarına göre hesaplandı — gel al (forcePickup) dışında sıfırlama
   	if (window.forcePickupDeliveryFee && !isCargo) {
        teslimatUcreti = 0.00;
   	} else {
   	    teslimatUcreti = Math.round(teslimatUcreti * 100) / 100;
   	}

   	
   	var kuponIndirimi = 0;
    var validCoupon = getValidAppliedCouponForCurrentCart();
    if (validCoupon && validCoupon.discountAmount) {
        kuponIndirimi = Math.round(parseFloat(validCoupon.discountAmount) * 100) / 100;
   	}
   	
   	var toplam = Math.round((ara + teslimatUcreti - kuponIndirimi) * 100) / 100;
   	toplam = Math.max(0, toplam);
   	
   	return { ara: ara, teslimat: teslimatUcreti, kuponIndirimi: kuponIndirimi, toplam: toplam };
}

// Geçmiş siparişten sepete ürün eklemek için yardımcı fonksiyon
window.addToCartById = async function(mealId, quantity) {
    try {
        await sepeteEkle(mealId, quantity || 1);
    } catch (e) {
        console.error('Siparişi tekrarla sepete ekleme hatası:', e);
    }
};

window.sepetiTemizle = function(){
   	sepet = [];
    syncAppliedCouponState(null);
   	sepetiKaydet();
}

var cartEventListenersAttached = false;
var couponEventListenersAttached = false;

function attachCartEventListeners() {
    if (cartEventListenersAttached) {
        return;
    }
    cartEventListenersAttached = true;

document.addEventListener('click', function(e){
   	var t = e.target.closest('button'); 
   	if(!t)
	{
            return; 
        }

        if (t.disabled) {
		return; 
	}

   	var mealCard = e.target.closest('.meal-card');

   	if (mealCard && t.classList.contains('btn-primary'))
	{
            if (t.dataset.processing === 'true') {
                return;
            }
            t.dataset.processing = 'true';
            t.disabled = true;

   	 	var yemekAdi = mealCard.querySelector('.card-title').textContent;
   	 	
   	 	var bulunanYemek = null;
   	 	for (var saticiId in window.MOCK_MENUS)
		{
   	 	 	if (window.MOCK_MENUS.hasOwnProperty(saticiId))
			{
   	 	 	 	var menu = window.MOCK_MENUS[saticiId];
   	 	 	 	for (var j = 0; j < menu.length; j++)
				{
   	 	 	 	 	if (menu[j].name === yemekAdi)
					{
   	 	 	 	 	 	bulunanYemek = menu[j];
   	 	 	 	 	 	break;
   	 	 	 	 	}
   	 	 	 	}
   	 	 	}
   	 	 	if (bulunanYemek)
			{
				break;
			}
   	 	}

   	 	if (bulunanYemek)
		{
   	 	 	var orjinalText = t.innerHTML;
                t.textContent = 'Ekleniyor...';
                
                sepeteEkle(bulunanYemek.id, 1).then(function() {
   	 	 	t.textContent = 'Eklendi!';
                    setTimeout(function(){ 
                        t.innerHTML = orjinalText; 
                        t.disabled = false;
                        t.dataset.processing = 'false';
                    }, 1000);
                }).catch(function(error) {
                    t.innerHTML = orjinalText;
                    t.disabled = false;
                    t.dataset.processing = 'false';
                });
   	 	}
		else
		{
                t.disabled = false;
                t.dataset.processing = 'false';
   	 	}
   	 	return;
   	}

 	var silId = t.getAttribute('data-sil');
   	if (silId !== null)
	{
   	 	sepettenSil(silId);
   	 	return;
   	}

 	var artId = t.getAttribute('data-art');
   	if (artId !== null)
	{
            if (t.dataset.processing === 'true') {
                return;
            }
            t.dataset.processing = 'true';
   	 	adetArtirAzalt(artId, 1);
            setTimeout(function() {
                t.dataset.processing = 'false';
            }, 300);
   	 	return;
   	}

 	var azId = t.getAttribute('data-az');
 	if (azId !== null)
	{
            if (t.dataset.processing === 'true') {
                return;
            }
            t.dataset.processing = 'true';
 	 	adetArtirAzalt(azId, -1);
            setTimeout(function() {
                t.dataset.processing = 'false';
            }, 300);
 	 	return;
 	}
});
}
//Kupon
async function applyCoupon() {
    try {
        var couponInput = document.getElementById('coupon');
        var couponButton = document.querySelector('.coupon-form button');
        
        if (!couponInput) {
            return;
        }
        
        var couponCode = couponInput.value.trim();
        if (!couponCode) {
            alert('Lütfen bir kupon kodu girin.');
            return;
        }
        
        var totals = await window.getSepetTotals();
        var subtotal = totals.ara;
        
        if (subtotal <= 0) {
            alert('Sepetinizde ürün bulunmuyor.');
            return;
        }
        
        var sellerId = null;
        if (sepet.length > 0 && sepet[0].urun) {
            sellerId = sepet[0].urun.sellerId || sepet[0].urun.seller_id || null;
            
            for (var i = 1; i < sepet.length; i++) {
                var itemSellerId = sepet[i].urun?.sellerId || sepet[i].urun?.seller_id || null;
                if (itemSellerId !== sellerId) {
                    alert('Kupon kodu sadece aynı restorandan ürünler için uygulanabilir. Sepetinizde farklı restoranlardan ürünler bulunuyor.');
                    return;
                }
            }
        }
        
        if (couponButton) {
            couponButton.disabled = true;
            couponButton.textContent = 'Kontrol ediliyor...';
        }
        
        // API'ye istek gönder
        const baseUrl = window.getBaseUrl ? window.getBaseUrl() : '';
        const response = await fetch(`${baseUrl}/api/cart/validate-coupon`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            credentials: 'include',
            body: JSON.stringify({
                code: couponCode,
                subtotal: subtotal,
                sellerId: sellerId
            })
        });
        
        const data = await response.json();
        
        if (!response.ok || !data.success) {
            alert(data.message || 'Kupon kodu geçersiz.');
            if (couponButton) {
                couponButton.disabled = false;
                couponButton.textContent = 'Uygula';
            }
            return;
        }
        
        var couponWithContext = Object.assign({}, data.coupon || {});
        couponWithContext.sellerId = sellerId ? parseInt(sellerId, 10) : null;
        syncAppliedCouponState(couponWithContext);
        
        couponInput.disabled = true;
        couponInput.value = couponCode.toUpperCase();
        
        if (couponButton) {
            couponButton.textContent = 'Kaldır';
            couponButton.disabled = false;
            var newButton = couponButton.cloneNode(true);
            couponButton.parentNode.replaceChild(newButton, couponButton);
            newButton.addEventListener('click', function(e) {
                e.preventDefault();
                e.stopPropagation();
                removeCoupon();
            });
        }
        
        sepetiYenile();
        
        loadAvailableCoupons();
        
    } catch (error) {
        alert('Kupon uygulanırken bir hata oluştu. Lütfen tekrar deneyin.');
        var couponButton = document.querySelector('.coupon-form button');
        if (couponButton) {
            couponButton.disabled = false;
            couponButton.textContent = 'Uygula';
        }
    }
}

async function loadAvailableCoupons() {
    try {
        // Giriş yapılmamışsa kuponu çekme
        if (!await checkAuth()) return;

        if (sepet.length === 0) {
            var couponsSection = document.getElementById('available-coupons-section');
            if (couponsSection) {
                couponsSection.style.display = 'none';
            }
            return;
        }
        
        var sellerId = null;
        if (sepet.length > 0 && sepet[0].urun) {
            sellerId = sepet[0].urun.sellerId || sepet[0].urun.seller_id || null;
        }
        
        var totals = await window.getSepetTotals();
        var subtotal = totals.ara;
        
        const baseUrl = window.getBaseUrl ? window.getBaseUrl() : '';
        const response = await fetch(`${baseUrl}/api/buyer/coupons/active`, {
            credentials: 'include'
        });
        
        if (!response.ok) {
            return;
        }
        
        const data = await response.json();
        if (!data.success || !data.coupons) {
            return;
        }
        
        var applicableCoupons = data.coupons.filter(function(coupon) {
            if (!coupon.applicableSellerIds || coupon.applicableSellerIds.length === 0) {
                return true;
            }
            
            if (sellerId && coupon.applicableSellerIds.includes(parseInt(sellerId))) {
                return true;
            }
            
            return false;
        });
        
        applicableCoupons = applicableCoupons.filter(function(coupon) {
            return subtotal >= coupon.minOrderAmount;
        });
        
        var couponsSection = document.getElementById('available-coupons-section');
        var couponsList = document.getElementById('available-coupons-list');
        
        if (!couponsSection || !couponsList) {
            return;
        }
        
        if (applicableCoupons.length === 0) {
            couponsSection.style.display = 'none';
            var reminder = document.getElementById('cart-coupon-reminder');
            if (reminder) reminder.style.display = 'none';
            return;
        }
        couponsSection.style.display = 'block';
        var reminderEl = document.getElementById('cart-coupon-reminder');
        if (reminderEl) reminderEl.style.display = 'block';
        couponsList.innerHTML = '';
        
        applicableCoupons.forEach(function(coupon) {
            var discountText = '';
            if (coupon.discountType === 'percentage') {
                discountText = '%' + coupon.discountValue + ' İndirim';
            } else {
                discountText = coupon.discountValue + ' TL İndirim';
            }
            
            var minOrderText = coupon.minOrderAmount > 0 
                ? 'Min. ' + tl(coupon.minOrderAmount) + ' TL'
                : '';
            
            var isApplied = appliedCoupon && (appliedCoupon.code === coupon.code || appliedCoupon.id === coupon.id);
            var couponCard = document.createElement('div');
            couponCard.className = 'coupon-card';
            couponCard.style.cssText = 'padding: 0.75rem; border: 1px solid ' + (isApplied ? '#4CAF50' : 'var(--border-color)') + '; border-radius: 6px; background: ' + (isApplied ? 'rgba(76, 175, 80, 0.1)' : 'var(--bg-color)') + '; cursor: ' + (isApplied ? 'default' : 'pointer') + '; transition: all 0.2s;';
            if (!isApplied) {
                couponCard.onmouseover = function() {
                    this.style.borderColor = '#4CAF50';
                    this.style.background = 'rgba(76, 175, 80, 0.05)';
                };
                couponCard.onmouseout = function() {
                    this.style.borderColor = 'var(--border-color)';
                    this.style.background = 'var(--bg-color)';
                };
                couponCard.onclick = async function() {
                    var couponInput = document.getElementById('coupon');
                    if (couponInput) couponInput.value = coupon.code;
                    await applyCoupon();
                };
            }
            couponCard.innerHTML =
                '<div style="display: flex; justify-content: space-between; align-items: center;">' +
                    '<div>' +
                        '<strong style="color: #4CAF50; font-size: 0.9rem;">' + escHtml(coupon.code) + '</strong>' +
                        '<div style="font-size: 0.85rem; color: var(--text-color-light); margin-top: 0.25rem;">' + discountText +
                        (minOrderText ? ' • ' + minOrderText : '') + '</div>' +
                        (coupon.description ? '<div style="font-size: 0.8rem; color: var(--text-color-light); opacity: 0.8; margin-top: 0.25rem;">' + escHtml(coupon.description) + '</div>' : '') +
                    '</div>' +
                    '<span style="font-size: 0.75rem; color: ' + (isApplied ? '#4CAF50' : 'var(--text-color-light)') + ';">' + (isApplied ? '✓ Uygulandı' : 'Kullan') + '</span>' +
                '</div>';
            couponsList.appendChild(couponCard);
        });
        
    } catch (error) {
    }
}

function removeCoupon() {
    syncAppliedCouponState(null);
    var couponInput = document.getElementById('coupon');
    var couponButton = document.querySelector('.coupon-form button');
    
    if (couponInput) {
        couponInput.value = '';
        couponInput.disabled = false;
    }
    
    if (couponButton) {
        couponButton.textContent = 'Uygula';
        couponButton.disabled = false;
        var newButton = couponButton.cloneNode(true);
        couponButton.parentNode.replaceChild(newButton, couponButton);
        newButton.addEventListener('click', function(e) {
            e.preventDefault();
            e.stopPropagation();
            applyCoupon();
        });
    }
    
    sepetiYenile();
    
    loadAvailableCoupons();
}

document.addEventListener('click', function(e) {
	var cartLink = e.target.closest('a[href*="/buyer/cart"]');
	if (!cartLink) return;
	sepetiYukle();
	if (sepet.length === 0) {
		e.preventDefault();
		alert('Sepetiniz boş. Ana sayfaya yönlendiriliyorsunuz.');
		var baseUrl = window.getBaseUrl ? window.getBaseUrl() : '';
		window.location.href = baseUrl ? baseUrl + '/' : '/';
	}
}, true);

document.addEventListener('DOMContentLoaded', async function(){
	const isAuthPage = window.location.pathname.includes('/login') || 
	                   window.location.pathname.includes('/register') ||
	                   window.location.pathname.includes('/forgot-password') ||
	                   window.location.pathname.includes('/reset-password');
	if (isAuthPage) {
		return;
	}
	
   	sepetiYukle();
    try {
        var storedCoupon = localStorage.getItem(APPLIED_COUPON_STORAGE_KEY);
        if (storedCoupon) {
            var parsedCoupon = JSON.parse(storedCoupon);
            syncAppliedCouponState(parsedCoupon);
        } else {
            syncAppliedCouponState(null);
        }
    } catch (e) {
        syncAppliedCouponState(null);
    }

    if (appliedCoupon && !getValidAppliedCouponForCurrentCart()) {
        syncAppliedCouponState(null);
    }

   	if (window.location.pathname.includes('/buyer/cart') || window.location.pathname.includes('/buyer/checkout')) {
   		if (sepet.length === 0) {
   			alert('Sepetiniz boş. Ana sayfaya yönlendiriliyorsunuz.');
   			const baseUrl = window.getBaseUrl ? window.getBaseUrl() : '';
   			window.location.href = baseUrl || '/';
   			return;
   		}
   		if (!await checkAuth()) {
   			alert('Sepeti görüntülemek için lütfen giriş yapın.');
   			const baseUrl = window.getBaseUrl ? window.getBaseUrl() : '';
   			window.location.href = `${baseUrl}/login?redirect=${encodeURIComponent(window.location.pathname)}`;
   			return;
   		}
   	}
   	
   	sepetiYenile();
   	attachCartEventListeners();
   	
   	if (!couponEventListenersAttached) {
   	    couponEventListenersAttached = true;
   	    
   	    var couponButton = document.querySelector('.coupon-form button');
   	    if (couponButton) {
   	        couponButton.addEventListener('click', function(e) {
   	            e.preventDefault();
   	            e.stopPropagation();
   	            applyCoupon();
   	        });
   	    }
   	    
   	    var couponInput = document.getElementById('coupon');
   	    if (couponInput) {
   	        couponInput.addEventListener('keypress', function(e) {
   	            if (e.key === 'Enter') {
   	                e.preventDefault();
   	                e.stopPropagation();
   	                applyCoupon();
   	            }
   	        });
   	    }
   	}
   	
   	loadAvailableCoupons();
});