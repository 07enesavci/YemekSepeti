/**
 * Alıcı adresleri.
 */
const { Op } = require('sequelize');
const { HttpError } = require('./httpError');
const { sequelize, Address } = require('../models');

const isText = (v) => typeof v === 'string' && v.trim() !== '';

function coordinate(value, label) {
    if (value === undefined || value === null || value === '') return null;
    const n = parseFloat(value);
    if (!Number.isFinite(n)) throw new HttpError(400, `Geçersiz ${label} bilgisi.`);
    return n;
}

async function listAddresses(userId) {
    const rows = await Address.findAll({ where: { user_id: userId }, order: [['is_default', 'DESC'], ['created_at', 'DESC']] });
    return rows.map((a) => {
        const full = a.full_address || `${a.district || ''}, ${a.city || ''}`.replace(/^,\s*|,\s*$/g, '');
        return {
            id: a.id,
            title: a.title || 'Adres',
            detail: full.length > 50 ? full.substring(0, 50) + '...' : full,
            isDefault: !!a.is_default,
            district: a.district,
            city: a.city,
            fullDetail: full
        };
    });
}

async function createAddress(userId, { title, district, city, detail, isDefault, latitude, longitude }) {
    if (![title, district, city, detail].every(isText)) throw new HttpError(400, 'Tüm adres alanları gereklidir.');
    const lat = coordinate(latitude, 'enlem');
    const lng = coordinate(longitude, 'boylam');
    return sequelize.transaction(async (transaction) => {
        if (isDefault) await Address.update({ is_default: false }, { where: { user_id: userId }, transaction });
        const row = await Address.create({
            user_id: userId,
            title: title.trim(),
            district: district.trim(),
            city: city.trim(),
            full_address: `${detail.trim()}, ${district.trim()}, ${city.trim()}`,
            latitude: lat,
            longitude: lng,
            is_default: !!isDefault
        }, { transaction });
        return row.id;
    });
}

async function updateAddress(userId, addressId, body) {
    const { title, district, city, detail, isDefault, latitude, longitude } = body;
    for (const v of [title, district, city, detail]) {
        if (v && typeof v !== 'string') throw new HttpError(400, 'Geçersiz adres bilgisi.');
    }
    await sequelize.transaction(async (transaction) => {
        const address = await Address.findOne({ where: { id: addressId, user_id: userId }, transaction });
        if (!address) throw new HttpError(404, 'Adres bulunamadı veya size ait değil.');
        const changes = {};
        if (title) changes.title = title.trim();
        if (district) changes.district = district.trim();
        if (city) changes.city = city.trim();
        if (detail) changes.full_address = `${detail.trim()}, ${district || ''}, ${city || ''}`.replace(/^,\s*|,\s*$/g, '');
        if (isDefault !== undefined) changes.is_default = !!isDefault;
        // Haritadan konum seçimi; aralık dışı değer yok sayılır
        for (const [key, value, limit] of [['latitude', latitude, 90], ['longitude', longitude, 180]]) {
            const n = value === undefined || value === null || value === '' ? NaN : parseFloat(value);
            if (Math.abs(n) <= limit) changes[key] = n;
        }
        if (!Object.keys(changes).length) throw new HttpError(400, 'Güncellenecek alan bulunamadı.');
        if (isDefault) await Address.update({ is_default: false }, { where: { user_id: userId, id: { [Op.ne]: addressId } }, transaction });
        await address.update(changes, { transaction });
    });
}

async function deleteAddress(userId, addressId) {
    const n = await Address.destroy({ where: { id: addressId, user_id: userId } });
    if (!n) throw new HttpError(404, 'Adres bulunamadı veya size ait değil.');
}

module.exports = { listAddresses, createAddress, updateAddress, deleteAddress };
