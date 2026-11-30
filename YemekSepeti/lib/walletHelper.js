/**
 * Cüzdan (wallet) ile ödeme ve iade işlemleri.
 *
 * Tüm bakiye değişiklikleri tek bir atomik UPDATE ile yapılır (wallet_balance >= tutar koşulu),
 * böylece eşzamanlı iki sipariş aynı bakiyeyi iki kez harcayamaz.
 * İadeler wallet_transactions tablosundaki 'refund' kayıtlarıyla takip edilir; aynı sipariş için
 * ödenenden fazla iade yapılamaz (çift iade önlemi).
 */

const round2 = (n) => Math.round(Number(n) * 100) / 100;

class WalletError extends Error {
    constructor(code, message) {
        super(message);
        this.code = code;
    }
}

async function getModels() {
    return require('../models');
}

async function readBalance(sequelize, userId, transaction) {
    const [[row]] = await sequelize.query(
        'SELECT wallet_balance FROM users WHERE id = ?',
        { replacements: [userId], transaction }
    );
    return row ? parseFloat(row.wallet_balance) : 0;
}

/**
 * Sipariş için cüzdandan tutar düşer. Mevcut bir transaction içinde çağrılmalıdır.
 * Yetersiz bakiyede WalletError('WALLET_INSUFFICIENT') fırlatır.
 */
async function debitWalletForOrder({ userId, amount, orderId, orderNumber, transaction }) {
    const { sequelize, WalletTransaction } = await getModels();
    const value = round2(amount);
    if (!(value > 0)) return;

    const [result] = await sequelize.query(
        'UPDATE users SET wallet_balance = wallet_balance - ? WHERE id = ? AND wallet_balance >= ?',
        { replacements: [value, userId, value], transaction }
    );
    const affected = result && (result.affectedRows !== undefined ? result.affectedRows : result.changedRows);
    if (!affected) {
        throw new WalletError('WALLET_INSUFFICIENT', 'Cüzdan bakiyeniz bu sipariş için yetersiz.');
    }
    const balanceAfter = await readBalance(sequelize, userId, transaction);
    await WalletTransaction.create({
        user_id: userId,
        transaction_type: 'order_payment',
        amount: value,
        balance_after: balanceAfter,
        description: `Sipariş ödemesi${orderNumber ? ' #' + orderNumber : ''}`,
        related_order_id: orderId
    }, { transaction });
}

/** Sipariş için bugüne kadar cüzdana iade edilen toplam tutar. */
async function getRefundedTotal(orderId, transaction) {
    const { WalletTransaction } = await getModels();
    const total = await WalletTransaction.sum('amount', {
        where: { related_order_id: orderId, transaction_type: 'refund' },
        transaction
    });
    return round2(total || 0);
}

/**
 * Cüzdanla ödenmiş bir siparişe iade yapar.
 * @param {number} orderId
 * @param {object} [opts]
 * @param {number} [opts.amount] Kısmi iade tutarı; verilmezse kalan tutarın tamamı iade edilir.
 * @param {string} [opts.reason]
 * @param {object} [opts.transaction] Dış transaction (yoksa kendi transaction'ını açar)
 * @returns {Promise<{ refunded: number, skipped?: boolean }>}
 */
async function refundWalletForOrder(orderId, opts = {}) {
    const { sequelize, Order, WalletTransaction } = await getModels();
    const ownTx = !opts.transaction;
    const transaction = opts.transaction || await sequelize.transaction();
    try {
        const order = await Order.findByPk(orderId, {
            attributes: ['id', 'user_id', 'payment_method', 'total_amount', 'order_number'],
            transaction,
            lock: transaction.LOCK.UPDATE
        });
        if (!order || (order.payment_method !== 'wallet' && !opts.allowAnyMethod)) {
            if (ownTx) await transaction.commit();
            return { refunded: 0, skipped: true };
        }
        const paid = round2(order.total_amount);
        const alreadyRefunded = await getRefundedTotal(order.id, transaction);
        const remaining = round2(paid - alreadyRefunded);
        const amount = opts.amount != null ? round2(opts.amount) : remaining;
        if (!(amount > 0) || remaining <= 0) {
            if (ownTx) await transaction.commit();
            return { refunded: 0, skipped: true };
        }
        if (amount > remaining) {
            throw new WalletError('REFUND_EXCEEDS', `İade edilebilir maksimum tutar: ${remaining.toFixed(2)} TL`);
        }

        await sequelize.query(
            'UPDATE users SET wallet_balance = wallet_balance + ? WHERE id = ?',
            { replacements: [amount, order.user_id], transaction }
        );
        const balanceAfter = await readBalance(sequelize, order.user_id, transaction);
        await WalletTransaction.create({
            user_id: order.user_id,
            transaction_type: 'refund',
            amount,
            balance_after: balanceAfter,
            description: `${opts.reason || 'Sipariş iadesi'} #${order.order_number || order.id}`,
            related_order_id: order.id
        }, { transaction });

        if (ownTx) await transaction.commit();
        return { refunded: amount };
    } catch (err) {
        if (ownTx) {
            try { await transaction.rollback(); } catch (_) {}
        }
        throw err;
    }
}

module.exports = { debitWalletForOrder, refundWalletForOrder, getRefundedTotal, WalletError };
