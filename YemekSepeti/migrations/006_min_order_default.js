/**
 * 006 — sellers.min_order_amount varsayılanı 0 (sınır yok).
 *
 * Bu alan şimdiye kadar hiçbir arayüzden ayarlanamıyor ve sipariş anında uygulanmıyordu; tüm satıcılarda
 * kimsenin seçmediği 50 TL varsayılanı duruyordu. Minimum tutar artık sunucuda uygulandığı için bu değer
 * canlı siparişleri bir anda reddetmesin diye 0'a çekilir. Satıcı kendi minimumunu profilden ayarlar.
 */
module.exports.up = async function up({ sequelize }) {
    await sequelize.query('ALTER TABLE sellers ALTER COLUMN min_order_amount SET DEFAULT 0.00');
    await sequelize.query('UPDATE sellers SET min_order_amount = 0 WHERE min_order_amount IS NULL OR min_order_amount = 50.00');
};
