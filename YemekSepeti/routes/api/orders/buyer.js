/**
 * Siparişler — alıcı işlemleri (oluşturma, listeler, tekrar, iptal, detay)
 * (orders.js dosyasından bölündü — erişim kontrolü üst router'da)
 */
const express = require("express");
const db = require("../../../config/database");
const { Iyzipay, getIyzipay } = require("../../../lib/iyzicoClient");
const { requireAuth, requireRole } = require("../../../middleware/auth");
const { sequelize } = require("../../../config/database");
const { Meal, Seller, Address, Order, OrderItem, User, Coupon, CouponUsage, CourierTask, Review } = require("../../../models");
const { Op } = require("sequelize");
const { createNotification } = require("../../../lib/notificationHelper");
const { refundIyzicoPaymentForOrder } = require("../../../lib/iyzicoRefund");
const iyzicoCards = require("../../../lib/iyzicoCards");
const { ALLOWED_PAYMENT_METHODS, buildIyzicoBasketItems, isDeadlockError, getStatusText } = require("../../../lib/orderHelpers");
const { debitWalletForOrder, refundWalletForOrder } = require("../../../lib/walletHelper");
const { evaluateOpeningHours } = require("../../../lib/openingHours");
const { debugLog } = require("../../../config/logger");
const { restoreOrderStock } = require("../../../lib/orderStock");
const { sendOrderReceivedEmail } = require("../../../config/email");
const { evaluateCargo } = require("../../../lib/cargoGeo");
const router = express.Router();

router.post("/", requireRole('buyer'), async (req, res) => {
    try {
        const { cart, address, paymentMethod, couponCode, iyzicoCard, iyzicoSavedCardId, iyzicoSavedCardCvc, deliveryType, cashPaymentMethod } = req.body;
        // isCargoOrder (ürünlerin uzak mesafe olması) belirlendikten sonra 'cargo'ya sabitlenir
        let finalDeliveryType = (deliveryType === 'pickup') ? 'pickup' : (deliveryType === 'cargo') ? 'cargo' : 'delivery';
        const finalCashPaymentMethod = paymentMethod === 'cash'
            ? (cashPaymentMethod === 'card' ? 'card' : 'cash')
            : null;

        const userId = req.session.user.id;

        if (!cart || !Array.isArray(cart) || cart.length === 0) {
            return res.status(400).json({
                success: false,
                message: "Sepet boş olamaz."
            });
        }

        for (const cartItem of cart) {
            const q = Number(cartItem?.adet ?? cartItem?.quantity ?? 1);
            if (!Number.isInteger(q) || q < 1 || q > 50) {
                return res.status(400).json({
                    success: false,
                    message: "Sepetteki ürün adetleri 1-50 arasında tam sayı olmalıdır."
                });
            }
        }

        if (!ALLOWED_PAYMENT_METHODS.includes(paymentMethod)) {
            return res.status(400).json({
                success: false,
                message: "Geçersiz ödeme yöntemi. Lütfen kart, kapıda ödeme veya cüzdan seçin."
            });
        }

        if (!address && finalDeliveryType !== 'pickup' && finalDeliveryType !== 'cargo') {
            return res.status(400).json({ 
                success: false, 
                message: "Adres bilgisi gereklidir." 
            });
        }

        try {
            const firstCartItem = cart[0];
            let sellerId = null;
            if (firstCartItem?.urun?.sellerId) {
                sellerId = parseInt(firstCartItem.urun.sellerId);
            } else if (firstCartItem?.urun?.seller_id) {
                sellerId = parseInt(firstCartItem.urun.seller_id);
            } else if (firstCartItem?.sellerId) {
                sellerId = parseInt(firstCartItem.sellerId);
            }
            if (!sellerId) {
                const firstMealId = firstCartItem?.urun?.id || firstCartItem?.meal_id;
                if (firstMealId) {
                    const meal = await Meal.findByPk(firstMealId, {
                        attributes: ['seller_id']
                    });
                    if (meal) {
                        sellerId = meal.seller_id;
                    }
                }
            }
            if (!sellerId) {
                return res.status(400).json({ 
                    success: false, 
                    message: "Satıcı bilgisi bulunamadı. Lütfen sepete ürün ekleyin." 
                });
            }

            let addressId = typeof address === 'number' ? address : (typeof address === 'string' ? parseInt(address) : null);
            if (finalDeliveryType === 'pickup') {
                addressId = null;
            } else {
                if (addressId) {
                    const addressCheck = await Address.findOne({
                        where: { id: addressId, user_id: userId },
                        attributes: ['id']
                    });
                    if (!addressCheck) {
                        addressId = null;
                    }
                }
                if (!addressId) {
                    const defaultAddress = await Address.findOne({
                        where: { user_id: userId, is_default: true },
                        attributes: ['id']
                    });
                    if (defaultAddress) {
                        addressId = defaultAddress.id;
                    } else {
                        // Sahte adres oluşturmak yerine kullanıcıyı bilgilendir
                        return res.status(400).json({
                            success: false,
                            message: "Teslimat adresi bulunamadı. Lütfen önce profilinizden bir adres ekleyin."
                        });
                    }
                }
            }
            const mealIds = cart
                .map(item => item.urun?.id || item.urun?.meal_id || item.meal_id)
                .filter(id => id != null);
            
            if (mealIds.length === 0) {
                return res.status(400).json({ 
                    success: false, 
                    message: "Geçersiz sepet içeriği." 
                });
            }

            const meals = await Meal.findAll({
                where: {
                    id: { [Op.in]: mealIds },
                    is_available: true,
                    is_approved: true
                },
                attributes: ['id', 'name', 'price', 'is_uzak_mesafe', 'seller_id', 'stock_quantity', 'cargo_weight_desi']
            });

            const mealPriceMap = {};
            const mealNameMap = {};
            const mealStockMap = {};
            const mealWeightMap = {};
            meals.forEach(meal => {
                mealPriceMap[meal.id] = parseFloat(meal.price);
                mealNameMap[meal.id] = meal.name;
                mealStockMap[meal.id] = meal.stock_quantity;
                mealWeightMap[meal.id] = parseFloat(meal.cargo_weight_desi) || 0;
            });

            // Karışık sepet kontrolü
            if (meals.length > 0) {
                const firstIsUzakMesafe = !!meals[0].is_uzak_mesafe;
                const mixedProducts = meals.filter(m => !!m.is_uzak_mesafe !== firstIsUzakMesafe);
                if (mixedProducts.length > 0) {
                    return res.status(400).json({
                        success: false,
                        message: "Kargo ürünleri (Uzak Mesafe) ile normal ürünler aynı siparişte bulunamaz. Lütfen sepetinizi düzenleyin."
                    });
                }
            }

            // Karışık satıcı kontrolü
            if (meals.length > 0) {
                const firstSellerId = meals[0].seller_id;
                const mixedSellers = meals.filter(m => m.seller_id !== firstSellerId);
                if (mixedSellers.length > 0) {
                    return res.status(400).json({
                        success: false,
                        message: "Farklı restoranlardan ürünler aynı siparişte bulunamaz. Lütfen sepetinizi düzenleyin."
                    });
                }
            }
            
            // GÜVENLİK: Satıcı, istemcinin gönderdiği sepet verisinden (urun.sellerId) DEĞİL, ürünlerin
            // veritabanındaki gerçek sahibinden alınır. Eskiden sahte sellerId ile kapalı dükkân, satıcıya özel
            // kupon ve gel-al kuralları atlatılabiliyor; sipariş yanlış satıcının paneline düşüyordu.
            if (meals.length > 0) {
                sellerId = meals[0].seller_id;
            }

            const isCargoOrder = meals.length > 0 && !!meals[0].is_uzak_mesafe;
            // Uzak mesafe ürünü içeren sipariş her zaman kargo olmalı — kurye akışına düşmesin
            if (isCargoOrder) finalDeliveryType = 'cargo';

            const missingMeals = mealIds.filter(id => !mealPriceMap[id]);
            if (missingMeals.length > 0) {
                return res.status(400).json({ 
                    success: false, 
                    message: `Bazı ürünler bulunamadı veya satışta değil. Ürün ID'leri: ${missingMeals.join(', ')}` 
                });
            }

            const seller = await Seller.findByPk(sellerId, {
                attributes: ['delivery_fee', 'is_active', 'is_open', 'pickup_enabled', 'opening_hours', 'location', 'latitude', 'longitude',
                    'cargo_pricing_mode', 'cargo_fee', 'cargo_free_threshold', 'cargo_fee_per_100km', 'cargo_regions', 'cargo_max_distance_km', 'cargo_fee_per_desi']
            });

            if (!seller) {
                return res.status(400).json({ 
                    success: false, 
                    message: "Satıcı bilgisi bulunamadı." 
                });
            }

            if (seller.is_active === false || seller.is_active === 0) {
                return res.status(400).json({
                    success: false,
                    message: "Bu dükkan şu an sipariş kabul etmiyor."
                });
            }

            if (seller.is_open === false || seller.is_open === 0) {
                return res.status(400).json({
                    success: false,
                    message: "Üzgünüz, bu dükkan şu an kapalı olduğu için sipariş alamıyor."
                });
            }

            // Çalışma saatleri kontrolü — satıcı panelinin kaydettiği format ({ days: { mon: {...} }, autoToggle }),
            // Europe/Istanbul saat dilimi ve gece yarısını geçen vardiyalar lib/openingHours.js'te ele alınır.
            // (Eskiden { monday: ... } formatı arandığı için kontrol hiç çalışmıyordu ve sunucu saati kullanılıyordu.)
            {
                const hoursEval = evaluateOpeningHours(seller.opening_hours);
                if (hoursEval && !hoursEval.open) {
                    const w = hoursEval.window;
                    return res.status(400).json({
                        success: false,
                        message: w && w.enabled && w.openText && w.closeText
                            ? `Bu dükkan şu an kapalı. Çalışma saatleri: ${w.openText} - ${w.closeText}`
                            : "Bu dükkan şu an kapalı."
                    });
                }
            }

            const pickupAllowed = seller.pickup_enabled !== false && seller.pickup_enabled !== 0;
            if (finalDeliveryType === 'pickup' && !pickupAllowed) {
                return res.status(400).json({
                    success: false,
                    message: "Bu restoran mağazadan teslim (Gel Al) siparişi kabul etmiyor."
                });
            }

            let deliveryFee = parseFloat(seller.delivery_fee) || 15.00;
            let subtotal = 0;
            for (const item of cart) {
                const mealId = item.urun?.id || item.urun?.meal_id || item.meal_id;
                const quantity = item.adet || item.quantity || 1;
                const mealPrice = mealPriceMap[mealId];
                
                if (!mealPrice) {
                    return res.status(400).json({
                        success: false,
                        message: `Ürün ID ${mealId} için fiyat bulunamadı.`
                    });
                }

                const stockQty = mealStockMap[mealId];
                if (stockQty !== -1 && stockQty != null && stockQty < quantity) {
                    return res.status(400).json({
                        success: false,
                        message: `${mealNameMap[mealId] || 'Ürün'} için yeterli stok yok (mevcut: ${stockQty}).`
                    });
                }

                subtotal += mealPrice * quantity;
            }
            subtotal = Math.round(subtotal * 100) / 100;
            if (finalDeliveryType === 'pickup') {
                deliveryFee = 0; // gel al — teslimat ücreti yok
            } else if (finalDeliveryType === 'cargo' || isCargoOrder) {
                // Kargo ücreti + bölge/mesafe uygunluğu satıcının ayarına göre değerlendirilir
                let destForCargo = null;
                if (addressId) {
                    const cargoAddr = await Address.findByPk(addressId, {
                        attributes: ['city', 'district', 'latitude', 'longitude']
                    });
                    if (cargoAddr) {
                        destForCargo = {
                            city: cargoAddr.city,
                            lat: cargoAddr.latitude,
                            lng: cargoAddr.longitude
                        };
                    }
                }
                // Ağırlık bazlı (by_weight) için sepetteki toplam desiyi hesapla
                let totalDesi = 0;
                for (const item of cart) {
                    const mid = item.urun?.id || item.urun?.meal_id || item.meal_id;
                    const qty = item.adet || item.quantity || 1;
                    totalDesi += (mealWeightMap[mid] || 0) * qty;
                }
                totalDesi = Math.round(totalDesi * 100) / 100;
                const cargoEval = evaluateCargo(seller, destForCargo || {}, subtotal, totalDesi);
                if (!cargoEval.eligible) {
                    return res.status(400).json({ success: false, message: cargoEval.message || "Bu adrese kargo gönderilemiyor." });
                }
                deliveryFee = cargoEval.fee;
            } else {
                deliveryFee = Math.round(deliveryFee * 100) / 100;
            }
            const totalAmount = Math.round((subtotal + deliveryFee) * 100) / 100;
            
            // Kupon validasyonu ve uygulaması
            let discountAmount = 0;
            let appliedCouponCode = null;
            let appliedCouponId = null;
            
            if (couponCode && couponCode.trim() !== '') {
                try {
                    const coupon = await Coupon.findOne({
                        where: {
                            code: couponCode.toUpperCase().trim(),
                            is_active: true
                        }
                    });
                    
                    if (!coupon) {
                        return res.status(400).json({
                            success: false,
                            message: "Geçersiz kupon kodu."
                        });
                    }
                    
                    // Zaman validasyonu
                    const now = new Date();
                    const validFrom = new Date(coupon.valid_from);
                    const validUntil = new Date(coupon.valid_until);
                    validUntil.setHours(23, 59, 59, 999);
                    
                    if (now < validFrom) {
                        return res.status(400).json({
                            success: false,
                            message: "Bu kupon henüz geçerli değil."
                        });
                    }
                    
                    if (now > validUntil) {
                        return res.status(400).json({
                            success: false,
                            message: "Bu kupon süresi dolmuş."
                        });
                    }
                    
                    // Minimum tutar kontrolü
                    if (parseFloat(subtotal) < parseFloat(coupon.min_order_amount || 0)) {
                        return res.status(400).json({
                            success: false,
                            message: `Bu kupon minimum ${parseFloat(coupon.min_order_amount)} TL sipariş için geçerlidir.`
                        });
                    }
                    
                    // Satıcı kontrolü - tüm roller için uygulanabilir (applicable_seller_ids null ise)
                    if (coupon.applicable_seller_ids && sellerId) {
                        let applicableSellers = [];
                        try {
                            applicableSellers = typeof coupon.applicable_seller_ids === 'string' 
                                ? JSON.parse(coupon.applicable_seller_ids) 
                                : coupon.applicable_seller_ids;
                        } catch (e) {
                            applicableSellers = [];
                        }
                        
                        if (Array.isArray(applicableSellers) && applicableSellers.length > 0) {
                            const sellerIdNum = parseInt(sellerId);
                            if (!applicableSellers.includes(sellerIdNum)) {
                                return res.status(400).json({
                                    success: false,
                                    message: "Bu kupon bu satıcı için geçerli değil."
                                });
                            }
                        }
                    }
                    
                    // Kullanım limiti kontrolü (-1 = sınırsız, 0 = devre dışı, >0 = limitli)
                    if (coupon.usage_limit === 0) {
                        return res.status(400).json({
                            success: false,
                            message: "Bu kupon artık kullanılamaz."
                        });
                    }
                    if (coupon.usage_limit > 0) {
                        const actualUsageCount = await CouponUsage.count({
                            where: { coupon_id: coupon.id }
                        });
                        if (actualUsageCount >= coupon.usage_limit) {
                            return res.status(400).json({
                                success: false,
                                message: "Bu kupon kullanım limiti dolmuş."
                            });
                        }
                    }

                    // Kişi başı kullanım limiti kontrolü
                    const perUserLimit = coupon.per_user_limit !== undefined && coupon.per_user_limit !== null ? coupon.per_user_limit : 1;
                    if (perUserLimit !== -1) {
                        const userUsageCount = await CouponUsage.count({
                            where: { coupon_id: coupon.id, user_id: userId }
                        });
                        if (userUsageCount >= perUserLimit) {
                            return res.status(400).json({
                                success: false,
                                message: perUserLimit === 1
                                    ? "Bu kuponu daha önce kullandınız."
                                    : `Bu kuponu en fazla ${perUserLimit} kez kullanabilirsiniz.`
                            });
                        }
                    }
                    
                    // İndirim tutarı hesapla
                    if (coupon.discount_type === 'percentage') {
                        discountAmount = (parseFloat(subtotal) * parseFloat(coupon.discount_value)) / 100;
                        if (coupon.max_discount_amount) {
                            discountAmount = Math.min(discountAmount, parseFloat(coupon.max_discount_amount));
                        }
                    } else {
                        discountAmount = parseFloat(coupon.discount_value);
                    }
                    
                    discountAmount = Math.min(discountAmount, parseFloat(subtotal));
                    discountAmount = Math.max(0, discountAmount); // negatif max_discount_amount güvenlik sınırı
                    discountAmount = Math.round(discountAmount * 100) / 100;
                    
                    appliedCouponCode = coupon.code;
                    appliedCouponId = coupon.id;
                    
                    debugLog('Kupon uygulandı', { code: coupon.code, discountAmount });
                } catch (couponError) {
                    console.error('Kupon işleme hatası:', couponError.message);
                    // Kupon hatası sipariş oluşturmayı durdurmaz (warning olarak davran)
                    if (couponError.name === 'SequelizeError' || couponError.name === 'ValidationError') {
                        return res.status(500).json({
                            success: false,
                            message: "Kupon validasyonu sırasında bir hata oluştu."
                        });
                    }
                }
            }
            
            const finalTotal = Math.round((totalAmount - discountAmount) * 100) / 100;

            // İdempotency: aynı kullanıcı/satıcı için son 30 saniyede aynı tutarda oluşturulmuş bir
            // sipariş varsa (çift tıklama / istemci retry'ı), yeniden ödeme almadan o siparişi döndür.
            try {
                const recentDuplicate = await Order.findOne({
                    where: {
                        user_id: userId,
                        seller_id: sellerId,
                        total_amount: finalTotal.toFixed(2),
                        created_at: { [Op.gte]: new Date(Date.now() - 30 * 1000) }
                    },
                    order: [['created_at', 'DESC']],
                    attributes: ['id', 'order_number']
                });
                if (recentDuplicate) {
                    return res.json({
                        success: true,
                        message: "Bu sipariş zaten oluşturuldu.",
                        order: { id: recentDuplicate.id, orderNumber: recentDuplicate.order_number }
                    });
                }
            } catch (idemErr) {
                console.error('İdempotency kontrolü hatası (yok sayıldı):', idemErr.message);
            }

            let iyzicoPaymentData = null;

            if ((paymentMethod || "credit_card") === "iyzico") {
                if (!process.env.IYZICO_API_KEY || !process.env.IYZICO_SECRET_KEY) {
                    return res.status(500).json({
                        success: false,
                        message: "iyzico yapılandırması eksik. API anahtarlarını .env dosyasına ekleyin."
                    });
                }

                let paymentCard = null;
                if (iyzicoCard) {
                    if (!iyzicoCard.cardHolderName || !iyzicoCard.cardNumber || !iyzicoCard.expireMonth || !iyzicoCard.expireYear || !iyzicoCard.cvc) {
                        return res.status(400).json({ success: false, message: "iyzico kart bilgileri eksik." });
                    }
                    paymentCard = {
                        cardHolderName: String(iyzicoCard.cardHolderName),
                        cardNumber: String(iyzicoCard.cardNumber).replace(/\s/g, ""),
                        expireMonth: String(iyzicoCard.expireMonth).padStart(2, '0'),
                        expireYear: String(iyzicoCard.expireYear).slice(-2),
                        cvc: String(iyzicoCard.cvc),
                        registerCard: '0'
                    };
                } else if (iyzicoSavedCardId) {
                    const built = await iyzicoCards.buildPaymentCardFromSaved({
                        db, savedCardId: iyzicoSavedCardId, userId, cvc: iyzicoSavedCardCvc
                    });
                    if (built.error) {
                        return res.status(400).json({ success: false, message: built.error });
                    }
                    paymentCard = built.paymentCard;
                }
                if (!paymentCard) {
                    return res.status(400).json({ success: false, message: "iyzico kart bilgileri eksik." });
                }

                const selectedAddress = await Address.findByPk(addressId);
                const buyerUser = await User.findByPk(userId, {
                    attributes: ['fullname', 'phone', 'email', 'created_at']
                });

                const fullname = (buyerUser?.fullname || "Musteri").trim();
                const [firstName, ...surnameParts] = fullname.split(" ");
                const surname = surnameParts.length ? surnameParts.join(" ") : "Musteri";
                const gsmNumber = (buyerUser?.phone || "+905555555555").startsWith("+")
                    ? buyerUser.phone
                    : `+9${(buyerUser?.phone || "05555555555").replace(/\D/g, "")}`;

                const basketItems = buildIyzicoBasketItems({
                    cart,
                    mealPriceMap,
                    mealNameMap,
                    deliveryFee,
                    discountAmount,
                    subtotal
                });

                const paymentRequest = {
                    locale: Iyzipay.LOCALE.TR,
                    conversationId: `ORDER-${userId}-${Date.now()}`,
                    price: finalTotal.toFixed(2),
                    paidPrice: finalTotal.toFixed(2),
                    currency: Iyzipay.CURRENCY.TRY,
                    installment: "1",
                    basketId: `BASKET-${userId}-${Date.now()}`,
                    paymentChannel: Iyzipay.PAYMENT_CHANNEL.WEB,
                    paymentGroup: Iyzipay.PAYMENT_GROUP.PRODUCT,
                    paymentCard,
                    buyer: {
                        id: String(userId),
                        name: firstName || "Musteri",
                        surname,
                        gsmNumber,
                        email: buyerUser?.email || "test@example.com",
                        identityNumber: "11111111111",
                        lastLoginDate: new Date().toISOString().replace("T", " ").slice(0, 19),
                        registrationDate: new Date(buyerUser?.created_at || Date.now()).toISOString().replace("T", " ").slice(0, 19),
                        registrationAddress: selectedAddress?.full_address || selectedAddress?.detail || "Adres",
                        ip: req.ip || "85.34.78.112",
                        city: selectedAddress?.city || "Istanbul",
                        country: "Turkey",
                        zipCode: selectedAddress?.postal_code || "34000"
                    },
                    shippingAddress: {
                        contactName: fullname,
                        city: selectedAddress?.city || "Istanbul",
                        country: "Turkey",
                        address: selectedAddress?.full_address || selectedAddress?.detail || "Adres",
                        zipCode: selectedAddress?.postal_code || "34000"
                    },
                    billingAddress: {
                        contactName: fullname,
                        city: selectedAddress?.city || "Istanbul",
                        country: "Turkey",
                        address: selectedAddress?.full_address || selectedAddress?.detail || "Adres",
                        zipCode: selectedAddress?.postal_code || "34000"
                    },
                    basketItems
                };

                const paymentResult = await new Promise((resolve, reject) => {
                    getIyzipay().payment.create(paymentRequest, (err, result) => {
                        if (err) return reject(err);
                        return resolve(result);
                    });
                });

                if (!paymentResult || paymentResult.status !== "success") {
                    return res.status(400).json({
                        success: false,
                        message: paymentResult?.errorMessage || "iyzico ödeme başarısız."
                    });
                }
                iyzicoPaymentData = JSON.stringify({
                    paymentId: paymentResult.paymentId,
                    conversationId: paymentResult.conversationId,
                    itemTransactions: (paymentResult.itemTransactions || []).map((t) => ({
                        paymentTransactionId: t.paymentTransactionId,
                        paidPrice: t.paidPrice != null ? String(t.paidPrice) : String(t.price)
                    }))
                });
            }
            const MAX_ORDER_ATTEMPTS = 3;
            let order = null;
            let orderNumber = null;
            let lastDbError = null;

            for (let attempt = 0; attempt < MAX_ORDER_ATTEMPTS; attempt++) {
                const transaction = await sequelize.transaction();
                try {
                    if (appliedCouponId && discountAmount > 0) {
                        const couponRow = await Coupon.findByPk(appliedCouponId, { transaction });
                        if (!couponRow) {
                            await transaction.rollback();
                            return res.status(400).json({
                                success: false,
                                message: "Kupon bulunamadı."
                            });
                        }
                        if (couponRow.usage_limit === 0) {
                            await transaction.rollback();
                            return res.status(400).json({ success: false, message: "Bu kupon artık kullanılamaz." });
                        }
                        if (couponRow.usage_limit > 0) {
                            // Race condition önlemi: transaction içinde FOR UPDATE ile kilitle
                            const usageNow = await CouponUsage.count({
                                where: { coupon_id: appliedCouponId },
                                transaction,
                                lock: transaction.LOCK.UPDATE
                            });
                            if (usageNow >= couponRow.usage_limit) {
                                await transaction.rollback();
                                return res.status(400).json({
                                    success: false,
                                    message: "Bu kupon kullanım limiti dolmuş."
                                });
                            }
                        }
                        // Kişi başı — transaction içinde de kontrol et
                        const couponForLimit = await Coupon.findByPk(appliedCouponId, { attributes: ['per_user_limit'], transaction });
                        const txPerUserLimit = (couponForLimit && couponForLimit.per_user_limit !== undefined && couponForLimit.per_user_limit !== null) ? couponForLimit.per_user_limit : 1;
                        if (txPerUserLimit !== -1) {
                            const userUsageNow = await CouponUsage.count({
                                where: { coupon_id: appliedCouponId, user_id: userId },
                                transaction,
                                lock: transaction.LOCK.UPDATE
                            });
                            if (userUsageNow >= txPerUserLimit) {
                                await transaction.rollback();
                                return res.status(400).json({
                                    success: false,
                                    message: txPerUserLimit === 1
                                        ? "Bu kuponu daha önce kullandınız."
                                        : `Bu kuponu en fazla ${txPerUserLimit} kez kullanabilirsiniz.`
                                });
                            }
                        }
                    }

                    const timestamp = Date.now().toString().slice(-6);
                    const random = Math.floor(Math.random() * 1000).toString().padStart(3, '0');
                    orderNumber = `ORD-${new Date().getFullYear()}-${timestamp}${random}`;
                    order = await Order.create({
                        order_number: orderNumber,
                        user_id: userId,
                        seller_id: sellerId,
                        address_id: addressId,
                        delivery_type: finalDeliveryType,
                        payment_method: paymentMethod,
                        cash_payment_method: finalCashPaymentMethod,
                        subtotal: subtotal.toFixed(2),
                        delivery_fee: deliveryFee.toFixed(2),
                        discount_amount: discountAmount.toFixed(2),
                        coupon_code: appliedCouponCode,
                        total_amount: finalTotal.toFixed(2),
                        status: 'pending',
                        iyzico_payment_data: iyzicoPaymentData
                    }, { transaction });

                    const orderId = order.id;
                    const orderItems = [];
                    for (const item of cart) {
                        const mealId = item.urun?.id || item.urun?.meal_id || item.meal_id;
                        const quantity = item.adet || item.quantity || 1;
                        const mealPrice = mealPriceMap[mealId];
                        const mealName = mealNameMap[mealId] || item.urun?.name || item.urun?.ad || "Belirtilmemiş";
                        if (!mealPrice) {
                            continue;
                        }

                        // Stok düşümü atomik: WHERE'de stock_quantity >= quantity koşulu ile
                        // eşzamanlı siparişlerin stoğu negatife düşürmesi (overselling) önlenir.
                        // stock_quantity = -1 sınırsız stok anlamına gelir, dokunulmaz.
                        const stockQtyForItem = mealStockMap[mealId];
                        if (stockQtyForItem !== -1 && stockQtyForItem != null) {
                            const [stockUpdated] = await Meal.update(
                                { stock_quantity: sequelize.literal(`stock_quantity - ${quantity}`) },
                                { where: { id: mealId, stock_quantity: { [Op.gte]: quantity } }, transaction }
                            );
                            if (stockUpdated === 0) {
                                throw new Error(`STOCK_INSUFFICIENT:${mealName}`);
                            }
                        }

                        const itemSubtotal = (mealPrice * quantity).toFixed(2);

                        orderItems.push({
                            order_id: orderId,
                            meal_id: mealId,
                            meal_name: mealName,
                            meal_price: mealPrice.toFixed(2),
                            quantity: quantity,
                            subtotal: itemSubtotal
                        });
                    }
                    if (orderItems.length > 0) {
                        await OrderItem.bulkCreate(orderItems, { transaction });
                    }

                    // Cüzdan ödemesi: bakiye aynı transaction içinde atomik olarak düşülür
                    // (yetersizse tüm sipariş geri alınır; stok/kupon da geri döner).
                    if (paymentMethod === 'wallet') {
                        await debitWalletForOrder({
                            userId,
                            amount: finalTotal,
                            orderId,
                            orderNumber,
                            transaction
                        });
                    }

                    if (appliedCouponId && discountAmount > 0) {
                        await CouponUsage.create({
                            coupon_id: appliedCouponId,
                            order_id: orderId,
                            user_id: userId,
                            discount_amount: discountAmount.toFixed(2)
                        }, { transaction });

                        await Coupon.increment('used_count', {
                            by: 1,
                            where: { id: appliedCouponId },
                            transaction
                        });

                        debugLog('CouponUsage kaydı', { orderId, discountAmount });
                    }

                    await transaction.commit();
                    lastDbError = null;
                    break;
                } catch (dbErr) {
                    await transaction.rollback();
                    if (isDeadlockError(dbErr) && attempt < MAX_ORDER_ATTEMPTS - 1) {
                        lastDbError = dbErr;
                        await new Promise((r) => setTimeout(r, 50 * (attempt + 1)));
                        continue;
                    }
                    lastDbError = dbErr;
                    break;
                }
            }

            if (lastDbError || !order) {
                console.error('Sipariş oluşturma DB hatası:', lastDbError?.message);

                const stockMatch = /^STOCK_INSUFFICIENT:(.*)$/.exec(lastDbError?.message || '');
                if (lastDbError && lastDbError.code === 'WALLET_INSUFFICIENT') {
                    return res.status(400).json({ success: false, message: lastDbError.message });
                }

                if (iyzicoPaymentData) {
                    // Ödeme zaten alınmış ama sipariş DB'ye yazılamadı — müşterinin parasını
                    // kaybetmemesi için ödemeyi otomatik iade et.
                    try {
                        await refundIyzicoPaymentForOrder(
                            { id: 0, order_number: `FAILED-${userId}-${Date.now()}`, iyzico_payment_data: iyzicoPaymentData },
                            req.ip || '127.0.0.1'
                        );
                        console.error('⚠️ Sipariş DB hatası sonrası otomatik iade tetiklendi (ödeme alınmıştı). user:', userId);
                        return res.status(stockMatch ? 400 : 500).json({
                            success: false,
                            message: stockMatch
                                ? `${stockMatch[1]} için stok kalmadı. Ödemeniz iade edildi, lütfen tekrar deneyin.`
                                : "Ödemeniz alındı ancak siparişiniz kaydedilemedi. Ödemeniz otomatik olarak iade edildi. Lütfen tekrar deneyin."
                        });
                    } catch (refundErr) {
                        console.error('🚨 KRİTİK: Ödeme alındı, sipariş kaydedilemedi VE otomatik iade de başarısız oldu!', {
                            userId, sellerId, finalTotal, refundError: refundErr.message
                        });
                        return res.status(500).json({
                            success: false,
                            message: "Ödemeniz alındı ancak siparişiniz kaydedilemedi. İade işleminiz için lütfen destek ekibimizle iletişime geçin."
                        });
                    }
                }

                return res.status(stockMatch ? 400 : 500).json({
                    success: false,
                    message: stockMatch
                        ? `${stockMatch[1]} için stok kalmadı. Lütfen sepetinizi güncelleyin.`
                        : "Sipariş oluşturulurken bir hata oluştu. Lütfen tekrar deneyin."
                });
            }

            createNotification(userId, 'order', 'Siparişiniz alındı', `Sipariş #${orderNumber} oluşturuldu.`, order.id).catch(() => {});

            // Satıcıya Socket.IO ile yeni siparişi bildir
            if (global.io) {
                try {
                    debugLog('Yeni sipariş bildirimi', { sellerId });
                    
                    const sellerUser = await Seller.findByPk(sellerId, {
                        attributes: ['user_id']
                    });
                    
                    
                    
                    if (sellerUser) {
                        const newOrder = await Order.findByPk(order.id, {
                            include: [
                                {
                                    model: User,
                                    as: 'buyer',
                                    attributes: ['fullname', 'phone', 'email']
                                },
                                {
                                    model: OrderItem,
                                    as: 'items',
                                    attributes: ['meal_name', 'quantity', 'meal_price', 'subtotal']
                                },
                                {
                                    model: Address,
                                    as: 'address',
                                    attributes: ['full_address', 'district', 'city'],
                                    required: false
                                },
                                {
                                    model: Seller,
                                    as: 'seller',
                                    attributes: ['shop_name'],
                                    required: false
                                }
                            ]
                        });

                        if (newOrder) {
                            const roomName = `seller-${sellerUser.user_id}`;
                            debugLog('Socket emit', { room: roomName, order: newOrder.order_number });
                            
                            global.io.to(roomName).emit('new_order', {
                                id: newOrder.id,
                                orderNumber: newOrder.order_number,
                                status: newOrder.status,
                                buyerName: newOrder.buyer?.fullname || 'Müşteri',
                                buyerPhone: newOrder.buyer?.phone || '',
                                totalAmount: newOrder.total_amount,
                                subtotal: newOrder.subtotal,
                                deliveryFee: newOrder.delivery_fee,
                                discountAmount: newOrder.discount_amount,
                                couponCode: newOrder.coupon_code,
                                items: newOrder.items || [],
                                createdAt: new Date(newOrder.created_at).toLocaleString('tr-TR')
                            });

                            const buyerRoom = `buyer-${userId}`;
                            global.io.to(buyerRoom).emit('order_placed', {
                                id: newOrder.id,
                                orderNumber: newOrder.order_number,
                                totalAmount: newOrder.total_amount,
                                message: 'Siparişiniz alındı.'
                            });

                            // Alıcıya sipariş onay e-postası gönder
                            if (newOrder.buyer && newOrder.buyer.email) {
                                try {
                                    const orderMailData = {
                                        orderNumber: newOrder.order_number,
                                        date: new Date(newOrder.created_at).toLocaleString('tr-TR'),
                                        sellerName: newOrder.seller?.shop_name || "Ev Lezzetleri",
                                        buyerName: newOrder.buyer.fullname,
                                        buyerPhone: newOrder.buyer.phone || "-",
                                        address: newOrder.address ? newOrder.address.full_address : "Adres bulunamadı",
                                        paymentMethod: newOrder.payment_method,
                                        cashPaymentMethod: newOrder.cash_payment_method,
                                        items: newOrder.items || [],
                                        deliveryFee: newOrder.delivery_fee,
                                        discountAmount: newOrder.discount_amount,
                                        totalAmount: newOrder.total_amount
                                    };
                                    await sendOrderReceivedEmail(newOrder.buyer.email, orderMailData);
                                    
                                } catch (emailErr) {
                                    console.error('❌ Sipariş onay e-postası gönderilirken hata:', emailErr.message);
                                }
                            }

                            // Admin sipariş sayfası canlı güncellensin
                            global.io.to('admin').emit('admin_orders_updated', { reason: 'new_order' });
                        } else {
                            console.error('   ❌ Sipariş DB\'den yeniden çekilirken hata');
                        }
                    } else {
                        console.error('   ❌ Seller user ID bulunamadı (seller_id:', sellerId, ')');
                    }
                } catch (ioError) {
                    console.error('❌ Socket.IO emit hatası:', ioError.message, ioError.stack);
                }
            } else {
                
            }

            res.json({ 
                success: true, 
                orderId: order.id,
                orderNumber: orderNumber,
                sellerId: sellerId,
                subtotal: subtotal.toFixed(2),
                deliveryFee: deliveryFee.toFixed(2),
                discountAmount: discountAmount.toFixed(2),
                couponCode: appliedCouponCode,
                total: finalTotal.toFixed(2),
                message: "Sipariş başarıyla oluşturuldu."
            });

        } catch (routeError) {
            console.error('Sipariş route hatası:', routeError?.message);
            return res.status(500).json({
                success: false,
                message: "Sipariş oluşturulurken bir hata oluştu. Lütfen tekrar deneyin."
            });
        }

    } catch (error) {
        res.status(500).json({ 
            success: false, 
            message: "Sunucu hatası. Sipariş oluşturulamadı." 
        });
    }
});



router.get("/active/:userId", requireAuth, async (req, res) => {
    try {
        const requestedId = parseInt(req.params.userId);
        const sessionUserId = req.session?.user?.id;
        const sessionRole = req.session?.user?.role;
        // Yalnızca kendi siparişleri veya admin görebilir
        if (!['admin','super_admin','support'].includes(sessionRole) && requestedId !== sessionUserId) {
            return res.status(403).json({ success: false, message: "Bu siparişleri görüntüleme yetkiniz yok." });
        }
        const userId = requestedId;

        try {
            const activeOrdersData = await Order.findAll({
                where: {
                    user_id: userId,
                    status: { [Op.in]: ['pending', 'confirmed', 'preparing', 'ready', 'on_delivery'] }
                },
                include: [
                    {
                        model: Seller,
                        as: 'seller',
                        attributes: ['shop_name']
                    },
                    {
                        model: OrderItem,
                        as: 'items',
                        attributes: ['meal_name']
                    }
                ],
                order: [['created_at', 'DESC']]
            });
            const activeOrders = activeOrdersData.map(order => ({
                id: order.id,
                orderNumber: order.order_number,
                status: order.status,
                statusText: getStatusText(order.status),
                date: new Date(order.created_at).toLocaleString('tr-TR'),
                seller: order.seller?.shop_name || "Ev Lezzetleri",
                total: parseFloat(order.total_amount) || 0,
                items: order.items.map(item => item.meal_name).join(', ') || "Belirtilmemiş",
                canCancel: ['pending', 'confirmed'].includes(order.status),
                canDetail: true,
                type: 'active'
            }));

            res.json({
                success: true,
                data: activeOrders
            });

        } catch (dbError) {
            res.status(500).json({ 
                success: false, 
                message: "Veritabanı hatası. Siparişler yüklenemedi." 
            });
        }

    } catch (error) {
        res.status(500).json({ 
            success: false, 
            message: "Sunucu hatası." 
        });
    }
});


router.get("/past/:userId", requireAuth, async (req, res) => {
    try {
        const requestedId = parseInt(req.params.userId);
        const sessionUserId = req.session?.user?.id;
        const sessionRole = req.session?.user?.role;
        if (!['admin','super_admin','support'].includes(sessionRole) && requestedId !== sessionUserId) {
            return res.status(403).json({ success: false, message: "Bu siparişleri görüntüleme yetkiniz yok." });
        }
        const userId = requestedId;

        try {
            const pastOrdersData = await Order.findAll({
                where: {
                    user_id: userId,
                    status: { [Op.in]: ['delivered', 'cancelled'] }
                },
                include: [
                    {
                        model: Seller,
                        as: 'seller',
                        attributes: ['shop_name']
                    },
                    {
                        model: OrderItem,
                        as: 'items',
                        attributes: ['meal_name']
                    }
                ],
                order: [['created_at', 'DESC']]
            });

            const pastOrders = pastOrdersData.map(order => ({
                id: order.id,
                orderNumber: order.order_number,
                status: order.status,
                statusText: getStatusText(order.status),
                date: new Date(order.created_at).toLocaleString('tr-TR'),
                seller: order.seller?.shop_name || "Ev Lezzetleri",
                total: parseFloat(order.total_amount) || 0,
                items: order.items.map(item => item.meal_name).join(', ') || "Belirtilmemiş",
                canRepeat: order.status === 'delivered',
                canRate: order.status === 'delivered',
                type: 'past'
            }));

            res.json({
                success: true,
                data: pastOrders
            });

        } catch (dbError) {
            res.status(500).json({ 
                success: false, 
                message: "Veritabanı hatası. Siparişler yüklenemedi." 
            });
        }

    } catch (error) {
        res.status(500).json({ 
            success: false, 
            message: "Sunucu hatası." 
        });
    }
});


// Geçmiş bir siparişi tekrar sepete eklemek için
router.post("/:orderId/repeat", requireRole('buyer'), async (req, res) => {
    try {
        const userId = req.session.user.id;
        const orderId = parseInt(req.params.orderId);

        if (!orderId || Number.isNaN(orderId)) {
            return res.status(400).json({
                success: false,
                message: "Geçersiz sipariş ID."
            });
        }

        const order = await Order.findOne({
            where: { id: orderId, user_id: userId },
            include: [
                {
                    model: OrderItem,
                    as: 'items',
                    attributes: ['meal_id', 'quantity']
                }
            ]
        });

        if (!order) {
            return res.status(404).json({
                success: false,
                message: "Sipariş bulunamadı."
            });
        }

        if (order.status !== 'delivered') {
            return res.status(400).json({
                success: false,
                message: "Sadece teslim edilmiş siparişler tekrar edilebilir."
            });
        }

        const items = (order.items || [])
            .filter(i => i.meal_id && i.quantity > 0)
            .map(i => ({
                mealId: i.meal_id,
                quantity: i.quantity
            }));

        if (items.length === 0) {
            return res.status(400).json({
                success: false,
                message: "Bu siparişte tekrar eklenebilecek ürün bulunamadı."
            });
        }

        return res.json({
            success: true,
            orderId: order.id,
            items
        });
    } catch (error) {
        return res.status(500).json({
            success: false,
            message: "Sipariş tekrarlanırken bir hata oluştu."
        });
    }
});



router.get("/reviewable", requireRole('buyer'), async (req, res) => {
    try {
        const userId = req.session.user.id;
        const sellerId = parseInt(req.query.seller_id);
        if (!sellerId) return res.json({ success: true, orders: [] });
        const delivered = await Order.findAll({
            where: { user_id: userId, seller_id: sellerId, status: 'delivered' },
            attributes: ['id', 'order_number', 'created_at'],
            order: [['created_at', 'DESC']]
        });
        const reviewed = await Review.findAll({
            where: { user_id: userId, seller_id: sellerId },
            attributes: ['order_id'],
            raw: true
        });
        const reviewedIds = new Set(reviewed.map(r => r.order_id));
        const list = delivered.filter(o => !reviewedIds.has(o.id)).map(o => ({
            order_id: o.id,
            order_number: o.order_number,
            date: new Date(o.created_at).toLocaleDateString('tr-TR')
        }));
        res.json({ success: true, orders: list });
    } catch (e) {
        res.status(500).json({ success: false, orders: [] });
    }
});


// Kargo teklifi — checkout için uygunluk + ücret önizlemesi (alıcı)
router.get("/cargo-quote", requireRole('buyer'), async (req, res) => {
    try {
        const sellerId = parseInt(req.query.sellerId);
        const addressId = req.query.addressId ? parseInt(req.query.addressId) : null;
        const subtotal = parseFloat(req.query.subtotal) || 0;
        const totalDesi = parseFloat(req.query.totalDesi) || 0;
        if (!sellerId) {
            return res.status(400).json({ success: false, message: "Satıcı bilgisi gerekli." });
        }

        const seller = await Seller.findByPk(sellerId, {
            attributes: ['location', 'latitude', 'longitude', 'cargo_pricing_mode', 'cargo_fee',
                'cargo_free_threshold', 'cargo_fee_per_100km', 'cargo_regions', 'cargo_max_distance_km', 'cargo_fee_per_desi']
        });
        if (!seller) {
            return res.status(404).json({ success: false, message: "Satıcı bulunamadı." });
        }

        let dest = {};
        if (addressId) {
            const addr = await Address.findOne({
                where: { id: addressId, user_id: req.session.user.id },
                attributes: ['city', 'district', 'latitude', 'longitude']
            });
            if (addr) dest = { city: addr.city, lat: addr.latitude, lng: addr.longitude };
        }

        const result = evaluateCargo(seller, dest, subtotal, totalDesi);
        res.json({ success: true, ...result });
    } catch (error) {
        console.error('cargo-quote error:', error?.message);
        res.status(500).json({ success: false, message: "Kargo teklifi hesaplanamadı." });
    }
});


router.put("/:id/cancel", requireRole('buyer'), async (req, res) => {
    try {
        const orderId = parseInt(req.params.id);
        const userId = req.session.user.id;

        if (isNaN(orderId) || orderId <= 0) {
            return res.status(400).json({
                success: false,
                message: "Geçersiz sipariş ID'si."
            });
        }

        let order = await Order.findOne({
            where: {
                id: orderId,
                user_id: userId
            },
            attributes: ['id', 'status', 'courier_id', 'payment_method', 'iyzico_payment_data', 'iyzico_refunded_at', 'order_number', 'coupon_code']
        });

        if (!order) {
            return res.status(404).json({
                success: false,
                message: "Sipariş bulunamadı veya size ait değil."
            });
        }

        // Sadece belirli durumlardaki siparişler iptal edilebilir
        const cancellableStatuses = ['pending', 'confirmed'];
        if (!cancellableStatuses.includes(order.status)) {
            return res.status(400).json({
                success: false,
                message: `Bu sipariş ${getStatusText(order.status)} durumunda olduğu için tarafınızca iptal edilemez. Lütfen destek talebi oluşturun.`
            });
        }

        const cancelTx = await sequelize.transaction();
        try {
            // Satırı kilitle ve durum/iade bilgisini TEKRAR kontrol et — eşzamanlı iki iptal
            // isteğinin ikisinin de iade tetiklemesini (çift iade) önler.
            order = await Order.findOne({
                where: { id: orderId, user_id: userId },
                attributes: ['id', 'status', 'courier_id', 'payment_method', 'iyzico_payment_data', 'iyzico_refunded_at', 'order_number', 'coupon_code'],
                transaction: cancelTx,
                lock: cancelTx.LOCK.UPDATE
            });
            if (!order || !cancellableStatuses.includes(order.status)) {
                await cancelTx.rollback();
                return res.status(400).json({
                    success: false,
                    message: `Bu sipariş ${getStatusText(order ? order.status : 'bilinmeyen')} durumunda olduğu için tarafınızca iptal edilemez. Lütfen destek talebi oluşturun.`
                });
            }

            if (order.payment_method === 'wallet') {
                await refundWalletForOrder(orderId, { transaction: cancelTx, reason: 'Sipariş iptali iadesi' });
            }
            if (order.payment_method === 'iyzico' && order.iyzico_payment_data && !order.iyzico_refunded_at) {
                try {
                    await refundIyzicoPaymentForOrder(order, req.ip);
                } catch (refErr) {
                    await cancelTx.rollback();
                    console.error('iyzico iade hatası:', refErr);
                    return res.status(502).json({
                        success: false,
                        message: "Ödeme iadesi tamamlanamadı. Sipariş iptal edilmedi. " + (refErr.message || '')
                    });
                }
                await Order.update(
                    { iyzico_refunded_at: new Date() },
                    { where: { id: orderId, user_id: userId }, transaction: cancelTx }
                );
            }

            await Order.update(
                { status: 'cancelled' },
                { where: { id: orderId, user_id: userId }, transaction: cancelTx }
            );
            await restoreOrderStock(orderId, cancelTx);

            // Kupon kurtarma — iptal edilen siparişteki kupon kullanım hakkını geri ver
            if (order.coupon_code) {
                try {
                    const usageRow = await CouponUsage.findOne({ where: { order_id: orderId }, transaction: cancelTx });
                    if (usageRow) {
                        await CouponUsage.destroy({ where: { order_id: orderId }, transaction: cancelTx });
                        await Coupon.decrement('used_count', {
                            by: 1,
                            where: { id: usageRow.coupon_id, used_count: { [Op.gt]: 0 } },
                            transaction: cancelTx
                        });
                    }
                } catch (couponErr) {
                    console.error('Kupon kurtarma hatası (alıcı iptal):', couponErr);
                }
            }

            if (order.courier_id) {
                await CourierTask.update({ status: 'cancelled' }, { where: { order_id: orderId }, transaction: cancelTx });
            }

            await cancelTx.commit();
        } catch (err) {
            try { await cancelTx.rollback(); } catch (_) {}
            console.error('Sipariş iptal hatası (alıcı):', err);
            return res.status(500).json({ success: false, message: "Sipariş iptal edilirken bir hata oluştu." });
        }

        if (order.courier_id && global.io) {
            global.io.to(`courier-${order.courier_id}`).emit('order_cancelled', { id: orderId, orderNumber: order.order_number, status: 'cancelled' });
        }

        // Socket.IO ile satıcıya iptal bildirimini gönder
        if (global.io) {
            try {
                const cancelledOrder = await Order.findByPk(orderId, {
                    attributes: ['id', 'order_number', 'total_amount', 'created_at', 'seller_id'],
                    include: []
                });

                if (cancelledOrder && cancelledOrder.seller_id) {
                    const sellerUser = await Seller.findByPk(cancelledOrder.seller_id, { attributes: ['user_id'] });
                    if (sellerUser) {
                        const buyerUser = await User.findByPk(userId, { attributes: ['fullname'] });
                        global.io.to(`seller-${sellerUser.user_id}`).emit('order_cancelled', {
                            id: cancelledOrder.id,
                            orderNumber: cancelledOrder.order_number,
                            status: 'cancelled',
                            buyerName: buyerUser?.fullname || 'Bilinmeyen',
                            totalAmount: parseFloat(cancelledOrder.total_amount),
                            cancelledBy: 'buyer',
                            createdAt: cancelledOrder.created_at
                        });
                    }
                }
            } catch (socketError) {
                console.error('Socket.IO emit hatası:', socketError);
            }
            // Admin sipariş sayfası canlı güncellensin
            global.io.to('admin').emit('admin_orders_updated', { reason: 'cancelled', orderId: orderId });
        }

        res.json({
            success: true,
            message: "Sipariş başarıyla iptal edildi."
        });

    } catch (error) {
        console.error('Sipariş iptal hatası:', error);
        res.status(500).json({
            success: false,
            message: "Sunucu hatası. Sipariş iptal edilemedi."
        });
    }
});


router.get("/:id", requireAuth, async (req, res) => {
    try {
        const orderId = parseInt(req.params.id);
        const userId = req.session?.user?.id || req.user?.id || null;
        if (isNaN(orderId) || orderId <= 0) {
            return res.status(400).json({
                success: false,
                message: "Geçersiz sipariş ID'si."
            });
        }

        let connection;
        try {
            connection = await db.pool.getConnection();

            const orderQuery = `
                SELECT 
                    o.id,
                    o.order_number,
                    o.status,
                    o.created_at as date,
                    o.total_amount as total,
                    o.subtotal,
                    o.delivery_fee,
                    o.discount_amount,
                    o.payment_method,
                    o.cash_payment_method,
                    o.delivery_type,
                    o.cargo_company,
                    o.cargo_tracking_number,
                    o.cargo_tracking_url,
                    o.address_id,
                    o.user_id,
                    o.seller_id,
                    s.shop_name as seller_name,
                    s.location as seller_location,
                    u_seller.phone as seller_phone,
                    u.fullname as customer_name,
                    u.email as customer_email,
                    u.phone as customer_phone,
                    a.district,
                    a.city,
                    a.full_address,
                    a.postal_code,
                    a.latitude as address_latitude,
                    a.longitude as address_longitude,
                    ct.courier_latitude,
                    ct.courier_longitude
                FROM orders o
                LEFT JOIN sellers s ON o.seller_id = s.id
                LEFT JOIN users u ON o.user_id = u.id
                LEFT JOIN users u_seller ON s.user_id = u_seller.id
                LEFT JOIN addresses a ON o.address_id = a.id
                LEFT JOIN courier_tasks ct ON ct.order_id = o.id
                WHERE o.id = ?
            `;

            const [orderRows] = await connection.execute(orderQuery, [orderId]);

            if (orderRows.length === 0) {
                return res.status(404).json({ 
                    success: false, 
                    message: "Sipariş bulunamadı."
                });
            }

            const order = orderRows[0];

            const orderUserId = order.user_id || null;
            const orderSellerId = order.seller_id || null;
            const userRole = req.session?.user?.role || req.user?.role;
            
            let isSeller = false;
            if (userRole === 'seller' && orderSellerId) {
                const [sellerCheck] = await connection.execute(
                    "SELECT user_id FROM sellers WHERE id = ? AND user_id = ?",
                    [orderSellerId, userId]
                );
                isSeller = sellerCheck && sellerCheck.length > 0;
            }
            
            if (userId && orderUserId !== userId && !isSeller && userRole !== 'admin') {
                return res.status(403).json({ 
                    success: false, 
                    message: "Bu siparişi görüntüleme yetkiniz yok." 
                });
            }

            const itemsQuery = `
                SELECT 
                    oi.id,
                    oi.meal_id,
                    oi.meal_name,
                    oi.meal_price,
                    oi.quantity,
                    oi.subtotal
                FROM order_items oi
                WHERE oi.order_id = ?
                ORDER BY oi.id
            `;

            const [itemsRows] = await connection.execute(itemsQuery, [orderId]);

            const normalizedStatus = order.status;

            const orderDetail = {
                id: order.id,
                orderNumber: order.order_number,
                status: normalizedStatus,
                statusText: getStatusText(normalizedStatus),
                date: new Date(order.date).toLocaleString('tr-TR'),
                total: parseFloat(order.total) || 0,
                subtotal: parseFloat(order.subtotal) || 0,
                deliveryFee: parseFloat(order.delivery_fee) || 0,
                discount: parseFloat(order.discount_amount) || 0,
                deliveryType: order.delivery_type || 'delivery',
                paymentMethod: order.payment_method || 'credit_card',
                cashPaymentMethod: order.cash_payment_method || null,
                seller: {
                    id: order.seller_id,
                    name: order.seller_name || "Ev Lezzetleri",
                    phone: order.seller_phone,
                    location: order.seller_location || null
                },
                customer: {
                    name: order.customer_name,
                    email: order.customer_email,
                    phone: order.customer_phone
                },
                address: {
                    district: order.district,
                    city: order.city,
                    addressLine: order.full_address,
                    postalCode: order.postal_code,
                    full: order.full_address || (order.district && order.city 
                        ? `${order.district}, ${order.city} ${order.postal_code ? `(${order.postal_code})` : ''}`
                        : 'Adres bilgisi yok'),
                    latitude: order.address_latitude != null ? parseFloat(order.address_latitude) : null,
                    longitude: order.address_longitude != null ? parseFloat(order.address_longitude) : null
                },
                courierLatitude: order.courier_latitude != null ? parseFloat(order.courier_latitude) : null,
                courierLongitude: order.courier_longitude != null ? parseFloat(order.courier_longitude) : null,
                cargoCompany: order.cargo_company || null,
                cargoTrackingNumber: order.cargo_tracking_number || null,
                cargoTrackingUrl: order.cargo_tracking_url || null,
                items: (itemsRows || []).map(item => ({
                    id: item.id,
                    mealId: item.meal_id,
                    mealName: item.meal_name,
                    mealPrice: parseFloat(item.meal_price) || 0,
                    quantity: item.quantity,
                    subtotal: parseFloat(item.subtotal) || 0
                }))
            };


            res.json({
                success: true,
                data: orderDetail
            });

        } catch (dbError) {
            res.status(500).json({ 
                success: false, 
                message: "Veritabanı hatası. Sipariş detayı yüklenemedi.",
                error: process.env.NODE_ENV === 'development' ? dbError.message : undefined
            });
        } finally {
            if (connection) {
                connection.release();
            }
        }

    } catch (error) {
        res.status(500).json({ 
            success: false, 
            message: "Sunucu hatası." 
        });
    }
});

module.exports = router;
