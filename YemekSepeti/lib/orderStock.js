/**
 * Sipariş iptalinde stok iadesi.
 *
 * Eskiden hiçbir iptal yolu (alıcı, satıcı, admin, zaman aşımı) stoğu geri eklemiyordu; stoklu ürünlerde
 * her iptal stoğu kalıcı olarak eksiltiyordu. Bu fonksiyon, sipariş durumunu 'cancelled' yapan
 * işlemle AYNI transaction içinde ve yalnızca durum gerçekten değiştiğinde çağrılmalıdır (çift iade olmasın).
 * stock_quantity = -1 (sınırsız) olan ürünlere dokunulmaz.
 */
async function restoreOrderStock(orderId, transaction) {
    const { sequelize } = require('../models');
    await sequelize.query(
        `UPDATE meals m
         JOIN (SELECT meal_id, SUM(quantity) AS qty FROM order_items WHERE order_id = ? GROUP BY meal_id) oi
           ON oi.meal_id = m.id
         SET m.stock_quantity = m.stock_quantity + oi.qty
         WHERE m.stock_quantity IS NOT NULL AND m.stock_quantity <> -1`,
        { replacements: [orderId], transaction }
    );
}

module.exports = { restoreOrderStock };
