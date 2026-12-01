/**
 * Kimlik doğrulama router'larının ortak yardımcıları.
 */
const bcrypt = require("bcryptjs");
const { Seller, Courier } = require("../models");
const { validationResult } = require("express-validator");

// --- YARDIMCI FONKSİYONLAR ---
async function hashPassword(password) {
    const salt = await bcrypt.genSalt(10);
    return await bcrypt.hash(password, salt);
}

async function comparePassword(password, hashedPassword) {
    return await bcrypt.compare(password, hashedPassword);
}

function getBaseUrl(req) {
    const configuredBaseUrl = (process.env.BASE_URL || '').trim();
    if (configuredBaseUrl) return configuredBaseUrl.replace(/\/+$/, '');
    // Güvenlik: istemcinin gönderdiği Host header'ına ASLA güvenilmez (Host Header Injection
    // ile şifre sıfırlama linki saldırgan kontrolündeki bir domaine yönlendirilebilir).
    // BASE_URL tanımlı değilse, sunucunun bildiği güvenilir buyer domain'i kullanılır.
    const buyerDomain = (process.env.BUYER_DOMAIN || '').trim();
    if (buyerDomain && !buyerDomain.includes('localhost')) return `https://${buyerDomain}`;
    const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
    return `${isHttps ? 'https' : 'http'}://${buyerDomain || 'localhost:3000'}`;
}

async function buildSessionUserData(user) {
    const userData = { id: user.id, email: user.email, fullname: user.fullname, role: user.role };

    try {
        if (user.role === 'seller') {
            const seller = await Seller.findOne({ where: { user_id: user.id } });
            if (seller) {
                userData.sellerId = seller.id;
                userData.sellerApproved = !!seller.is_active;
            } else {
                userData.sellerApproved = false;
            }
        } else if (user.role === 'courier') {
            const courier = await Courier.findOne({ where: { user_id: user.id } });
            if (courier) {
                userData.courierId = courier.id;
                userData.courierApproved = !!courier.is_active;
            } else {
                userData.courierApproved = false;
            }
        }
    } catch (_) {
        // Eski şema/kolon eksikliği nedeniyle login tamamen fail etmesin.
        if (user.role === 'seller') userData.sellerApproved = false;
        if (user.role === 'courier') userData.courierApproved = false;
    }

    return userData;
}

function handleValidationErrors(req, res, next) {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
        const msg = errors.array()[0]?.msg || 'Geçersiz veri.';
        return res.status(400).json({ success: false, message: msg });
    }
    next();
}

module.exports = { hashPassword, comparePassword, getBaseUrl, buildSessionUserData, handleValidationErrors };
