/**
 * Dış servis adresleri. Yalnızca NODE_ENV=test iken sahte sunucuya yönlenebilir; canlıda env ile DEĞİŞTİRİLEMEZ
 * (Google kimlik doğrulamasının başka bir adrese yönlendirilmesi hesap ele geçirme demektir).
 */
const mock = process.env.NODE_ENV === 'test' ? (process.env.TEST_EXTERNAL_MOCK_URL || '') : '';

module.exports = {
    googleToken: mock ? `${mock}/google/token` : 'https://oauth2.googleapis.com/token',
    googleUserinfo: mock ? `${mock}/google/userinfo` : 'https://www.googleapis.com/oauth2/v3/userinfo',
    osmReverse: mock ? `${mock}/osm/reverse` : 'https://nominatim.openstreetmap.org/reverse'
};
