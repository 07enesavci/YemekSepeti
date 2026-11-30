/*
 * ADMIN PANELİ YETKİ MATRİSİ
 *   admin / super_admin : her şey
 *   support             : görüntüleme (kullanıcı, satıcı, kurye, sipariş, istatistik), öneri/şikayet yanıtlama,
 *                         yorum silme taleplerini değerlendirme, menü moderasyonu (onaylama / pasife alma).
 *                         YAPAMAZ: kullanıcı oluşturma/askıya alma/silme, satıcı-kurye başvurusu onay/red
 *                         (kimlik belgesi doğrulaması), menü ürünü düzenleme/silme, kupon, sipariş durumu,
 *                         iade, finansal raporlar.
 */
const ADMIN_ROLES = ['admin', 'super_admin'];
const STAFF_ROLES = ['admin', 'super_admin', 'support'];

module.exports = { ADMIN_ROLES, STAFF_ROLES };
