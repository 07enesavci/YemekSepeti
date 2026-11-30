/**
 * Sipariş route'larının ortak yardımcıları (routes/api/orders.js'ten taşındı).
 */

// Kabul edilen ödeme yöntemleri. GÜVENLİK: Eskiden paymentMethod gönderilmezse veya "credit_card"
// gönderilirse sipariş HİÇ ÖDEME ALINMADAN oluşturuluyor ve satıcıya "Kredi Kartı" olarak görünüyordu.
const ALLOWED_PAYMENT_METHODS = ['iyzico', 'cash', 'wallet'];

/**
 * iyzico: price / paidPrice, sepet kalemlerinin toplamına (2 ondalık) birebir eşit olmalıdır.
 * Ürün satırları + teslimat; kupon indirimi ürün tutarlarına orantılı yansıtılır.
 */
function buildIyzicoBasketItems({ cart, mealPriceMap, mealNameMap, deliveryFee, discountAmount, subtotal }) {
    const lines = [];
    cart.forEach((item, index) => {
        const mealId = item.urun?.id || item.urun?.meal_id || item.meal_id;
        const quantity = item.adet || item.quantity || 1;
        const unitPrice = Number(mealPriceMap[mealId] || 0);
        const mealName = mealNameMap[mealId] || item.urun?.name || item.urun?.ad || `Urun ${index + 1}`;
        const lineTotal = Math.round(unitPrice * quantity * 100) / 100;
        lines.push({
            id: String(mealId || index + 1),
            name: mealName,
            lineTotal
        });
    });

    const foodAfterDiscount = Math.max(0, Math.round((subtotal - discountAmount) * 100) / 100);
    const basketItems = [];

    if (subtotal > 0 && discountAmount > 0) {
        let allocated = 0;
        lines.forEach((line, idx) => {
            const isLast = idx === lines.length - 1;
            const share = isLast
                ? Math.round((foodAfterDiscount - allocated) * 100) / 100
                : Math.round((line.lineTotal / subtotal) * foodAfterDiscount * 100) / 100;
            allocated += share;
            basketItems.push({
                id: line.id,
                name: line.name,
                category1: "Yemek",
                itemType: "PHYSICAL",
                price: share.toFixed(2)
            });
        });
    } else {
        lines.forEach((line) => {
            basketItems.push({
                id: line.id,
                name: line.name,
                category1: "Yemek",
                itemType: "PHYSICAL",
                price: line.lineTotal.toFixed(2)
            });
        });
    }

    if (deliveryFee > 0) {
        basketItems.push({
            id: "delivery-fee",
            name: "Teslimat Ucreti",
            category1: "Hizmet",
            itemType: "PHYSICAL",
            price: deliveryFee.toFixed(2)
        });
    }

    const target = Math.round((subtotal - discountAmount + deliveryFee) * 100) / 100;
    let sumBasket = basketItems.reduce((s, x) => s + parseFloat(x.price), 0);
    sumBasket = Math.round(sumBasket * 100) / 100;
    const drift = Math.round((target - sumBasket) * 100) / 100;
    if (Math.abs(drift) >= 0.001 && basketItems.length > 0) {
        const last = basketItems[basketItems.length - 1];
        last.price = (parseFloat(last.price) + drift).toFixed(2);
    }

    // iyzico 0 TL'lik sepet kalemini reddeder (kuponla tamamen sıfırlanan ürünler)
    return basketItems.filter((x) => parseFloat(x.price) > 0);
}

function isDeadlockError(err) {
    const code = err?.parent?.code || err?.original?.code;
    const errno = err?.parent?.errno ?? err?.original?.errno ?? err?.errno;
    const msg = String(err?.message || "");
    return code === "ER_LOCK_DEADLOCK" || errno === 1213 || msg.includes("Deadlock");
}

function getStatusText(status) {
    const statusMap = {
        'pending': 'Beklemede',
        'confirmed': 'Onaylandı',
        'preparing': 'Hazırlanıyor',
        'ready': 'Hazır',
        'on_delivery': 'Yolda',
        'delivered': 'Teslim Edildi',
        'cancelled': 'İptal Edildi',
        'awaiting_payment': 'Ödeme Bekleniyor',
        'payment_failed': 'Ödeme Başarısız'
    };
    return statusMap[status] || status;
}

module.exports = { ALLOWED_PAYMENT_METHODS, buildIyzicoBasketItems, isDeadlockError, getStatusText };
