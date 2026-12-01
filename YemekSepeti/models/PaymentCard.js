// Kayıtlı kart — kart numarası/CVC SAKLANMAZ; iyzico kasasındaki token ve son 4 hane tutulur.
// card_number_encrypted yalnızca token öncesi eski kayıtlar içindir.
module.exports = (sequelize, DataTypes) => sequelize.define('PaymentCard', {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    user_id: { type: DataTypes.INTEGER, allowNull: false },
    card_name: { type: DataTypes.STRING(100), allowNull: false },
    card_number: { type: DataTypes.STRING(4), allowNull: false },
    card_number_encrypted: { type: DataTypes.TEXT, allowNull: true },
    card_expiry_month: { type: DataTypes.INTEGER, allowNull: false },
    card_expiry_year: { type: DataTypes.INTEGER, allowNull: false },
    is_default: { type: DataTypes.BOOLEAN, defaultValue: false },
    iyzico_card_user_key: { type: DataTypes.STRING(100), allowNull: true },
    iyzico_card_token: { type: DataTypes.STRING(100), allowNull: true },
    created_at: { type: DataTypes.DATE, defaultValue: sequelize.literal('CURRENT_TIMESTAMP') },
    updated_at: { type: DataTypes.DATE, defaultValue: sequelize.literal('CURRENT_TIMESTAMP') }
}, {
    tableName: 'payment_cards',
    timestamps: false,
    // sync() var olan tabloda eksik index'i adına bakarak ekler; adlar migration 001 ile aynı olmalı
    indexes: [{ name: 'idx_user_id', fields: ['user_id'] }, { name: 'idx_is_default', fields: ['is_default'] }]
});
