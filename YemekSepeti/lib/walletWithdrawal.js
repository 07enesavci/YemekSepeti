/**
 * Cüzdandan IBAN'a para çekme.
 *
 * Tutar talep anında bakiyeden düşülür (aynı para hem harcanıp hem çekilemez); admin öder veya reddeder (geri yüklenir).
 *
 * Kredi kartını nakde çevirme önlemi: karttan gelen para (yükleme veya kart ödemesinin cüzdana iadesi)
 * WALLET_WITHDRAW_HOLD_DAYS (vars. 14) gün çekilemez, yalnızca siparişte harcanabilir. Promosyon bakiyesi hiç çekilemez.
 */
const bcrypt = require('bcryptjs');
const { isValidTrIban, normalizeIban, maskIban } = require('./iban');

const MIN_AMOUNT = 50;
const round2 = (n) => Math.round(Number(n) * 100) / 100;
const nameKey = (s) => String(s || '').toLocaleLowerCase('tr-TR').replace(/\s+/g, ' ').trim();

class WithdrawalError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

function holdDays() {
    const n = parseInt(process.env.WALLET_WITHDRAW_HOLD_DAYS || '14', 10);
    return Number.isInteger(n) && n >= 0 ? n : 14;
}

async function getWithdrawable(userId, transaction) {
    const { sequelize } = require('../models');
    const [[u]] = await sequelize.query('SELECT wallet_balance FROM users WHERE id = ?', { replacements: [userId], transaction });
    const [[h]] = await sequelize.query(
        `SELECT COALESCE(SUM(w.amount), 0) AS held
         FROM wallet_transactions w LEFT JOIN orders o ON o.id = w.related_order_id
         WHERE w.user_id = :id AND (
             w.transaction_type = 'coupon_bonus'
             OR (w.created_at > DATE_SUB(NOW(), INTERVAL :days DAY)
                 AND (w.transaction_type = 'deposit' OR (w.transaction_type = 'refund' AND o.payment_method = 'iyzico')))
         )`, { replacements: { id: userId, days: holdDays() }, transaction });
    const balance = round2(u ? u.wallet_balance : 0);
    return { balance, withdrawable: Math.max(0, round2(balance - Number(h.held))), holdDays: holdDays(), minAmount: MIN_AMOUNT };
}

async function balanceOf(userId, t) {
    const { sequelize } = require('../models');
    const [[u]] = await sequelize.query('SELECT wallet_balance FROM users WHERE id = ?', { replacements: [userId], transaction: t });
    return parseFloat(u.wallet_balance);
}

async function requestWithdrawal(userId, { amount, iban, accountHolder, password }) {
    const { sequelize, User, WalletTransaction } = require('../models');
    const value = typeof amount === 'number' || typeof amount === 'string' ? Number(amount) : NaN;
    if (!Number.isFinite(value) || round2(value) !== value || value < MIN_AMOUNT) {
        throw new WithdrawalError(400, `En az ${MIN_AMOUNT} TL çekebilirsiniz.`);
    }
    if (!isValidTrIban(iban)) throw new WithdrawalError(400, 'Geçerli bir TR IBAN girin.');
    const user = await User.scope('withPassword').findByPk(userId);
    if (!user || typeof password !== 'string' || !(await bcrypt.compare(password, user.password))) {
        throw new WithdrawalError(401, 'Şifre hatalı.');
    }
    if (typeof accountHolder !== 'string' || nameKey(accountHolder) !== nameKey(user.fullname)) {
        throw new WithdrawalError(400, 'Hesap sahibi adı, üyelik adınızla aynı olmalıdır.');
    }

    return sequelize.transaction(async (t) => {
        // Kullanıcı satırı kilitlenir: eşzamanlı talepler ve siparişler sıraya girer
        await sequelize.query('SELECT id FROM users WHERE id = ? FOR UPDATE', { replacements: [userId], transaction: t });
        const [[open]] = await sequelize.query(
            `SELECT COUNT(*) AS n FROM wallet_withdrawals WHERE user_id = ? AND status = 'pending'`, { replacements: [userId], transaction: t });
        if (Number(open.n) > 0) throw new WithdrawalError(400, 'Bekleyen bir para çekme talebiniz var.');
        const { withdrawable } = await getWithdrawable(userId, t);
        if (value > withdrawable) throw new WithdrawalError(400, `Çekilebilir bakiyeniz: ${withdrawable.toFixed(2)} TL.`);
        await sequelize.query('UPDATE users SET wallet_balance = wallet_balance - ? WHERE id = ?', { replacements: [value, userId], transaction: t });
        const [id] = await sequelize.query(
            'INSERT INTO wallet_withdrawals (user_id, amount, iban, account_holder) VALUES (?, ?, ?, ?)',
            { replacements: [userId, value, normalizeIban(iban), accountHolder.trim().slice(0, 120)], transaction: t });
        const balance = await balanceOf(userId, t);
        await WalletTransaction.create({
            user_id: userId, transaction_type: 'withdrawal', amount: value, balance_after: balance, description: `Para çekme talebi #${id}`
        }, { transaction: t });
        return { id, amount: value, balance };
    });
}

/** pending → paid | rejected | cancelled. Yalnızca bir kez; paid dışındakiler tutarı bakiyeye geri yükler. */
async function closeWithdrawal(id, status, { userId = null, adminId = null, note = null, reference = null } = {}) {
    const { sequelize, WalletTransaction } = require('../models');
    return sequelize.transaction(async (t) => {
        const [[w]] = await sequelize.query('SELECT * FROM wallet_withdrawals WHERE id = ? FOR UPDATE', { replacements: [id], transaction: t });
        if (!w || (userId !== null && w.user_id !== userId)) throw new WithdrawalError(404, 'Talep bulunamadı.');
        if (w.status !== 'pending') throw new WithdrawalError(400, 'Bu talep zaten sonuçlanmış.');
        await sequelize.query(
            'UPDATE wallet_withdrawals SET status = ?, admin_id = ?, admin_note = ?, bank_reference = ?, processed_at = NOW() WHERE id = ?',
            { replacements: [status, adminId, note, reference, id], transaction: t });
        const amount = round2(w.amount);
        if (status !== 'paid') {
            await sequelize.query('UPDATE users SET wallet_balance = wallet_balance + ? WHERE id = ?', { replacements: [amount, w.user_id], transaction: t });
            await WalletTransaction.create({
                user_id: w.user_id, transaction_type: 'refund', amount, balance_after: await balanceOf(w.user_id, t),
                description: `Para çekme talebi #${id} ${status === 'rejected' ? 'reddedildi' : 'iptal edildi'}`
            }, { transaction: t });
        }
        return { id: w.id, userId: w.user_id, amount, status };
    });
}

async function listForUser(userId) {
    const { sequelize } = require('../models');
    const [rows] = await sequelize.query(
        'SELECT id, amount, iban, status, admin_note, created_at, processed_at FROM wallet_withdrawals WHERE user_id = ? ORDER BY id DESC LIMIT 50',
        { replacements: [userId] });
    return rows.map((r) => ({
        id: r.id, amount: round2(r.amount), iban: maskIban(r.iban), status: r.status,
        note: r.status === 'rejected' ? r.admin_note : null, createdAt: r.created_at, processedAt: r.processed_at
    }));
}

module.exports = { WithdrawalError, getWithdrawable, requestWithdrawal, closeWithdrawal, listForUser };
