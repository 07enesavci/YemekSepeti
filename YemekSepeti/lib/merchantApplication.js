/**
 * Satıcı/kurye başvurusunun reddi: kayıt + hesap + kimlik belgeleri birlikte silinir.
 *
 * "Red" yalnızca bekleyen başvurular içindir. Onaylı veya siparişi olan bir hesap silinirse FK CASCADE ile
 * sipariş/ödeme geçmişi de silinir (yasal saklama yükümlülüğü) — bu durumda askıya alma/anonimleştirme kullanılmalı.
 */
const { removeMerchantDocument } = require('./uploadFiles');

/** @returns {Promise<string|null>} engel varsa mesaj, silindiyse null */
async function rejectApplication({ record, userId, role, orderWhere, documents }) {
    const { sequelize, User, Order } = require('../models');
    const blocked = await sequelize.transaction(async (transaction) => {
        const fresh = await record.reload({ transaction, lock: transaction.LOCK.UPDATE });
        if (fresh.is_active) return 'Onaylanmış hesap reddedilemez. Kullanıcı yönetiminden askıya alın.';
        const user = await User.findByPk(userId, { attributes: ['id', 'role', 'wallet_balance'], transaction });
        const orders = await Order.count({ where: orderWhere, transaction }) + await Order.count({ where: { user_id: userId }, transaction });
        if (orders > 0) return 'Bu hesabın sipariş geçmişi var, silinemez. Kullanıcı yönetiminden askıya alın.';
        await fresh.destroy({ transaction });
        if (user && user.role === role) await User.destroy({ where: { id: userId }, transaction });
        return null;
    });
    if (!blocked) documents.forEach((d) => removeMerchantDocument(d));
    return blocked;
}

module.exports = { rejectApplication };
